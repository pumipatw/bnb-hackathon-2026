import { readFileSync } from "node:fs";
import {
  createPublicClient, createWalletClient, http, encodeFunctionData, concatHex, verifyTypedData,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

const art = JSON.parse(readFileSync(new URL("../contracts/out/Gavel.sol/Gavel.json", import.meta.url)));
let config = null;
try {
  config = JSON.parse(readFileSync(new URL("../mockup/config.json", import.meta.url)));
} catch {}
const trusted = new Map((config?.tokens || []).map((t) => [t.addr.toLowerCase(), t]));
const rpc = process.env.RPC || "http://127.0.0.1:8545";
const chainId = Number(process.env.CHAIN_ID || config?.chainId || 31337);
const chain = { id: chainId, name: "anvil", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
const t = http(rpc);
const pub = createPublicClient({ chain, transport: t });
const acct = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const wallet = createWalletClient({ account: acct, chain, transport: t });
const base = process.env.RELAY || "http://127.0.0.1:4173";
const gavel = process.argv[2] || process.env.GAVEL_ADDRESS || config?.gavel;
if (!gavel) {
  console.error("usage: node fill-relay.mjs <gavel>");
  process.exit(1);
}

const fetchJson = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
  return body;
};

const st = await fetchJson(`${base}/api/rfq/state`);
const r = st.request;
if (!r) throw new Error("no open request");

const requestMessage = {
  borrower: r.borrower,
  tokens: r.tokens,
  amounts: r.amounts.map(BigInt),
  principal: BigInt(r.principal),
  tenor: BigInt(r.tenor),
  quoteDeadline: BigInt(r.quoteDeadline),
  nonce: BigInt(r.nonce),
};
const domain = { name: "Gavel", version: "1", chainId, verifyingContract: gavel };

const computed = await pub.readContract({ address: gavel, abi: art.abi, functionName: "hashRequest", args: [requestMessage] });
if (String(computed).toLowerCase() !== String(st.requestHash).toLowerCase()) {
  throw new Error("relay requestHash does not match the request");
}
if (acct.address.toLowerCase() !== String(r.borrower).toLowerCase()) {
  throw new Error(`filler ${acct.address} is not the request borrower ${r.borrower}`);
}
const borrowerOk = await verifyTypedData({
  address: r.borrower,
  domain,
  types: {
    Request: [
      { name: "borrower", type: "address" },
      { name: "tokens", type: "address[]" },
      { name: "amounts", type: "uint256[]" },
      { name: "principal", type: "uint96" },
      { name: "tenor", type: "uint64" },
      { name: "quoteDeadline", type: "uint64" },
      { name: "nonce", type: "uint256" },
    ],
  },
  primaryType: "Request",
  message: requestMessage,
  signature: st.borrowerSig,
});
if (!borrowerOk) throw new Error("invalid borrower signature");

const quoteTypes = {
  Quote: [
    { name: "lender", type: "address" },
    { name: "requestHash", type: "bytes32" },
    { name: "maxPrincipal", type: "uint96" },
    { name: "aprBps", type: "uint16" },
    { name: "takeBps", type: "uint16" },
    { name: "expiry", type: "uint64" },
  ],
};

let chosen = null;
for (const q of (st.quotes || []).sort((a, b) => a.quote.aprBps - b.quote.aprBps)) {
  try {
    if (String(q.quote.requestHash).toLowerCase() !== String(st.requestHash).toLowerCase()) continue;
    if (BigInt(q.quote.maxPrincipal) < requestMessage.principal) continue;
    const message = {
      lender: q.quote.lender,
      requestHash: q.quote.requestHash,
      maxPrincipal: BigInt(q.quote.maxPrincipal),
      aprBps: Number(q.quote.aprBps),
      takeBps: Number(q.quote.takeBps),
      expiry: BigInt(q.quote.expiry),
    };
    const ok = await verifyTypedData({ address: q.quote.lender, domain, types: quoteTypes, primaryType: "Quote", message, signature: q.signature });
    if (ok) {
      chosen = { q, message };
      break;
    }
  } catch {
    /* try the next quote */
  }
}
if (!chosen) throw new Error("no valid fundable quote");

// Derive feeds from trusted token addresses, never from relay-supplied metadata.
const feeds = requestMessage.tokens.map((addr) => {
  const meta = trusted.get(String(addr).toLowerCase());
  if (!meta || !meta.feed) throw new Error(`unknown or unconfigured token ${addr}`);
  return meta.feed;
});
const { extraData } = await fetchJson(`${base}/api/oracle?feeds=${feeds.join(",")}`);
if (!extraData) throw new Error("no oracle payload");

const erc20 = [
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
];
for (let i = 0; i < requestMessage.tokens.length; i++) {
  const token = requestMessage.tokens[i];
  const amount = requestMessage.amounts[i];
  const allowance = await pub.readContract({ address: token, abi: erc20, functionName: "allowance", args: [acct.address, gavel] });
  if (allowance < amount) {
    const h = await wallet.writeContract({ address: token, abi: erc20, functionName: "approve", args: [gavel, 2n ** 256n - 1n] });
    const ar = await pub.waitForTransactionReceipt({ hash: h });
    if (!ar || ar.status !== "success") throw new Error(`approve failed for ${token}`);
  }
}

const data = concatHex([
  encodeFunctionData({ abi: art.abi, functionName: "fill", args: [requestMessage, st.borrowerSig, chosen.message, chosen.q.signature] }),
  extraData,
]);
const now = Math.floor(Date.now() / 1000);
const latest = await pub.getBlock();
if (now > Number(latest.timestamp)) {
  await pub.request({ method: "evm_setNextBlockTimestamp", params: [now] });
}
const hash = await wallet.sendTransaction({ to: gavel, data });
const rc = await pub.waitForTransactionReceipt({ hash });
if (!rc || rc.status !== "success") throw new Error(`fill reverted in block ${rc?.blockNumber}`);
console.log("fill block", rc.blockNumber, "gas", rc.gasUsed, "status", rc.status);
const count = await pub.readContract({ address: gavel, abi: art.abi, functionName: "loanCount" });
const l = await pub.readContract({ address: gavel, abi: art.abi, functionName: "loanOf", args: [count] });
console.log("loan", count.toString(), "apr", Number(l[3]) / 100 + "%", "principal", (Number(l[2]) / 1e18).toLocaleString());
