#!/usr/bin/env node
/**
 * Gavel — mockup server (1:1 borrower/lender)
 *
 * One loan, one lender. Borrowers post a request; underwriters quote the full amount.
 * Quotes that can't cover the principal are marked under size. The borrower selects one.
 *
 *   GET  /                     mockup UI
 *   GET  /api/state[?phase=N]  full snapshot (phase=0..4 replays a stage deterministically)
 *   GET  /api/events           SSE stream of state snapshots
 *   POST /api/play             run the whole sequence
 *   POST /api/select?id=N      select a quote (must cover the principal)
 *   POST /api/accept           fund the selected quote
 *   POST /api/mature           move to maturity
 *   POST /api/resolve          finalise default + record the assignment
 *   POST /api/close?day=N      borrower closes early: principal + accrued + 25% of unearned
 *   POST /api/reset            back to REQUEST
 *   GET  /api/health
 */
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// keep the Atlas key server-side
try {
  process.loadEnvFile(path.join(__dirname, "..", ".env"));
} catch {
  /* no .env, static marks only */
}
const { createFeed } = require("./prices");
const {
  createWalletClient,
  createPublicClient,
  http: httpTransport,
  toHex,
  verifyTypedData,
  encodeAbiParameters,
  concat,
  keccak256,
} = require("viem");
const { privateKeyToAccount } = require("viem/accounts");

let CONFIG = null;
try {
  CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, "config.json"), "utf8"));
} catch {
  /* fork mode: no local config */
}

const MINT_ABI = [
  {
    type: "function",
    name: "mint",
    stateMutability: "nonpayable",
    inputs: [{ type: "address" }, { type: "uint256" }],
    outputs: [],
  },
];

let chainClient = null;
let faucetWallet = null;
let faucetPub = null;
if (CONFIG) {
  const chain = {
    id: CONFIG.chainId || 31337,
    name: Number(CONFIG.chainId || 31337) === 56 ? "bsc" : "anvil",
    nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [CONFIG.rpc || "http://127.0.0.1:8545"] } },
  };
  const transport = httpTransport(CONFIG.rpc || "http://127.0.0.1:8545");

  // Chain observation is always available. The mint faucet is local-demo only; never send the
  // public Anvil deployer key to a mainnet RPC.
  chainClient = createPublicClient({ chain, transport });
  if (CONFIG.demo !== false && Number(CONFIG.chainId || 31337) === 31337) {
    const deployer = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
    faucetWallet = createWalletClient({ account: deployer, chain, transport });
    faucetPub = createPublicClient({ chain, transport });
  }
}

const GAVEL_EVENTS = [
  {
    type: "event",
    name: "Filled",
    inputs: [
      { name: "loanId", type: "uint256", indexed: true },
      { name: "requestHash", type: "bytes32", indexed: true },
      { name: "borrower", type: "address", indexed: true },
      { name: "lender", type: "address", indexed: false },
      { name: "principal", type: "uint96", indexed: false },
      { name: "aprBps", type: "uint16", indexed: false },
      { name: "maturity", type: "uint64", indexed: false },
    ],
  },
];

/**
 * The relay is a mailbox, so it has to watch the chain itself: when a request is filled,
 * nobody tells us. Poll Filled logs and drop the matching request.
 */
async function watchFills() {
  if (!chainClient || !CONFIG) return;
  let from;
  try {
    from = await chainClient.getBlockNumber();
  } catch (e) {
    // The RPC may come up after the relay. Retry instead of rejecting on startup.
    console.error("[gavel] fill watcher waiting for RPC:", (e && e.shortMessage) || (e && e.message) || e);
    setTimeout(() => watchFills().catch(() => {}), 2_000);
    return;
  }
  setInterval(async () => {
    try {
      const to = await chainClient.getBlockNumber();
      if (to <= from) return;
      const logs = await chainClient.getContractEvents({
        address: CONFIG.gavel,
        abi: GAVEL_EVENTS,
        eventName: "Filled",
        fromBlock: from + 1n,
        toBlock: to,
      });
      from = to;
      for (const log of logs) {
        if (rfq.requestHash && log.args.requestHash === rfq.requestHash) {
          rfq = { requestHash: null, request: null, borrowerSig: null, ts: 0, quotes: [] };
          console.log("[gavel] relay cleared: request filled on-chain");
        }
      }
    } catch {
      /* upstream hiccup: retry next tick */
    }
  }, 1500);
}
const feedMap =
  CONFIG && Array.isArray(CONFIG.tokens)
    ? Object.fromEntries(CONFIG.tokens.map((t) => [t.sym, String(t.feed)]))
    : undefined;
const feed = createFeed(process.env.ATLAS_API_KEY, (m) => console.log("[gavel] " + m), feedMap);

let marks = {};

// off-chain RFQ relay: signed requests in, signed quotes out. No simulation.
let rfq = { requestHash: null, request: null, borrowerSig: null, ts: 0, quotes: [] };

const PORT = Number(process.env.PORT || 4173);
const HOST = "127.0.0.1";
const ROOT = __dirname;
const CHAIN_ID = Number(process.env.CHAIN_ID || (CONFIG && CONFIG.chainId) || 31337);
const GAVEL_ADDRESS = process.env.GAVEL_ADDRESS || (CONFIG && CONFIG.gavel) || null;
if (CONFIG) {
  if (process.env.GAVEL_ADDRESS) CONFIG.gavel = process.env.GAVEL_ADDRESS;
  if (process.env.RPC) CONFIG.rpc = process.env.RPC;
}
const CSRF_COOKIE = "gavel_csrf";
const CSRF_TOKEN = crypto.randomBytes(32).toString("hex");
const MAX_BODY = 65_536;
const TRUSTED_TOKENS = new Map(
  (CONFIG && Array.isArray(CONFIG.tokens) ? CONFIG.tokens : []).map((t) => [String(t.addr).toLowerCase(), t]),
);

const REQUEST_TYPEHASH = keccak256(
  toHex("Request(address borrower,address[] tokens,uint256[] amounts,uint96 principal,uint64 tenor,uint64 quoteDeadline,uint256 nonce)"),
);
const QUOTE_TYPEHASH = keccak256(
  toHex("Quote(address lender,bytes32 requestHash,uint96 maxPrincipal,uint16 aprBps,uint16 takeBps,uint64 expiry)"),
);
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
const QUOTE_TYPES = {
  Quote: [
    { name: "lender", type: "address" },
    { name: "requestHash", type: "bytes32" },
    { name: "maxPrincipal", type: "uint96" },
    { name: "aprBps", type: "uint16" },
    { name: "takeBps", type: "uint16" },
    { name: "expiry", type: "uint64" },
  ],
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function gavelDomain() {
  if (!GAVEL_ADDRESS) return null;
  return { name: "Gavel", version: "1", chainId: CHAIN_ID, verifyingContract: GAVEL_ADDRESS };
}

function hashRequest(r) {
  // Solidity hashes each dynamic array as keccak256(concat(32-byte words)).
  const tokensHash = keccak256(concat(r.tokens.map((a) => toHex(BigInt(a), { size: 32 }))));
  const amountsHash = keccak256(concat(r.amounts.map((a) => toHex(BigInt(a), { size: 32 }))));
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "address" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint96" },
        { type: "uint64" },
        { type: "uint64" },
        { type: "uint256" },
      ],
      [
        REQUEST_TYPEHASH,
        r.borrower,
        tokensHash,
        amountsHash,
        BigInt(r.principal),
        BigInt(r.tenor),
        BigInt(r.quoteDeadline),
        BigInt(r.nonce),
      ],
    ),
  );
}

function isAddress(v) {
  return typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
}

function isBytes32(v) {
  return typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);
}

function finiteInt(v, min, max) {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

const SAFE_LABEL = /^[\w .&'’()/-]{1,40}$/u;
const SAFE_TAG = /^[A-Z0-9]{1,2}$/;
const SAFE_PART = /^[a-z]{1,20}$/;
const SAFE_COLOR = /^#[0-9a-fA-F]{3,8}$/;

function cleanLabel(v, field) {
  const s = String(v == null ? "" : v).trim();
  if (!SAFE_LABEL.test(s)) throw new HttpError(400, `${field} contains unsupported characters`);
  return s;
}

function cleanParts(parts, apr) {
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > 8) return synthParts(apr);
  const out = [];
  for (const p of parts) {
    if (!Array.isArray(p) || p.length !== 3) return synthParts(apr);
    const [name, value, color] = p;
    const v = Number(value);
    if (typeof name !== "string" || !SAFE_PART.test(name) || !Number.isFinite(v) || v < 0 || v > 10_000) {
      return synthParts(apr);
    }
    if (typeof color !== "string" || !SAFE_COLOR.test(color)) return synthParts(apr);
    out.push([name, v, color]);
  }
  return out;
}

const PRINCIPAL = 500000; // default request size (custom requests override this)
const MAX_LTV = 0.65;
const TENOR_DAYS = 30;
const ASSIGNMENT_PCT = 93;
const BID_INTERVAL_MS = 900;

const COLLATERAL = [
  { sym: "NVDAB", name: "NVIDIA",   qty: 2400, px: 182.40, mark: -41, color: "#76b900" },
  { sym: "TSLAB", name: "Tesla",    qty: 700,  px: 412.00, mark: -33, color: "#e31937" },
  { sym: "MSTRB", name: "Strategy", qty: 2400, px: 82.28,  mark: -39, color: "#f7931a" },
];
const COLLATERAL_VALUE = COLLATERAL.reduce((a, c) => a + c.qty * c.px, 0);

// max = capacity. Only quotes with max >= principal can fund a 1:1 loan.
const BIDDERS = [
  { lender: "Northwind Capital", tag: "NC", apr: 12.4, max: 250000, take: 94,
    parts: [["base", 4.0, "#3f3f4a"], ["vol", 5.6, "#f0b90b"], ["corr", 1.4, "#c4b5fd"], ["liq", 1.0, "#7dd3fc"], ["buffer", 0.4, "#4ade80"]] },
  { lender: "Meridian Desk", tag: "MD", apr: 13.1, max: 300000, take: 93,
    parts: [["base", 3.8, "#3f3f4a"], ["vol", 5.9, "#f0b90b"], ["corr", 1.7, "#c4b5fd"], ["liq", 1.2, "#7dd3fc"], ["buffer", 0.5, "#4ade80"]] },
  { lender: "Atlas Markets", tag: "AM", apr: 13.8, max: 600000, take: 92,
    parts: [["base", 4.2, "#3f3f4a"], ["vol", 6.1, "#f0b90b"], ["corr", 1.8, "#c4b5fd"], ["liq", 1.3, "#7dd3fc"], ["buffer", 0.4, "#4ade80"]] },
  { lender: "Kestrel", tag: "KS", apr: 15.2, max: 900000, take: 90,
    parts: [["base", 4.5, "#3f3f4a"], ["vol", 7.0, "#f0b90b"], ["corr", 2.0, "#c4b5fd"], ["liq", 1.4, "#7dd3fc"], ["buffer", 0.3, "#4ade80"]] },
];

const USD = (n) => "$" + Math.round(n).toLocaleString("en-US");

/* ------------------------------------------------------------------ state */

const STALE_SECONDS = 180;

function missingMarks(symbols) {
  const now = Math.floor(Date.now() / 1000);
  return symbols.filter((sym) => {
    const m = marks[sym];
    return !m || !(Number(m.price) > 0) || !Number.isFinite(Number(m.ts)) || now - Number(m.ts) > STALE_SECONDS;
  });
}

function applyMarks(s) {
  let total = 0;
  for (const a of s.collateral) {
    const m = marks[a.sym];
    if (m) {
      a.px = m.price;
      a.ts = m.ts;
      a.feedId = m.feedId;
      a.live = true;
    } else {
      a.live = false;
    }
    a.value = a.qty * a.px;
    total += a.value;
  }
  s.collateralValue = total;
  s.ltv = s.principal / total;
  for (const a of s.collateral) a.share = a.value / total;
  return s;
}

function initial() {
  const now = new Date();
  const matures = new Date(now.getTime() + TENOR_DAYS * 864e5);
  const s = {
    phase: "REQUEST",
    clockSec: 43,
    principal: PRINCIPAL,
    tenorDays: TENOR_DAYS,
    assignmentPct: ASSIGNMENT_PCT,
    collateralValue: COLLATERAL_VALUE,
    ltv: PRINCIPAL / COLLATERAL_VALUE,
    collateral: COLLATERAL.map((c) => {
      const value = c.qty * c.px;
      return { ...c, value, share: value / COLLATERAL_VALUE };
    }),
    matures: matures.toISOString().slice(0, 10),
    bids: [],
    selected: null,
    apr: 0,
    interest: 0,
    owed: 0,
    claims: null,
    closed: null,
    marks: null,
    tx: { auction: "request posted · awaiting quotes" },
    note: "One lender per loan. Quotes must cover the full principal.",
    seq: 0,
  };
  return applyMarks(s);
}

function recompute(s) {
  const sel = s.bids.find((b) => b.id === s.selected) || null;
  s.apr = sel ? sel.apr : 0;
  s.interest = sel ? s.principal * (s.apr / 100) * ((s.tenorDays || TENOR_DAYS) / 365) : 0;
  s.owed = sel ? s.principal + s.interest : 0;
  s.seq++;
}

function addBid(s, bidder, i) {
  const b = {
    ...bidder,
    id: i,
    fills: bidder.max >= s.principal,
    capacity: Math.min(1, bidder.max / s.principal),
  };
  s.bids.push(b);
  return b;
}

function bestFundable(s) {
  return s.bids
    .filter((b) => b.fills)
    .sort((a, b) => a.apr - b.apr)[0] || null;
}

function select(s, id) {
  const b = s.bids.find((x) => x.id === id);
  if (!b || !b.fills) return s;
  s.selected = id;
  recompute(s);
  return s;
}

function resolve(s) {
  const sel = s.bids.find((b) => b.id === s.selected);
  if (!sel) return s;

  s.marks = s.collateral.map((c) => ({
    sym: c.sym,
    mark: c.mark,
    value: c.qty * c.px * (1 + c.mark / 100),
  }));
  const mTotal = s.marks.reduce((a, m) => a + m.value, 0);
  const recovery = mTotal / s.owed;

  s.claims = [{
    lender: sel.lender,
    tag: sel.tag,
    share: 1,
    apr: sel.apr,
    take: sel.take,
    principalAtRisk: s.owed,
    collateralValue: mTotal,
    recovery,
    tokens: s.collateral.map((k) => ({
      sym: k.sym,
      qty: k.qty,
      value: k.qty * k.px * (1 + (k.mark || 0) / 100),
    })),
  }];

  s.phase = "RESOLVED";
  s.tx.auction = "0x51d0…8ab · default finalised · assignment recorded for " + sel.lender;
  s.seq++;
}

function stateAt(n) {
  const s = initial();
  if (n <= 0) return s;
  s.phase = "AUCTION";
  s.tx.auction = "quotes received · " + s.bids.length + " lenders";
  BIDDERS.forEach((b, i) => addBid(s, b, i));
  const best = bestFundable(s);
  if (best) select(s, best.id);
  s.clockSec = 0;
  s.tx.auction = "auction closed · " + (best ? best.lender + " covers " + USD(PRINCIPAL) : "no quote covers the principal");
  if (n === 1) return s;
  s.phase = "FUNDED";
  s.tx.auction = "0x9f3c…c21 · escrow funded · " + USD(PRINCIPAL) + " USDT · collateral locked";
  if (n === 2) return s;
  s.phase = "DUE";
  s.tx.auction = "0xB21a…77e · maturity reached · principal + " + USD(s.interest) + " unpaid";
  if (n === 3) return s;
  if (n === 5) {
    s.phase = "FUNDED";
    closeEarly(s, 11);
    return s;
  }
  resolve(s);
  return s;
}

let state = initial();
let runToken = 0;

async function refreshMarks() {
  if (!feed) return;
  const status = await feed.marksStatus();
  if (!status.fresh || !status.value || !Object.keys(status.value).length) return;
  if (JSON.stringify(status.value) === JSON.stringify(marks)) return;
  marks = status.value;
  applyMarks(state);
  broadcast();
}


const clients = new Set();

function broadcast() {
  const frame = `data: ${JSON.stringify({ type: "state", state })}\n\n`;
  for (const res of clients) {
    try { res.write(frame); } catch { clients.delete(res); }
  }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* --------------------------------------------------------------- lifecycle */

function reset() {
  runToken++;
  state = initial();
  broadcast();
  return state;
}

async function openAuction(external = false) {
  if (feed) {
    for (let i = 0; i < 3; i++) {
      const status = await feed.marksStatus(true);
      if (status.fresh && status.value && Object.keys(status.value).length) {
        marks = status.value;
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  reset();
  const token = ++runToken;
  state.phase = "AUCTION";
  state.tx.auction = "request posted · 3 bStocks · " + USD(PRINCIPAL) + " · " + TENOR_DAYS + "d · 65% max LTV";
  state.note = "One lender per loan. Quotes must cover the full principal.";
  broadcast();

  if (external) {
    state.tx.auction = "awaiting underwriter quotes";
    broadcast();
    return;
  }

  for (let i = 0; i < BIDDERS.length; i++) {
    await wait(BID_INTERVAL_MS);
    if (token !== runToken) return false;
    addBid(state, BIDDERS[i], i);
    const best = bestFundable(state);
    if (best) select(state, best.id);
    state.tx.auction = `quote ${i + 1} of ${BIDDERS.length} · ` +
      (state.bids[i].fills ? "covers " + USD(PRINCIPAL) : "under size");
    broadcast();
  }

  state.clockSec = 0;
  const best = bestFundable(state);
  state.tx.auction = "auction closed · " + (best ? best.lender + " covers " + USD(PRINCIPAL) : "no quote covers the principal");
  state.note = "One escrow, one counterparty. 80% maintenance, partial liquidation above it.";
  broadcast();
  return token === runToken;
}

async function play() {
  const ok = await openAuction();
  if (!ok) return;
  const token = runToken;
  await wait(1400);
  if (token !== runToken) return;
  accept();
  await wait(1800);
  if (token !== runToken) return;
  mature();
  await wait(1800);
  if (token !== runToken) return;
  resolveNow();
}

function accept() {
  if (state.phase !== "AUCTION" || state.selected === null) return state;
  state.phase = "FUNDED";
  const sel = state.bids.find((b) => b.id === state.selected);
  state.tx.auction = "0x9f3c…c21 · escrow funded · " + USD(state.principal) + " USDT · collateral locked";
  state.note = "Funded by " + sel.lender + " at " + sel.apr.toFixed(1) + "% for " + (state.tenorDays || TENOR_DAYS) + " days.";
  recompute(state);
  broadcast();
  return state;
}

function mature() {
  if (state.phase !== "FUNDED") return state;
  state.phase = "DUE";
  state.tx.auction = "0xB21a…77e · maturity reached · principal + " + USD(state.interest) + " unpaid";
  state.note = "Assignment at " + ASSIGNMENT_PCT + "% of mark if unpaid.";
  state.seq++;
  broadcast();
  return state;
}

function closeEarly(st, day) {
  if (st.phase !== "FUNDED") return st;
  const sel = st.bids.find((b) => b.id === st.selected);
  if (!sel) return st;
  const perDay = st.principal * (sel.apr / 100) / 365;
  const accrued = perDay * day;
  const unearned = Math.max(0, st.interest - accrued);
  const breakFee = unearned * 0.25;
  const payoff = st.principal + accrued + breakFee;

  st.phase = "CLOSED";
  st.closed = {
    day,
    lender: sel.lender,
    tag: sel.tag,
    apr: sel.apr,
    accrued,
    unearned,
    breakFee,
    payoff,
    saved: st.interest - accrued - breakFee,
  };
  st.tx.auction = "0x77aa\u20262f1 \u00b7 early close at day " + day + " \u00b7 " + USD(payoff) + " repaid \u00b7 collateral released";
  st.note = "Collateral returns as a pull claim, so an issuer pause can't trap it.";
  st.claims = null;
  st.seq++;
  if (st === state) broadcast();
  return st;
}

function resolveNow() {
  if (state.phase !== "DUE") return state;
  resolve(state);
  broadcast();
  return state;
}

/* ------------------------------------------------------------------ server */

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".md": "text/plain; charset=utf-8",
};

function securityHeaders() {
  const origins = new Set(["http://127.0.0.1:8545"]);
  for (const candidate of [process.env.RPC, process.env.VITE_RPC_URL, CONFIG && CONFIG.rpc]) {
    if (!candidate) continue;
    try {
      origins.add(new URL(candidate).origin);
    } catch {
      /* ignore malformed override */
    }
  }
  const rpcOrigin = [...origins].join(" ");
  return {
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    "content-security-policy":
      `default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; ` +
      `connect-src 'self' ${rpcOrigin}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  };
}

function json(res, code, body) {
  res.writeHead(code, {
    ...securityHeaders(),
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body, null, 2));
}

function serveStatic(res, urlPath) {
  const rel = urlPath === "/" ? "/index.html" : urlPath.endsWith("/") ? urlPath + "index.html" : urlPath;
  const abs = path.join(ROOT, path.normalize(rel).replace(/^(\.\.[/\\])+/, ""));
  if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) return notFound(res);
  fs.readFile(abs, (err, buf) => {
    if (err) return notFound(res);
    const ext = path.extname(abs);
    const headers = {
      ...securityHeaders(),
      "content-type": TYPES[ext] || "application/octet-stream",
      "cache-control": "no-cache",
    };
    if (ext === ".html") {
      headers["set-cookie"] = `${CSRF_COOKIE}=${CSRF_TOKEN}; Path=/; SameSite=Strict; Max-Age=86400`;
    }
    res.writeHead(200, headers);
    res.end(buf);
  });
}

function notFound(res) {
  res.writeHead(404, { ...securityHeaders(), "content-type": "text/plain" });
  res.end("not found");
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function checkRequestSecurity(req) {
  const host = String(req.headers.host || "").toLowerCase();
  const allowedHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`]);
  if (!allowedHosts.has(host)) throw new HttpError(403, "host not allowed");

  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") {
    throw new HttpError(403, "cross-site request blocked");
  }

  const origin = req.headers.origin;
  if (origin) {
    const allowedOrigins = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`, `http://[::1]:${PORT}`]);
    if (!allowedOrigins.has(origin)) throw new HttpError(403, "origin not allowed");
  }
}

function checkMutationAuth(req) {
  // Node tools and curl do not send browser fetch metadata; they are local processes and already
  // have loopback access. Browser-originated mutations must present the per-start token.
  const browser = req.headers["sec-fetch-site"] || req.headers.origin;
  if (!browser) return;
  const token = req.headers["x-gavel-csrf"];
  const cookie = parseCookies(req.headers.cookie)[CSRF_COOKIE];
  if (!token || token !== CSRF_TOKEN || cookie !== CSRF_TOKEN) {
    throw new HttpError(403, "missing or invalid csrf token");
  }
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, "body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const ct = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (ct !== "application/json") throw new HttpError(415, "content-type must be application/json");
  const text = (await readBody(req)).trim();
  if (!text) return {};
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid json");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "json object required");
  }
  return body;
}

async function readOptionalJson(req) {
  const ct = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (ct !== "application/json") return {};
  return readJson(req);
}

function initials(name) {
  return name
    .split(/\s+/)
    .map((w) => w[0] || "")
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

function synthParts(apr) {
  const share = [
    ["base", 0.32, "#3f3f4a"],
    ["vol", 0.45, "#f0b90b"],
    ["corr", 0.12, "#c4b5fd"],
    ["liq", 0.08, "#7dd3fc"],
    ["buffer", 0.03, "#4ade80"],
  ];
  return share.map(([n, f, c]) => [n, Number((apr * f).toFixed(2)), c]);
}

function parseUint(v, field, max = 2n ** 256n - 1n) {
  let n;
  try {
    n = BigInt(String(v));
  } catch {
    throw new HttpError(400, `${field} must be an integer`);
  }
  if (n < 0n || n > max) throw new HttpError(400, `${field} out of range`);
  return n;
}

/**
 * Reconstruct the EIP-712 request and verify the borrower signature. Symbols and feeds are
 * derived from trusted configured token addresses, never from the request body.
 */
async function verifyRelayRequest(body) {
  const r = body.request;
  if (!r || !isAddress(r.borrower)) throw new HttpError(400, "request.borrower required");
  if (
    !Array.isArray(r.tokens) ||
    !Array.isArray(r.amounts) ||
    r.tokens.length === 0 ||
    r.tokens.length !== r.amounts.length ||
    r.tokens.length > 20
  ) {
    throw new HttpError(400, "request tokens/amounts invalid");
  }

  const tokens = r.tokens.map((t) => {
    if (!isAddress(t)) throw new HttpError(400, "request token address invalid");
    return t;
  });
  const amounts = r.amounts.map((a, i) => {
    const n = parseUint(a, `amounts[${i}]`);
    if (n === 0n) throw new HttpError(400, "request amount must be positive");
    return n;
  });
  const principal = parseUint(r.principal, "principal", 2n ** 96n - 1n);
  const tenor = parseUint(r.tenor, "tenor", 2n ** 64n - 1n);
  const quoteDeadline = parseUint(r.quoteDeadline, "quoteDeadline", 2n ** 64n - 1n);
  const nonce = parseUint(r.nonce, "nonce");
  if (principal === 0n || tenor === 0n) throw new HttpError(400, "request principal/tenor required");

  const req = { borrower: r.borrower, tokens, amounts, principal, tenor, quoteDeadline, nonce };
  const domain = gavelDomain();
  if (!domain) throw new HttpError(503, "gavel address not configured");

  const computed = hashRequest(req);
  if (!isBytes32(body.requestHash) || body.requestHash.toLowerCase() !== computed.toLowerCase()) {
    throw new HttpError(400, "requestHash does not match the signed request");
  }

  const ok = await verifyTypedData({
    address: r.borrower,
    domain,
    types: REQUEST_TYPES,
    primaryType: "Request",
    message: req,
    signature: body.borrowerSig,
  });
  if (!ok) throw new HttpError(400, "invalid borrower signature");

  const symbols = [];
  const feeds = {};
  for (const token of tokens) {
    const meta = TRUSTED_TOKENS.get(token.toLowerCase());
    if (!meta) throw new HttpError(400, `unknown collateral token ${token}`);
    symbols.push(meta.sym);
    feeds[meta.sym] = meta.feed;
  }

  return {
    requestHash: computed,
    request: {
      borrower: r.borrower,
      tokens,
      amounts: amounts.map(String),
      principal: principal.toString(),
      tenor: Number(tenor),
      quoteDeadline: Number(quoteDeadline),
      nonce: Number(nonce),
      symbols,
      feeds,
    },
    borrowerSig: body.borrowerSig,
  };
}

async function verifyRelayQuote(body, open) {
  const q = body.quote;
  if (!q || !isAddress(q.lender)) throw new HttpError(400, "quote.lender required");
  if (!isBytes32(q.requestHash)) throw new HttpError(400, "quote.requestHash required");
  if (q.requestHash.toLowerCase() !== String(open.requestHash).toLowerCase()) {
    throw new HttpError(409, "quote is for a different request");
  }

  const maxPrincipal = parseUint(q.maxPrincipal, "quote.maxPrincipal", 2n ** 96n - 1n);
  const aprBps = finiteInt(q.aprBps, 1, 100_000);
  const takeBps = finiteInt(q.takeBps, 1, 10_000);
  const expiry = parseUint(q.expiry, "quote.expiry", 2n ** 64n - 1n);
  if (maxPrincipal === 0n || aprBps === null || takeBps === null) {
    throw new HttpError(400, "quote fields invalid");
  }

  const quote = { lender: q.lender, requestHash: q.requestHash, maxPrincipal, aprBps, takeBps, expiry };
  if (expiry <= BigInt(Math.floor(Date.now() / 1000))) throw new HttpError(400, "quote is already expired");
  const domain = gavelDomain();
  if (!domain) throw new HttpError(503, "gavel address not configured");
  const ok = await verifyTypedData({
    address: q.lender,
    domain,
    types: QUOTE_TYPES,
    primaryType: "Quote",
    message: quote,
    signature: body.signature,
  });
  if (!ok) throw new HttpError(400, "invalid lender signature");

  const pricing =
    body.pricing && typeof body.pricing === "object"
      ? {
          apr: Number.isFinite(Number(body.pricing.apr)) ? Number(body.pricing.apr) : null,
          ltv: Number.isFinite(Number(body.pricing.ltv)) ? Number(body.pricing.ltv) : null,
          basket: Number.isFinite(Number(body.pricing.basket)) ? Number(body.pricing.basket) : null,
        }
      : null;

  return {
    quote: {
      lender: quote.lender,
      requestHash: quote.requestHash,
      maxPrincipal: maxPrincipal.toString(),
      aprBps,
      takeBps,
      expiry: Number(expiry),
    },
    signature: body.signature,
    pricing,
  };
}

async function handle(req, res) {
  checkRequestSecurity(req);
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const p = url.pathname;
  const post = req.method === "POST";
  if (post) checkMutationAuth(req);

  if (p === "/api/health") return json(res, 200, { ok: true, phase: state.phase, seq: state.seq });

  if (p === "/api/config" && !post) {
    return CONFIG ? json(res, 200, CONFIG) : json(res, 503, { error: "no local config (fork mode)" });
  }

  if (p === "/api/runtime.js" && !post) {
    const runtime = {
      rpc: process.env.RPC || (CONFIG && CONFIG.rpc) || "http://127.0.0.1:8545",
      chainId: Number(process.env.CHAIN_ID || (CONFIG && CONFIG.chainId) || 31337),
    };
    res.writeHead(200, {
      ...securityHeaders(),
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "no-store",
    });
    return res.end(`window.__GAVEL_CONFIG__ = ${JSON.stringify(runtime)};`);
  }

  if (p === "/api/rfq/state" && !post) return json(res, 200, rfq);

  if (p === "/api/rfq/close" && post) {
    const body = await readOptionalJson(req);
    if (rfq.requestHash && body.requestHash && body.requestHash !== rfq.requestHash) {
      return json(res, 409, { error: "not the open request" });
    }
    rfq = { requestHash: null, request: null, borrowerSig: null, ts: 0, quotes: [] };
    return json(res, 200, rfq);
  }

  if (p === "/api/rfq/reset" && post) {
    rfq = { requestHash: null, request: null, borrowerSig: null, ts: 0, quotes: [] };
    return json(res, 200, rfq);
  }

  if (p === "/api/oracle" && !post) {
    if (!feed) return json(res, 503, { error: "oracle not configured" });
    const ids = (url.searchParams.get("feeds") || "").split(",").filter(Boolean);
    if (!ids.length) return json(res, 400, { error: "feeds required" });
    try {
      const extraData = await feed.payload(ids);
      return json(res, 200, { extraData, ts: Math.floor(Date.now() / 1000) });
    } catch (e) {
      return json(res, 502, { error: String((e && e.message) || e) });
    }
  }

  if (p === "/api/prices" && !post) {
    const expected = feed ? Object.keys(feed.feedIds) : [];
    return json(res, 200, {
      marks,
      ts: Math.floor(Date.now() / 1000),
      feeds: feed ? feed.feedIds : {},
      stale: expected.filter((s) => missingMarks([s]).length > 0),
    });
  }

  if (p === "/api/state" && !post) {
    const ph = url.searchParams.get("phase");
    return json(res, 200, ph === null ? state : stateAt(Math.max(0, Math.min(5, Number(ph) || 0))));
  }

  if (p === "/api/events" && !post) {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(`data: ${JSON.stringify({ type: "state", state })}\n\n`);
    clients.add(res);
    const ka = setInterval(() => {
      try { res.write(": keep-alive\n\n"); } catch { /* noop */ }
    }, 15000);
    req.on("close", () => { clearInterval(ka); clients.delete(res); });
    return;
  }

  if (post) {
    if (p === "/api/play") { play(); return json(res, 202, { ok: true, started: true }); }
    if (p === "/api/open") {
      const external = url.searchParams.get("mode") === "external";
      await openAuction(external);
      return json(res, 200, { ok: true, started: true, mode: external ? "external" : "scripted", state });
    }
    if (p === "/api/select") {
      const id = Number(url.searchParams.get("id"));
      if (state.phase !== "AUCTION") return json(res, 409, { error: "not in auction", state });
      if (!Number.isInteger(id)) return json(res, 400, { error: "id required" });
      return json(res, 200, select(state, id));
    }
    if (p === "/api/faucet") {
      const body = await readJson(req);
      const to = String(body.address || "");
      if (!/^0x[0-9a-fA-F]{40}$/.test(to)) return json(res, 400, { error: "address required" });
      if (!CONFIG || !faucetWallet) return json(res, 503, { error: "faucet disabled on this network" });
      try {
        await faucetPub.request({ method: "anvil_setBalance", params: [to, toHex(10n ** 19n)] });
        const mints = [
          { token: CONFIG.usdt, amount: 100_000n * 10n ** 18n },
          ...CONFIG.tokens.map((t) => ({ token: t.addr, amount: 1_000n * 10n ** 18n })),
        ];
        for (const m of mints) {
          const hash = await faucetWallet.writeContract({
            address: m.token,
            abi: MINT_ABI,
            functionName: "mint",
            args: [to, m.amount],
          });
          const rc = await faucetPub.waitForTransactionReceipt({ hash });
          if (!rc || rc.status !== "success") throw new Error(`mint failed for ${m.token}`);
        }
        return json(res, 200, { ok: true });
      } catch (e) {
        return json(res, 500, { error: String((e && e.shortMessage) || (e && e.message) || e) });
      }
    }

    if (p === "/api/rfq/request") {
      const body = await readJson(req);
      if (!body.request || !body.borrowerSig) {
        return json(res, 400, { error: "request and borrowerSig required" });
      }
      rfq = { ...(await verifyRelayRequest(body)), ts: Date.now(), quotes: [] };
      return json(res, 200, rfq);
    }

    if (p === "/api/rfq/quote") {
      const body = await readJson(req);
      if (!rfq.requestHash || !rfq.request) return json(res, 409, { error: "no open request" });
      if (!body.quote || !body.signature) return json(res, 400, { error: "quote and signature required" });
      if (body.requestHash !== undefined && String(body.requestHash).toLowerCase() !== rfq.requestHash.toLowerCase()) {
        return json(res, 409, { error: "stale request" });
      }

      const verified = await verifyRelayQuote(body, rfq);
      // a new signature from the same lender replaces the old one
      const lender = verified.quote.lender.toLowerCase();
      rfq.quotes = rfq.quotes.filter((q) => String(q.quote.lender).toLowerCase() !== lender);
      rfq.quotes.push({ ...verified, ts: Date.now() });
      return json(res, 200, rfq);
    }

    if (p === "/api/request") {
      const body = await readJson(req);
      const items = Array.isArray(body.items) ? body.items : [];
      const principal = Math.round(Number(body.principal));
      if (!Number.isFinite(principal) || principal <= 0) return json(res, 400, { error: "principal required" });

      const s = initial();
      const chosen = [];
      for (const it of items) {
        const base = COLLATERAL.find((c) => c.sym === String(it.sym));
        const qty = Number(it.qty);
        if (!base || !Number.isFinite(qty) || qty <= 0) continue;
        chosen.push({ ...base, qty });
      }
      if (!chosen.length) return json(res, 400, { error: "no collateral" });

      if (feed) {
        let status = null;
        for (let i = 0; i < 3; i++) {
          status = await feed.marksStatus(true);
          if (status.fresh && status.value && Object.keys(status.value).length) {
            marks = status.value;
            break;
          }
          await new Promise((r) => setTimeout(r, 400));
        }
        if (!status || !status.fresh) {
          return json(res, 502, {
            error: "Atlas marks unavailable; refusing to price a request",
            detail: status ? status.error : "no response",
          });
        }
        const missing = missingMarks(chosen.map((c) => c.sym));
        if (missing.length) {
          return json(res, 502, { error: "missing or stale Atlas marks", missing });
        }
      }

      s.collateral = chosen;
      s.principal = principal;
      applyMarks(s);
      if (s.principal > MAX_LTV * s.collateralValue) {
        return json(res, 400, {
          error: "LTV too high",
          ltv: s.principal / s.collateralValue,
          max: Math.floor(MAX_LTV * s.collateralValue),
        });
      }

      runToken++;
      s.phase = "AUCTION";
      s.bids = [];
      s.selected = null;
      s.tx.auction = `request posted · ${chosen.length} bStocks · ${USD(s.principal)} · ${TENOR_DAYS}d · 65% max LTV`;
      state = s;
      broadcast();
      return json(res, 200, { ok: true, state });
    }
    if (p === "/api/quote") {
      if (state.phase !== "AUCTION") return json(res, 409, { error: "not in auction", phase: state.phase });
      const body = await readJson(req);
      const lender = cleanLabel(body.lender, "lender");
      const aprBps = finiteInt(body.aprBps, 1, 100_000);
      const maxPrincipal = Number(body.maxPrincipal);
      const takeBps = finiteInt(body.takeBps === undefined ? 9300 : body.takeBps, 1, 10_000);
      if (
        !lender ||
        aprBps === null ||
        takeBps === null ||
        !Number.isFinite(maxPrincipal) ||
        maxPrincipal <= 0 ||
        maxPrincipal > 1e15
      ) {
        return json(res, 400, { error: "lender, aprBps, maxPrincipal required" });
      }
      if (state.bids.some((b) => b.lender.toLowerCase() === lender.toLowerCase())) {
        return json(res, 409, { error: "lender already quoted" });
      }
      const tag = String(body.tag || initials(lender)).slice(0, 2).toUpperCase();
      if (!SAFE_TAG.test(tag)) return json(res, 400, { error: "tag must be 1-2 letters or digits" });
      const bidder = {
        lender,
        tag,
        apr: aprBps / 100,
        max: Math.round(maxPrincipal),
        take: Math.round(takeBps / 100),
        parts: cleanParts(body.parts, aprBps / 100),
      };
      const b = addBid(state, bidder, state.bids.length);
      const best = bestFundable(state);
      if (best) select(state, best.id);
      state.tx.auction =
        `quote ${state.bids.length} · ${lender} · ${(aprBps / 100).toFixed(2)}%` + (b.fills ? " · covers" : " · under size");
      broadcast();
      return json(res, 200, { ok: true, state });
    }
    if (p === "/api/accept") return json(res, 200, accept());
    if (p === "/api/mature") return json(res, 200, mature());
    if (p === "/api/resolve") return json(res, 200, resolveNow());
    if (p === "/api/close") {
      const day = Number(url.searchParams.get("day") || 11);
      if (state.phase !== "FUNDED") return json(res, 409, { error: "not in term", state });
      return json(res, 200, closeEarly(state, Math.max(1, Math.min(TENOR_DAYS - 1, day))));
    }
    if (p === "/api/reset") return json(res, 200, reset());
    return json(res, 404, { error: "unknown endpoint" });
  }

  serveStatic(res, p);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    try {
      const code = err instanceof HttpError ? err.status : 500;
      if (!res.headersSent) {
        json(res, code, { error: err && err.message ? err.message : "internal error" });
      } else {
        res.end();
      }
    } catch {
      /* client disconnected or socket already closed */
    }
    if (!(err instanceof HttpError)) console.error("[gavel] request failed:", err);
  });
});

async function boot() {
  if (feed) {
    for (let i = 0; i < 3; i++) {
      const status = await feed.marksStatus(true).catch(() => null);
      if (status && status.fresh && status.value && Object.keys(status.value).length) {
        marks = status.value;
        break;
      }
    }
    setInterval(refreshMarks, 5_000);
  }
  state = initial();
  watchFills().catch((e) => console.error("[gavel] fill watcher failed:", e));

  server.listen(PORT, HOST, () => {
    console.log(`[gavel] mockup server on http://127.0.0.1:${PORT}`);
    console.log(`[gavel] atlas marks: ${Object.keys(marks).length ? Object.keys(marks).join(", ") : "none (static)"}`);
    console.log("[gavel] GET /api/state · /api/prices · POST /api/play|open|quote|select|accept|mature|resolve|reset");
  });
}

boot().catch((e) => console.error("[gavel] startup failed:", e));

process.on("unhandledRejection", (e) => {
  console.error("[gavel] unhandled rejection:", e);
});

process.on("SIGINT", () => { console.log("\n[gavel] stopped"); process.exit(0); });
