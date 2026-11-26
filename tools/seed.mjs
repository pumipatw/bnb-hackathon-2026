#!/usr/bin/env node
/**
 * Seed an anvil fork for the live frontend: deploy Gavel, register feeds, fund the borrower
 * with bStocks (storage slots) and hand out USDT.
 *
 *   node tools/seed.mjs            # deploy + fund
 *   node tools/seed.mjs --publish  # also sign and publish a request to the relay
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, encodeAbiParameters, keccak256, toHex, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = process.env.RPC || "http://127.0.0.1:8545";
const CHAIN = {
  id: 31337,
  name: "anvil",
  nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
};
const pub = createPublicClient({ chain: CHAIN, transport: http(RPC) });
const walletFor = (a) => createWalletClient({ account: a, chain: CHAIN, transport: http(RPC) });

const KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
];
const [deployer, borrower, lenderA, lenderB, lenderC, lenderD] = KEYS.map((k) => privateKeyToAccount(k));
const LENDERS = [lenderA, lenderB, lenderC, lenderD];

// Local mode: use deployed mock tokens from config.json. Fork mode: ignore stale local addresses
// and use the real BSC token set. The resulting config is written back for the relay/UI.
const FORK_MODE = process.argv.includes("--fork") || process.env.FORK === "1";
let LOCAL_CONFIG = null;
try {
  LOCAL_CONFIG = JSON.parse(readFileSync(new URL("../mockup/config.json", import.meta.url)));
} catch {}
const localToken = (sym) => (LOCAL_CONFIG ? LOCAL_CONFIG.tokens.find((t) => t.sym === sym).addr : null);

const REAL_NVDAB = "0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436";
const REAL_TSLAB = "0x5b1910eAaD6450E50f816082Aa078C41F10C292f";
const REAL_MSTRB = "0xe87afb3076aeb0f9b14e368de8145ae6a2826a14";
const REAL_USDT = "0x55d398326f99059fF775485246999027B3197955";
const NVDAB = FORK_MODE ? REAL_NVDAB : localToken("NVDAB") || REAL_NVDAB;
const TSLAB = FORK_MODE ? REAL_TSLAB : localToken("TSLAB") || REAL_TSLAB;
const MSTRB = FORK_MODE ? REAL_MSTRB : localToken("MSTRB") || REAL_MSTRB;
const USDT = FORK_MODE ? REAL_USDT : (LOCAL_CONFIG && LOCAL_CONFIG.usdt) || REAL_USDT;
const ATLAS_SIGNER = "0x59eD4701224fD9e2a85Ef2946c2ab828C1dDC600";
const FEEDS = [
  [NVDAB, "1005"],
  [TSLAB, "1206"],
  [MSTRB, "1115"],
];
const ERC20_NAMESPACE = "0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00";
const ERC20_ALLOWANCES = "0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace01";
const ZERO_SLOT_2 = "0x0000000000000000000000000000000000000000000000000000000000000002";
const MAX = 2n ** 256n - 1n;

/** Write an allowance straight into storage (avoids eth_call simulation on forked public nodes). */
async function setAllowance(token, owner, spender, amount, slot) {
  const inner = keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [owner, slot]));
  const outer = keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [spender, inner]));
  await pub.request({ method: "anvil_setStorageAt", params: [token, outer, toHex(amount, { size: 32 })] });
}

const art = JSON.parse(readFileSync(new URL("../contracts/out/Gavel.sol/Gavel.json", import.meta.url)));
const E18 = 10n ** 18n;

async function deal(token, to, amount, base = ERC20_NAMESPACE) {
  const slot = typeof base === "string"
    ? keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [to, base]))
    : keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [to, BigInt(base)]));
  await pub.request({ method: "anvil_setStorageAt", params: [token, slot, toHex(amount, { size: 32 })] });
}

const dw = walletFor(deployer);
let gavel = process.env.GAVEL || (!FORK_MODE && LOCAL_CONFIG && LOCAL_CONFIG.gavel);
if (gavel) {
  console.log(`reusing Gavel ${gavel}`);
} else {
  const hash = await dw.deployContract({
    abi: art.abi,
    bytecode: art.bytecode.object,
    args: [USDT, 0n, ATLAS_SIGNER, 6500, 8000, 800],
  });
  const rc = await pub.waitForTransactionReceipt({ hash });
  gavel = rc.contractAddress;

  for (const [token, feed] of FEEDS) {
    const h = await dw.writeContract({
      address: gavel,
      abi: art.abi,
      functionName: "setFeed",
      args: [token, `0x${Number(feed).toString(16).padStart(8, "0")}`],
    });
    await pub.waitForTransactionReceipt({ hash: h });
  }
}

const config = {
  chainId: 31337,
  rpc: RPC,
  gavel,
  usdt: USDT,
  demo: true,
  maxLtvBps: 6500,
  maintenanceLtvBps: 8000,
  liquidationBonusBps: 800,
  gracePeriod: 0,
  tokens: [
    { sym: "NVDAB", name: "NVIDIA", feed: "1005", addr: NVDAB, decimals: 18 },
    { sym: "TSLAB", name: "Tesla", feed: "1206", addr: TSLAB, decimals: 18 },
    { sym: "MSTRB", name: "Strategy", feed: "1115", addr: MSTRB, decimals: 18 },
  ],
  deployedAt: new Date().toISOString(),
};
writeFileSync(new URL("../mockup/config.json", import.meta.url), JSON.stringify(config, null, 2));
console.log(`WROTE_CONFIG=${new URL("../mockup/config.json", import.meta.url).pathname}`);

if (!process.argv.includes("--publish-only")) {
await deal(NVDAB, borrower.address, 2_400n * E18);
await deal(TSLAB, borrower.address, 700n * E18);
await deal(MSTRB, borrower.address, 2_400n * E18);
for (const l of LENDERS) await deal(USDT, l.address, 2_000_000n * E18, 1);
await deal(USDT, borrower.address, 200_000n * E18, 1);

// approvals written to storage: same effect as approve(), no simulation needed
for (const l of LENDERS) await setAllowance(USDT, l.address, gavel, MAX, ZERO_SLOT_2);
await setAllowance(USDT, borrower.address, gavel, MAX, ZERO_SLOT_2);
for (const token of [NVDAB, TSLAB, MSTRB]) await setAllowance(token, borrower.address, gavel, MAX, ERC20_ALLOWANCES);

}

console.log(`GAVEL=${gavel}`);
console.log(`borrower=${borrower.address}`);
console.log(`lenders=${[lenderA, lenderB, lenderC].map((l) => l.address).join(",")}`);

if (process.argv.includes("--publish")) {
  const relay = process.env.RELAY || "http://127.0.0.1:4173";
  const now = Math.floor(Date.now() / 1000);
  const request = {
    borrower: borrower.address,
    tokens: [NVDAB, TSLAB, MSTRB],
    amounts: [2_400n * E18, 700n * E18, 2_400n * E18],
    principal: 500_000n * E18,
    tenor: 30n * 24n * 60n * 60n,
    quoteDeadline: BigInt(now + 3600),
    nonce: BigInt(now),
  };
  const domain = { name: "Gavel", version: "1", chainId: 31337, verifyingContract: gavel };
  const types = {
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
  const requestHash = await pub.readContract({ address: gavel, abi: art.abi, functionName: "hashRequest", args: [request] });
  const signature = await borrower.signTypedData({ domain, types, primaryType: "Request", message: request });
  const res = await fetch(`${relay}/api/rfq/request`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      requestHash,
      borrowerSig: signature,
      request: {
        borrower: request.borrower,
        tokens: request.tokens,
        amounts: request.amounts.map(String),
        principal: request.principal.toString(),
        tenor: Number(request.tenor),
        quoteDeadline: Number(request.quoteDeadline),
        nonce: Number(request.nonce),
        symbols: ["NVDAB", "TSLAB", "MSTRB"],
        feeds: { NVDAB: "1005", TSLAB: "1206", MSTRB: "1115" },
      },
    }),
  });
  const body = await res.json();
  console.log(res.ok ? `published request ${requestHash.slice(0, 10)}…` : `publish failed: ${body.error}`);
}
