#!/usr/bin/env node
/**
 * Write mockup/config.json for the ANTB + NVDAB BSC mainnet deployment.
 *
 *   node tools/write-mainnet-config.mjs --gavel 0x... --rpc https://bsc-dataseed.binance.org
 *
 * Reads the live Gavel parameters and token decimals, and verifies the registered feed IDs.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, http, isAddress } from "viem";

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const key = process.argv[i];
  if (!key.startsWith("--")) continue;
  args[key.slice(2)] = process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[++i] : true;
}

const rpc = args.rpc || process.env.BSC_RPC_URL || "https://bsc-dataseed.binance.org";
const gavel = args.gavel || process.env.GAVEL_ADDRESS;
const usdt = args.usdt || process.env.USDT || "0x55d398326f99059fF775485246999027B3197955";
const out = args.out || new URL("../mockup/config.json", import.meta.url);

if (!isAddress(gavel)) {
  console.error("usage: node tools/write-mainnet-config.mjs --gavel 0x... [--rpc URL] [--out PATH]");
  process.exit(1);
}
if (!isAddress(usdt)) {
  console.error("invalid USDT address");
  process.exit(1);
}

const abi = JSON.parse(readFileSync(new URL("../contracts/abi/Gavel.json", import.meta.url)));
const ERC20_ABI = [
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
];
const tokens = [
  {
    sym: "ANTB",
    name: "Anthropic",
    feed: String(process.env.ANTB_FEED || "1169"),
    addr: process.env.ANTB || "0x38dd26788cf2d901e3abf04efe3007d459d0fc53",
  },
  {
    sym: "NVDAB",
    name: "NVIDIA",
    feed: String(process.env.NVDAB_FEED || "1005"),
    addr: process.env.NVDAB || "0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436",
  },
];
for (const t of tokens) {
  if (!isAddress(t.addr)) {
    console.error(`invalid ${t.sym} address: ${t.addr}`);
    process.exit(1);
  }
}

const chain = {
  id: 56,
  name: "bsc",
  nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 },
  rpcUrls: { default: { http: [rpc] } },
};
const pub = createPublicClient({ chain, transport: http(rpc) });

const feedHex = (id) => `0x${Number(id).toString(16).padStart(8, "0")}`;
const read = (functionName, address = gavel, extraArgs = []) =>
  pub.readContract({ address, abi, functionName, args: extraArgs });

const chainId = await pub.getChainId();
if (chainId !== 56) {
  console.error(`expected BSC mainnet chain 56, RPC reports ${chainId}`);
  process.exit(1);
}

const [maxLtvBps, maintenanceLtvBps, liquidationBonusBps, gracePeriod] = await Promise.all([
  read("maxLtvBps"),
  read("maintenanceLtvBps"),
  read("liquidationBonusBps"),
  read("gracePeriod"),
]);

for (const t of tokens) {
  const [decimals, feed] = await Promise.all([
    pub.readContract({ address: t.addr, abi: ERC20_ABI, functionName: "decimals" }),
    read("feedOf", gavel, [t.addr]),
  ]);
  t.decimals = Number(decimals);
  const expected = feedHex(t.feed).toLowerCase();
  const actual = String(feed).toLowerCase();
  if (actual !== expected) {
    console.error(`feed mismatch for ${t.sym}: on-chain ${actual}, expected ${expected}`);
    process.exit(1);
  }
  if (t.decimals === 0 || t.decimals > 36) {
    console.error(`${t.sym} has implausible decimals: ${t.decimals}`);
    process.exit(1);
  }
}

const config = {
  chainId: 56,
  rpc,
  gavel,
  usdt,
  demo: false,
  maxLtvBps: Number(maxLtvBps),
  maintenanceLtvBps: Number(maintenanceLtvBps),
  liquidationBonusBps: Number(liquidationBonusBps),
  gracePeriod: Number(gracePeriod),
  tokens,
  deployedAt: new Date().toISOString(),
};

writeFileSync(out, JSON.stringify(config, null, 2));
console.log(`wrote ${out.toString()}`);
console.log(
  JSON.stringify(
    {
      gavel,
      usdt,
      maxLtvBps: config.maxLtvBps,
      maintenanceLtvBps: config.maintenanceLtvBps,
      liquidationBonusBps: config.liquidationBonusBps,
      gracePeriod: config.gracePeriod,
      tokens: tokens.map((t) => `${t.sym}=${t.addr} feed=${t.feed} decimals=${t.decimals}`),
    },
    null,
    2,
  ),
);
