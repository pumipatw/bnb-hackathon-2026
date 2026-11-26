#!/usr/bin/env node
/**
 * Gavel RFQ bot — acts as an underwriter.
 *
 *   node tools/rfq-bot.mjs --lender "Northwind Capital" --tag NC --max 250000
 *   node tools/rfq-bot.mjs --lender "Atlas Markets" --max 900000 --apr 13.8 --dry
 *
 * It reads the live request (and live Atlas marks) from the mockup server, prices the basket with
 * the same model the UI shows, and posts the quote. If LENDER_PK and GAVEL_ADDRESS are set it also
 * produces the EIP-712 signature, using REQUEST_HASH as the binding hash.
 */
import { privateKeyToAccount } from "viem/accounts";
import { createPublicClient, http, verifyTypedData } from "viem";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { PullOracleConsumerClient } from "@atlas-oracle/pull-oracle-consumer-sdk";

const require = createRequire(import.meta.url);
const { decode } = require("../mockup/prices.js");

const art = JSON.parse(readFileSync(new URL("../contracts/out/Gavel.sol/Gavel.json", import.meta.url)));
let CONFIG = null;
try {
  CONFIG = JSON.parse(readFileSync(new URL("../mockup/config.json", import.meta.url)));
} catch {}
const TRUSTED_TOKENS = new Map((CONFIG?.tokens || []).map((t) => [t.addr.toLowerCase(), t]));
const REQUEST_TYPES = {
  Request: [
    { name: "borrower", type: "address" },
    { name: "tokens", type: "address[]" },
    { name: "amounts", type: "uint256[]" },
    { name: "principal", type: "uint96" },
    { name: "tenor", type: "uint64" },
    { name: "quoteDeadline", type: "uint64" },
    { name: "nonce", type: "uint256" },
  ],
};
const TOKEN_META_ABI = [
  { type: "function", name: "uiMultiplier", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
];

const fetchJson = async (url, opts = {}) => {
  const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(5_000) });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
  return body;
};

// take everything up to the next --flag as the value, so multi-word names survive
const args = {};
{
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) continue;
    const key = argv[i].slice(2);
    const vals = [];
    let j = i + 1;
    while (j < argv.length && !argv[j].startsWith("--")) vals.push(argv[j++]);
    args[key] = vals.length ? vals.join(" ") : true;
    i = j - 1;
  }
}

const URL_BASE = args.url || process.env.GAVEL_URL || "http://127.0.0.1:4173";
const LENDER = args.lender || "Northwind Capital";
const TAG = args.tag || LENDER.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
const DRY = Boolean(args.dry);

// annualised vol per asset, used only for pricing (the protocol does not model vol)
const VOL = { ANTB: 0.7, NVDAB: 0.52, TSLAB: 0.61, MSTRB: 0.78 };
const DEFAULT_VOL = 0.65;

// ---------------------------------------------------------------- on-chain mode
if (args.request) {
  const req = JSON.parse(readFileSync(args.request, "utf8"));
  const key = args.key || process.env.LENDER_PK;
  if (!key) {
    console.error("--key or LENDER_PK required");
    process.exit(1);
  }
  const account = privateKeyToAccount(key);

  const client = new PullOracleConsumerClient({
    http: { apiKey: process.env.ATLAS_API_KEY },
    validate: true,
    maxDelay: 180,
    maxFutureDrift: 60,
    maxPackageCount: 10,
  });
  const pub = createPublicClient({
    chain: { id: Number(args["chain-id"] || 31337), name: "gavel", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [process.env.RPC || "http://127.0.0.1:8545"] } } },
    transport: http(process.env.RPC || "http://127.0.0.1:8545"),
  });
  // Prefer trusted config by token address; fall back to the request file for a standalone run.
  const configured = (req.tokens || []).map((addr) => TRUSTED_TOKENS.get(String(addr).toLowerCase()));
  const syms = configured.every(Boolean) && configured.length === req.symbols.length
    ? configured.map((t) => t.sym)
    : req.symbols;
  const feeds = (req.tokens || []).map((addr, i) => TRUSTED_TOKENS.get(String(addr).toLowerCase())?.feed || req.feeds[syms[i]]);

  const ids = feeds.filter(Boolean);
  const { extraData } = await client.fetchPrices(ids);
  const { packages } = decode(extraData);
  const priceOf = new Map(packages.map((p) => [String(p.feedId), p.price]));

  let value = 0;
  const weights = [];
  const lines = [];
  for (let i = 0; i < syms.length; i++) {
    const sym = syms[i];
    const price = priceOf.get(String(feeds[i])) || 0;
    let multiplier = 10n ** 18n;
    let decimals = 18;
    if (req.tokens?.[i]) {
      try {
        [multiplier, decimals] = await Promise.all([
          pub.readContract({ address: req.tokens[i], abi: TOKEN_META_ABI, functionName: "uiMultiplier" }),
          pub.readContract({ address: req.tokens[i], abi: TOKEN_META_ABI, functionName: "decimals" }),
        ]);
      } catch {}
    }
    const raw = Number(req.amounts[i]) / 10 ** Number(decimals);
    const ui = raw * (Number(multiplier) / 1e18);
    const v = ui * price;
    value += v;
    weights.push([sym, v]);
    lines.push(`${sym} ${ui.toLocaleString("en-US")} @ $${price.toFixed(2)}`);
  }

  const principal = Number(req.principal) / 1e18;
  const ltv = principal / value;
  const vol = { ANTB: 0.7, NVDAB: 0.52, TSLAB: 0.61, MSTRB: 0.78 };
  const basketVol = weights.reduce((a, [s, v]) => a + (v / value) * (vol[s] ?? 0.65), 0);
  const ltvCredit = Math.max(0, (0.65 - ltv) * 8);
  const base = Number(Math.max(0.5, 4.0 - ltvCredit).toFixed(2));
  const volComp = Number((8.5 * basketVol).toFixed(2));
  const apr = Number((base + volComp + 1.5 + 1.2 + 0.4).toFixed(2));

  const now = Math.floor(Date.now() / 1000);
  const quote = {
    lender: account.address,
    requestHash: req.requestHash,
    maxPrincipal: BigInt(req.principal),
    aprBps: Math.round(apr * 100),
    takeBps: Number(args.take || 9300),
    expiry: BigInt(now + 3600),
  };
  const domain = {
    name: "Gavel",
    version: "1",
    chainId: Number(args["chain-id"] || 31337),
    verifyingContract: args.gavel,
  };
  const types = {
    Quote: [
      { name: "lender", type: "address" },
      { name: "requestHash", type: "bytes32" },
      { name: "maxPrincipal", type: "uint96" },
      { name: "aprBps", type: "uint16" },
      { name: "takeBps", type: "uint16" },
      { name: "expiry", type: "uint64" },
    ],
  };
  const signature = await account.signTypedData({ domain, types, primaryType: "Quote", message: quote });

  const out = {
    quote: {
      lender: quote.lender,
      requestHash: quote.requestHash,
      maxPrincipal: quote.maxPrincipal.toString(),
      aprBps: quote.aprBps,
      takeBps: quote.takeBps,
      expiry: Number(quote.expiry),
    },
    signature,
    pricing: { basket: Math.round(value), ltv, basketVol, base, volComp, apr },
  };
  if (args.out) writeFileSync(args.out, JSON.stringify(out, null, 2));

  console.log(`${lines.join(" · ")}`);
  console.log(`basket $${Math.round(value).toLocaleString("en-US")} · ltv ${(ltv * 100).toFixed(1)}% · vol ${(basketVol * 100).toFixed(1)}% · quote ${apr.toFixed(2)}%`);
  console.log(`signed quote for ${account.address}`);
  process.exit(0);
}

// ---------------------------------------------------------------- relay mode (real contract)
if (args.relay) {
  const key = args.key || process.env.LENDER_PK;
  if (!key || !args.gavel) {
    console.error("--relay needs --key and --gavel");
    process.exit(1);
  }
  const account = privateKeyToAccount(key);
  const domain = { name: "Gavel", version: "1", chainId: Number(args["chain-id"] || 31337), verifyingContract: args.gavel };
  const types = {
    Quote: [
      { name: "lender", type: "address" },
      { name: "requestHash", type: "bytes32" },
      { name: "maxPrincipal", type: "uint96" },
      { name: "aprBps", type: "uint16" },
      { name: "takeBps", type: "uint16" },
      { name: "expiry", type: "uint64" },
    ],
  };
  const takeBps = Number(args.take || 9300);
  const spread = args.spread ? Number(args.spread) : 0;
  const pub = createPublicClient({
    chain: { id: domain.chainId, name: "gavel", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [process.env.RPC || "http://127.0.0.1:8545"] } } },
    transport: http(process.env.RPC || "http://127.0.0.1:8545"),
  });
  console.log(`[${LENDER}] relaying to ${URL_BASE} as ${account.address}`);

  let lastHash = null;
  for (;;) {
    try {
      const st = await fetchJson(`${URL_BASE}/api/rfq/state`);
      if (st.requestHash && st.requestHash !== lastHash) {
        const already = (st.quotes || []).some((q) => String(q.quote.lender).toLowerCase() === account.address.toLowerCase());
        if (already) {
          lastHash = st.requestHash;
        } else {
          const req = st.request;
          if (!req || !req.borrower) throw new Error("relay request missing borrower");
          const tokenMeta = req.tokens.map((addr) => TRUSTED_TOKENS.get(String(addr).toLowerCase()));
          if (tokenMeta.some((m) => !m)) throw new Error("request contains an unknown token address");

          const request = {
            borrower: req.borrower,
            tokens: req.tokens,
            amounts: req.amounts.map((a) => BigInt(a)),
            principal: BigInt(req.principal),
            tenor: BigInt(req.tenor),
            quoteDeadline: BigInt(req.quoteDeadline),
            nonce: BigInt(req.nonce),
          };
          const computed = await pub.readContract({
            address: args.gavel,
            abi: art.abi,
            functionName: "hashRequest",
            args: [request],
          });
          if (String(computed).toLowerCase() !== String(st.requestHash).toLowerCase()) {
            throw new Error("relay requestHash does not match the signed request");
          }
          const borrowerOk = await verifyTypedData({
            address: req.borrower,
            domain,
            types: REQUEST_TYPES,
            primaryType: "Request",
            message: request,
            signature: st.borrowerSig,
          });
          if (!borrowerOk) throw new Error("invalid borrower signature");

          const marks = (await fetchJson(`${URL_BASE}/api/prices`)).marks || {};
          const syms = tokenMeta.map((m) => m.sym);
          const weights = [];
          let value = 0;
          for (let i = 0; i < req.tokens.length; i++) {
            const sym = syms[i];
            const mark = marks[sym];
            if (!mark || !(Number(mark.price) > 0) || (mark.ts && Date.now() / 1000 - Number(mark.ts) > 180)) {
              throw new Error(`missing or stale mark for ${sym}`);
            }
            let multiplier = 10n ** 18n;
            let decimals = Number(tokenMeta[i].decimals || 18);
            try {
              [multiplier, decimals] = await Promise.all([
                pub.readContract({ address: req.tokens[i], abi: TOKEN_META_ABI, functionName: "uiMultiplier" }),
                pub.readContract({ address: req.tokens[i], abi: TOKEN_META_ABI, functionName: "decimals" }),
              ]);
            } catch {}
            const raw = Number(request.amounts[i]) / 10 ** Number(decimals);
            const ui = raw * (Number(multiplier) / 1e18);
            const v = ui * Number(mark.price);
            value += v;
            weights.push([sym, v]);
          }
          if (value <= 0) throw new Error("basket value is zero");

          const principal = Number(req.principal) / 1e18;
          const ltv = principal / value;
          const volMap = { ANTB: 0.7, NVDAB: 0.52, TSLAB: 0.61, MSTRB: 0.78 };
          const basketVol = weights.reduce((a, [s, v]) => a + (v / value) * (volMap[s] ?? 0.65), 0);
          const ltvCredit = Math.max(0, (0.65 - ltv) * 8);
          const base = Number(Math.max(0.5, 4.0 - ltvCredit).toFixed(2));
          const volComp = Number((8.5 * basketVol).toFixed(2));
          const apr = Number((base + volComp + 1.5 + 1.2 + 0.4 + spread).toFixed(2));

          const quote = {
            lender: account.address,
            requestHash: st.requestHash,
            maxPrincipal: args.max ? BigInt(String(args.max)) * 10n ** 18n : BigInt(req.principal),
            aprBps: Math.round(apr * 100),
            takeBps,
            expiry: BigInt(Math.floor(Date.now() / 1000) + 3600),
          };
          const signature = await account.signTypedData({ domain, types, primaryType: "Quote", message: quote });
          await fetchJson(`${URL_BASE}/api/rfq/quote`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              requestHash: st.requestHash,
              quote: {
                lender: quote.lender,
                requestHash: quote.requestHash,
                maxPrincipal: quote.maxPrincipal.toString(),
                aprBps: quote.aprBps,
                takeBps,
                expiry: Number(quote.expiry),
              },
              signature,
              pricing: { basket: Math.round(value), ltv, basketVol, apr },
            }),
          });
          lastHash = st.requestHash;
          console.log(`[${LENDER}] quoted ${apr.toFixed(2)}%`);
        }
      }
    } catch (e) {
      // Do not set lastHash on failure: a transient RPC/relay error must be retried.
      console.error(`[${LENDER}] ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function quoteMockup() {
  const state = await (await fetch(`${URL_BASE}/api/state`, { signal: AbortSignal.timeout(5_000) })).json();

  if (state.phase !== "AUCTION") {
    if (!args.watch) {
      console.error(`no auction open (phase: ${state.phase}) — post a request first`);
      process.exit(1);
    }
    return "idle";
  }
  if (state.bids.some((b) => b.lender === LENDER)) return "quoted";

  const value = state.collateral.reduce((a, c) => a + c.value, 0);
  if (!value) return "idle";

  const basketVol = state.collateral.reduce((a, c) => a + (c.value / value) * (VOL[c.sym] ?? DEFAULT_VOL), 0);

  // lower leverage means less tail risk for the lender, so the base rate improves
  const ltvCredit = Math.max(0, (0.65 - Number(state.ltv || 0.65)) * 8);
  const base = Number(Math.max(0.5, 4.0 - ltvCredit).toFixed(2));
  const volComp = Number((8.5 * basketVol).toFixed(2));
  const corr = 1.5;
  const liq = 1.2;
  const buffer = 0.4;
  const modelApr = Number((base + volComp + corr + liq + buffer).toFixed(2));
  const spread = args.spread ? Number(args.spread) : 0;
  const apr = args.apr ? Number(args.apr) : Number((modelApr + spread).toFixed(2));

  const maxPrincipal = Number(args.max || Math.min(2000000, Math.round(state.principal * 1.5)));
  const takeBps = Number(args.take || 9300);

  const quote = {
    lender: LENDER,
    tag: TAG,
    aprBps: Math.round(apr * 100),
    maxPrincipal,
    takeBps,
    parts: [
      ["base", base, "#3f3f4a"],
      ["vol", volComp, "#f0b90b"],
      ["corr", corr, "#c4b5fd"],
      ["liq", liq, "#7dd3fc"],
      ["buffer", buffer, "#4ade80"],
    ],
  };

  console.log(
    `[${LENDER}] basket $${Math.round(value).toLocaleString("en-US")} · ltv ${(Number(state.ltv) * 100).toFixed(1)}% · model ${modelApr.toFixed(2)}% · quote ${apr.toFixed(2)}%`,
  );

  if (DRY) {
    console.log("dry run, not posting:", JSON.stringify(quote));
    return "dry";
  }

  const res = await fetch(`${URL_BASE}/api/quote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(quote),
    signal: AbortSignal.timeout(5_000),
  });
  const body = await res.json();
  if (!res.ok) {
    console.error(`[${LENDER}] rejected (${res.status}): ${body.error}`);
    return "rejected";
  }
  console.log(`[${LENDER}] posted ${apr.toFixed(2)}% · $${maxPrincipal.toLocaleString("en-US")}`);

  // optional: the same quote as an EIP-712 signature for Gavel.fill
  if (!args.watch && process.env.LENDER_PK && process.env.GAVEL_ADDRESS && process.env.REQUEST_HASH) {
    const account = privateKeyToAccount(process.env.LENDER_PK);
    const domain = {
      name: "Gavel",
      version: "1",
      chainId: Number(process.env.CHAIN_ID || 56),
      verifyingContract: process.env.GAVEL_ADDRESS,
    };
    const types = {
      Quote: [
        { name: "lender", type: "address" },
        { name: "requestHash", type: "bytes32" },
        { name: "maxPrincipal", type: "uint96" },
        { name: "aprBps", type: "uint16" },
        { name: "takeBps", type: "uint16" },
        { name: "expiry", type: "uint64" },
      ],
    };
    const expiry = Math.floor(Date.now() / 1000) + 3600;
    const message = {
      lender: account.address,
      requestHash: process.env.REQUEST_HASH,
      // The storyboard quote uses whole-dollar capacity; EIP-712 needs base units.
      maxPrincipal: BigInt(Math.round(maxPrincipal)) * 10n ** 18n,
      aprBps: quote.aprBps,
      takeBps,
      expiry,
    };
    console.log("quote signature:", await account.signTypedData({ domain, types, primaryType: "Quote", message }));
    console.log("expiry:", expiry);
  }

  return "posted";
}

if (args.watch) {
  console.log(`[${LENDER}] watching ${URL_BASE} every 2s`);
  for (;;) {
    try {
      const r = await quoteMockup();
      if (r === "posted") console.log(`[${LENDER}] waiting for the next auction…`);
    } catch (e) {
      console.error(`[${LENDER}] ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
} else {
  await quoteMockup();
}
