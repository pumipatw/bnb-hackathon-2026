import { createPublicClient, createWalletClient, custom, http, encodeFunctionData, concatHex, parseUnits, formatUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import gavelAbi from "../../contracts/abi/Gavel.json";

export { gavelAbi };

// Vite env overrides keep the demo configurable without editing source.
const ENV = (import.meta && import.meta.env) || {};
const RUNTIME = (typeof window !== "undefined" && window.__GAVEL_CONFIG__) || {};
export const RPC = RUNTIME.rpc || ENV.VITE_RPC_URL || "http://127.0.0.1:8545";
export const CHAIN_ID = Number(RUNTIME.chainId || ENV.VITE_CHAIN_ID || 31337);
export const CHAIN = {
  id: CHAIN_ID,
  name: "anvil",
  nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
};

export const ERC20 = [
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
];

export const BSTOCK = [
  ...ERC20,
  { type: "function", name: "uiMultiplier", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "fromUIAmount", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "uint256" }] },
];

export const REQUEST_TYPES = {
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
export const QUOTE_TYPES = {
  Quote: [
    { name: "lender", type: "address" },
    { name: "requestHash", type: "bytes32" },
    { name: "maxPrincipal", type: "uint96" },
    { name: "aprBps", type: "uint16" },
    { name: "takeBps", type: "uint16" },
    { name: "expiry", type: "uint64" },
  ],
};

export const domain = (gavel) => ({ name: "Gavel", version: "1", chainId: CHAIN.id, verifyingContract: gavel });
export const usd = (n) => "$" + Math.round(Number(n)).toLocaleString("en-US");
export const statusNames = ["Funded", "Repaid", "Closed early", "Defaulted", "Liquidated"];
export const statusClass = ["Funded", "Repaid", "Closed", "Defaulted", "Liquidated"];

export const ANVIL = {
  borrower: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  lender: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
};

export const pub = createPublicClient({ chain: CHAIN, transport: http(RPC) });
export const clients = (pk) => {
  const account = privateKeyToAccount(pk);
  return { account, wallet: createWalletClient({ account, chain: CHAIN, transport: http(RPC) }) };
};

export function injectedAvailable() {
  return typeof window !== "undefined" && Boolean(window.ethereum);
}

export function injectedClients(address) {
  if (!injectedAvailable()) throw new Error("no injected wallet");
  const wallet = createWalletClient({ account: address, chain: CHAIN, transport: custom(window.ethereum) });
  // viem's JSON-RPC account only carries an address; expose the signing methods the app uses.
  const account = {
    address,
    type: "json-rpc",
    signTypedData: (args) => wallet.signTypedData({ ...args, account: address }),
    signMessage: (args) => wallet.signMessage({ ...args, account: address }),
  };
  return { account, wallet };
}

export async function requestInjectedAddress() {
  if (!injectedAvailable()) throw new Error("no injected wallet");
  const wallet = createWalletClient({ chain: CHAIN, transport: custom(window.ethereum) });
  const [address] = await wallet.requestAddresses();
  if (!address) throw new Error("wallet did not return an account");
  return address;
}

/** Demo mode uses a session-only local key; injected mode uses the browser wallet. */
export function clientsForRole(role, fallbackPk) {
  const mode = typeof sessionStorage !== "undefined" ? sessionStorage.getItem("gavel.walletMode") : null;
  const address = typeof sessionStorage !== "undefined" ? sessionStorage.getItem("gavel.injectedAddress") : null;
  if (mode === "injected" && address) return injectedClients(address);
  const pk = (typeof sessionStorage !== "undefined" && sessionStorage.getItem(`gavel.${role}Pk`)) || fallbackPk;
  return clients(pk);
}

export function csrfToken() {
  if (typeof document === "undefined") return "";
  const m = document.cookie.match(/(?:^|;\s*)gavel_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}

export async function getConfig() {
  const r = await fetch("/api/config");
  return r.ok ? r.json() : null;
}

export async function getMarket() {
  const j = await (await fetch("/api/prices")).json();
  return { marks: j.marks || {}, stale: Array.isArray(j.stale) ? j.stale : [], ts: Number(j.ts || 0) };
}

export async function getPrices() {
  return (await getMarket()).marks;
}

export async function getRelay() {
  return (await fetch("/api/rfq/state")).json();
}

export async function postJson(path, body) {
  const r = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-gavel-csrf": csrfToken() },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

export async function getPayload(feeds) {
  const j = await (await fetch(`/api/oracle?feeds=${feeds.join(",")}`)).json();
  if (!j.extraData) throw new Error(j.error || "no oracle payload");
  return j.extraData;
}

export function hydrate(st) {
  const r = st.request;
  return {
    requestHash: st.requestHash,
    signature: st.borrowerSig,
    request: {
      borrower: r.borrower,
      tokens: r.tokens,
      amounts: r.amounts.map((a) => BigInt(a)),
      principal: BigInt(r.principal),
      tenor: BigInt(r.tenor),
      quoteDeadline: BigInt(r.quoteDeadline),
      nonce: BigInt(r.nonce),
    },
    syms: r.symbols || [],
    feeds: r.feeds || {},
  };
}

export const MAX_LTV = 0.65;
export const STALE_SECONDS = 180;

export function markFresh(mark) {
  return Boolean(mark && Number(mark.price) > 0 && Number.isFinite(Number(mark.ts)) && Date.now() / 1000 - Number(mark.ts) <= STALE_SECONDS);
}

/** Load decimals and the BEP-677/EIP-8056 UI multiplier for each configured token. */
export async function loadTokenMeta(tokens) {
  const out = {};
  for (const t of tokens || []) {
    let decimals = Number(t.decimals || 18);
    let multiplier = 10n ** 18n;
    try {
      decimals = Number(await pub.readContract({ address: t.addr, abi: ERC20, functionName: "decimals" }));
    } catch {
      /* keep configured default */
    }
    try {
      multiplier = await pub.readContract({ address: t.addr, abi: BSTOCK, functionName: "uiMultiplier" });
    } catch {
      /* not a bStock; 1.0 */
    }
    out[t.sym] = { ...t, decimals, multiplier };
  }
  return out;
}

/** Mirrors Gavel._valueAmount: raw * uiMultiplier * price / (1e18 * 10^decimals). */
export function assetValue18(raw, meta, price18) {
  const mult = meta?.multiplier ?? 10n ** 18n;
  const decimals = BigInt(meta?.decimals ?? 18);
  return (BigInt(raw) * BigInt(mult) * BigInt(price18)) / (10n ** 18n * 10n ** decimals);
}

/** UI token amount -> raw token amount, rounded down. */
export function rawFromUI(uiAmount, meta) {
  const mult = meta?.multiplier ?? 10n ** 18n;
  return (BigInt(uiAmount) * 10n ** 18n) / mult;
}

/** Raw token amount -> UI token amount. */
export function uiFromRaw(raw, meta) {
  const mult = meta?.multiplier ?? 10n ** 18n;
  return (BigInt(raw) * mult) / 10n ** 18n;
}

export function priceWei(price) {
  const n = Number(price);
  return n > 0 && Number.isFinite(n) ? parseUnits(n.toFixed(18), 18) : 0n;
}

export function to18(amount, decimals) {
  const d = BigInt(decimals);
  return d <= 18n ? BigInt(amount) * 10n ** (18n - d) : BigInt(amount) / 10n ** (d - 18n);
}

/**
 * Price a basket exactly the way Gavel does. `amounts` are raw token units.
 * Returns `{ valid, missing, value18, value, ltv, basketVol, components, apr }`.
 */
export function priceModel(syms, amounts, prices, principal18, metas = {}) {
  const missing = [];
  let value18 = 0n;
  const parts = [];
  syms.forEach((s, i) => {
    const mark = prices[s];
    if (!markFresh(mark)) {
      missing.push(s);
      return;
    }
    const v = value18Of(amounts[i], metas[s], priceWei(mark.price));
    value18 += v;
    parts.push([s, v]);
  });

  const valid = missing.length === 0 && value18 > 0n;
  const value = Number(value18 / 10n ** 18n);
  const principal = BigInt(principal18 || 0n);
  const ltv = value18 > 0n ? Number((principal * 10_000n) / value18) / 10_000 : 0;

  const vol = { ANTB: 0.7, NVDAB: 0.52, TSLAB: 0.61, MSTRB: 0.78 };
  const weights = value18 > 0n ? parts.map(([s, v]) => [s, Number((v * 10_000n) / value18) / 10_000]) : [];
  const basketVol = weights.reduce((a, [s, w]) => a + w * (vol[s] ?? 0.65), 0);
  const base = valid ? Math.max(0.5, 4.0 - Math.max(0, (MAX_LTV - ltv) * 8)) : 0;
  const components = { base: +base.toFixed(2), vol: +(8.5 * basketVol).toFixed(2), corr: 1.5, liq: 1.2, buffer: 0.4 };
  return {
    valid,
    missing,
    value18,
    value,
    ltv,
    basketVol,
    components,
    apr: valid ? +Object.values(components).reduce((a, v) => a + v, 0).toFixed(2) : 0,
  };
}

function value18Of(raw, meta, price18) {
  return assetValue18(raw, meta, price18);
}

export async function waitOk(hash) {
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (!rc || rc.status !== "success") throw new Error(`transaction reverted: ${hash}`);
  return rc;
}

export async function ensureApprovals(account, wallet, gavel, items, log) {
  for (const it of items) {
    const allowance = await pub.readContract({ address: it.token, abi: ERC20, functionName: "allowance", args: [account, gavel] });
    if (allowance < it.amount) {
      log?.(`approving ${it.sym}…`);
      const hash = await wallet.writeContract({ address: it.token, abi: ERC20, functionName: "approve", args: [gavel, 2n ** 256n - 1n] });
      await waitOk(hash);
    }
  }
}

export async function ensureCurrencyApproval(account, wallet, token, spender, amount, log) {
  const allowance = await pub.readContract({ address: token, abi: ERC20, functionName: "allowance", args: [account, spender] });
  if (allowance >= amount) return;
  log?.("approving settlement currency…");
  const hash = await wallet.writeContract({ address: token, abi: ERC20, functionName: "approve", args: [spender, 2n ** 256n - 1n] });
  await waitOk(hash);
}

export const fmt = (n, d = 2) => Number(n).toLocaleString("en-US", { maximumFractionDigits: d });
export { parseUnits, formatUnits, encodeFunctionData, concatHex };
