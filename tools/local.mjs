#!/usr/bin/env node
/**
 * Local (no fork) environment: deploy mock USDT + mock bStocks + Gavel on anvil,
 * fund the dev accounts, and write mockup/config.json for the UI, faucet and bots.
 *
 *   anvil --chain-id 31337
 *   node tools/local.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = process.env.RPC || "http://127.0.0.1:8545";
const ATLAS_SIGNER = "0x59eD4701224fD9e2a85Ef2946c2ab828C1dDC600";
const KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
];

const chain = {
  id: 31337,
  name: "anvil",
  nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
};
const t = http(RPC);
const pub = createPublicClient({ chain, transport: t });
const deployer = privateKeyToAccount(KEYS[0]);
const wallet = createWalletClient({ account: deployer, chain, transport: t });

const load = (p) => JSON.parse(readFileSync(new URL(`../contracts/out/${p}`, import.meta.url)));
const gavelArt = load("Gavel.sol/Gavel.json");
const erc20Art = load("MockERC20.sol/MockERC20.json");
const bstockArt = load("MockBStock.sol/MockBStock.json");

const E18 = 10n ** 18n;
const TOKENS = [
  { sym: "NVDAB", name: "NVIDIA", feed: "1005" },
  { sym: "TSLAB", name: "Tesla", feed: "1206" },
  { sym: "MSTRB", name: "Strategy", feed: "1115" },
];

async function deploy(art, args) {
  const hash = await wallet.deployContract({ abi: art.abi, bytecode: art.bytecode.object, args });
  const rc = await pub.waitForTransactionReceipt({ hash });
  return rc.contractAddress;
}

const usdt = await deploy(erc20Art, ["Tether USD", "USDT", 18]);
const tokens = [];
for (const tk of TOKENS) {
  const addr = await deploy(bstockArt, [tk.name, tk.sym]);
  tokens.push({ ...tk, addr, decimals: 18 });
}

const gavel = await deploy(gavelArt, [usdt, 86400n, ATLAS_SIGNER, 6500, 8000, 800]);
for (const tk of tokens) {
  const hash = await wallet.writeContract({
    address: gavel,
    abi: gavelArt.abi,
    functionName: "setFeed",
    args: [tk.addr, `0x${Number(tk.feed).toString(16).padStart(8, "0")}`],
  });
  await pub.waitForTransactionReceipt({ hash });
}

// fund the anvil dev accounts so the wallet manager opens with usable balances
for (const k of KEYS) {
  const to = privateKeyToAccount(k).address;
  for (const c of [{ addr: usdt, amount: 1_000_000n * E18 }, ...tokens.map((tk) => ({ addr: tk.addr, amount: 5_000n * E18 }))]) {
    const hash = await wallet.writeContract({
      address: c.addr,
      abi: [{ type: "function", name: "mint", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [] }],
      functionName: "mint",
      args: [to, c.amount],
    });
    await pub.waitForTransactionReceipt({ hash });
  }
}

// lenders must let the borrower pull the principal
const approveArt = [{ type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] }];
for (const k of KEYS) {
  const w = createWalletClient({ account: privateKeyToAccount(k), chain, transport: t });
  const hash = await w.writeContract({ address: usdt, abi: approveArt, functionName: "approve", args: [gavel, 2n ** 256n - 1n] });
  await pub.waitForTransactionReceipt({ hash });
}

const config = {
  chainId: 31337,
  rpc: RPC,
  gavel,
  usdt,
  demo: true,
  maxLtvBps: 6500,
  maintenanceLtvBps: 8000,
  liquidationBonusBps: 800,
  gracePeriod: 86400,
  tokens,
  deployedAt: new Date().toISOString(),
};
writeFileSync(new URL("../mockup/config.json", import.meta.url), JSON.stringify(config, null, 2));

console.log(`GAVEL=${gavel}`);
console.log(`USDT=${usdt}`);
console.log(`tokens: ${tokens.map((tk) => `${tk.sym}=${tk.addr}`).join(" ")}`);
