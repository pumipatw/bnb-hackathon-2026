#!/usr/bin/env node
/**
 * Schedule a corporate-action epoch for a collateral token.
 *
 *   OWNER_PK=0x... GAVEL_ADDRESS=0x... RPC=http://127.0.0.1:8545 \
 *     node tools/set-feed-epoch.mjs 0xToken 1767225600
 *
 * After this call, fills and liquidations revert until Atlas returns a price whose aggregate
 * timestamp is at or after the epoch. Use 0 to disable the check.
 */
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const [token, effectiveAtRaw] = process.argv.slice(2);
if (!token || effectiveAtRaw === undefined) {
  console.error("usage: OWNER_PK=... GAVEL_ADDRESS=... node tools/set-feed-epoch.mjs <token> <effectiveAt>");
  process.exit(1);
}
const key = process.env.OWNER_PK;
const gavel = process.env.GAVEL_ADDRESS;
if (!key || !gavel) {
  console.error("OWNER_PK and GAVEL_ADDRESS are required");
  process.exit(1);
}
const rpc = process.env.RPC || "http://127.0.0.1:8545";
const chainId = Number(process.env.CHAIN_ID || 31337);
const chain = { id: chainId, name: "anvil", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
const pub = createPublicClient({ chain, transport: http(rpc) });
const wallet = createWalletClient({ account: privateKeyToAccount(key), chain, transport: http(rpc) });
const art = JSON.parse(readFileSync(new URL("../contracts/out/Gavel.sol/Gavel.json", import.meta.url)));

const effectiveAt = BigInt(effectiveAtRaw);
const hash = await wallet.writeContract({
  address: gavel,
  abi: art.abi,
  functionName: "setFeedEpoch",
  args: [token, effectiveAt],
});
const rc = await pub.waitForTransactionReceipt({ hash });
if (!rc || rc.status !== "success") throw new Error("setFeedEpoch reverted");
console.log(`feed epoch set: token=${token} effectiveAt=${effectiveAt} block=${rc.blockNumber}`);
