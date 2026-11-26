#!/usr/bin/env node
/**
 * End-to-end on an anvil fork of BNB Chain, with the real bStocks, real USDT and a real Atlas payload.
 *
 *   1. anvil --fork-url https://bsc-dataseed.binance.org --chain-id 31337
 *   2. node tools/e2e.mjs
 *
 * Deploys Gavel, funds a borrower with bStocks via storage slots, signs a Request (borrower) and a
 * Quote (lender) as EIP-712, then submits fill() with the Atlas payload appended to calldata.
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import {
  createPublicClient,
  createWalletClient,
  http,
  encodeAbiParameters,
  encodeFunctionData,
  concatHex,
  keccak256,
  toHex,
  parseAbi,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { PullOracleConsumerClient } from "@atlas-oracle/pull-oracle-consumer-sdk";

const RPC = process.env.RPC || "http://127.0.0.1:8545";
const CHAIN_ID = 31337;
const chain = {
  id: CHAIN_ID,
  name: "anvil",
  nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
};
const transport = http(RPC);
const pub = createPublicClient({ chain, transport });
const walletFor = (account) => createWalletClient({ account, chain, transport });

// anvil default keys
const KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
];
const [owner, borrower, lender] = KEYS.map((k) => privateKeyToAccount(k));

const NVDAB = "0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436";
const TSLAB = "0x5b1910eAaD6450E50f816082Aa078C41F10C292f";
const MSTRB = "0xe87afb3076aeb0f9b14e368de8145ae6a2826a14";
const USDT = "0x55d398326f99059fF775485246999027B3197955";
const ATLAS_SIGNER = "0x59eD4701224fD9e2a85Ef2946c2ab828C1dDC600";

const FEEDS = { NVDAB: "1005", TSLAB: "1206", MSTRB: "1115" };
const ERC20_NAMESPACE = "0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00";

const ERC20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function decimals() view returns (uint8)",
]);

const art = JSON.parse(readFileSync(new URL("../contracts/out/Gavel.sol/Gavel.json", import.meta.url)));
const abi = art.abi;

const E18 = 10n ** 18n;
const fmt = (x) => (Number(x) / 1e18).toLocaleString("en-US", { maximumFractionDigits: 2 });

async function waitOk(hash, label) {
  const rc = await pub.waitForTransactionReceipt({ hash });
  assert.equal(rc.status, "success", `${label || "transaction"} reverted`);
  return rc;
}

/** Write an ERC20 balance straight into storage (OZ v5 namespaced layout). */
async function deal(token, to, amount, base = ERC20_NAMESPACE) {
  const slot = typeof base === "string"
    ? keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [to, base]))
    : keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [to, BigInt(base)]));
  await pub.request({
    method: "anvil_setStorageAt",
    params: [token, slot, toHex(amount, { size: 32 })],
  });
}

async function main() {
  const chainId = await pub.getChainId();
  console.log(`anvil up · chain ${chainId} · block ${await pub.getBlockNumber()}`);

  // ---- deploy
  const ownerWallet = walletFor(owner);
  const deployHash = await ownerWallet.deployContract({
    abi,
    bytecode: art.bytecode.object,
    args: [USDT, 0n, ATLAS_SIGNER, 6500, 8000, 800],
  });
  const deployRc = await waitOk(deployHash, "deploy");
  const gavel = deployRc.contractAddress;
  assert.ok(gavel, "deployment did not return a contract address");
  console.log(`Gavel deployed at ${gavel} (gas ${deployRc.gasUsed})`);

  for (const [sym, feed] of Object.entries(FEEDS)) {
    const token = { NVDAB, TSLAB, MSTRB }[sym];
    const h = await ownerWallet.writeContract({
      address: gavel,
      abi,
      functionName: "setFeed",
      args: [token, `0x${Number(feed).toString(16).padStart(8, "0")}`],
    });
    await waitOk(h, `setFeed ${sym}`);
  }
  console.log(`feeds set: ${Object.entries(FEEDS).map(([k, v]) => `${k}=${v}`).join(" ")}`);

  // ---- fund and approve
  const amounts = { NVDAB: 100n * E18, TSLAB: 10n * E18, MSTRB: 100n * E18 };
  for (const [sym, token] of Object.entries({ NVDAB, TSLAB, MSTRB })) {
    await deal(token, borrower.address, amounts[sym]);
  }
  await deal(USDT, lender.address, 5_000_000n * E18, 1); // BSC USDT: balances at slot 1

  const bw = walletFor(borrower);
  for (const token of [NVDAB, TSLAB, MSTRB]) {
    const h = await bw.writeContract({ address: token, abi: ERC20, functionName: "approve", args: [gavel, 2n ** 256n - 1n] });
    await waitOk(h, `borrower approve ${token}`);
  }
  const lw = walletFor(lender);
  {
    const h = await lw.writeContract({ address: USDT, abi: ERC20, functionName: "approve", args: [gavel, 2n ** 256n - 1n] });
    await waitOk(h, "lender approve USDT");
  }
  console.log(
    `borrower funded: ${fmt(amounts.NVDAB)} NVDAB, ${fmt(amounts.TSLAB)} TSLAB, ${fmt(amounts.MSTRB)} MSTRB`,
  );

  // ---- live Atlas payload
  const oracle = new PullOracleConsumerClient({
    http: { apiKey: process.env.ATLAS_API_KEY },
    validate: true,
    maxDelay: 180,
    maxFutureDrift: 60,
    maxPackageCount: 10,
  });
  const { extraData } = await oracle.fetchPrices([FEEDS.NVDAB, FEEDS.TSLAB, FEEDS.MSTRB]);
  console.log(`Atlas payload: ${(extraData.length - 2) / 2} bytes, 3 packages`);

  // ---- signed request + quote
  const now = Math.floor(Date.now() / 1000);
  const request = {
    borrower: borrower.address,
    tokens: [NVDAB, TSLAB, MSTRB],
    amounts: [amounts.NVDAB, amounts.TSLAB, amounts.MSTRB],
    principal: 15_000n * E18,
    tenor: 30n * 24n * 60n * 60n,
    quoteDeadline: BigInt(now + 3600),
    nonce: 1n,
  };

  const domain = { name: "Gavel", version: "1", chainId: CHAIN_ID, verifyingContract: gavel };
  const requestTypes = {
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

  const requestHash = await pub.readContract({ address: gavel, abi, functionName: "hashRequest", args: [request] });
  const borrowerSig = await borrower.signTypedData({ domain, types: requestTypes, primaryType: "Request", message: request });

  // hand the signed request to the RFQ bot (separate process) and take its signed quote
  const reqPath = "/tmp/opencode/gavel-request.json";
  const quotePath = "/tmp/opencode/gavel-quote.json";
  writeFileSync(
    reqPath,
    JSON.stringify({
      borrower: request.borrower,
      tokens: request.tokens,
      amounts: request.amounts.map(String),
      principal: String(request.principal),
      tenor: Number(request.tenor),
      quoteDeadline: Number(request.quoteDeadline),
      nonce: Number(request.nonce),
      symbols: ["NVDAB", "TSLAB", "MSTRB"],
      feeds: FEEDS,
      requestHash,
    }),
  );
  console.log(`request ${requestHash.slice(0, 10)}… handed to the RFQ bot`);
  const botOut = execFileSync(
    "node",
    [new URL("./rfq-bot.mjs", import.meta.url).pathname, "--request", reqPath, "--key", KEYS[2], "--gavel", gavel, "--chain-id", String(CHAIN_ID), "--out", quotePath],
    { encoding: "utf8", env: { ...process.env, RPC } },
  );
  process.stdout.write(botOut.split("\n").map((l) => (l ? "  bot: " + l : l)).join("\n"));

  const signed = JSON.parse(readFileSync(quotePath, "utf8"));
  const quote = {
    lender: signed.quote.lender,
    requestHash: signed.quote.requestHash,
    maxPrincipal: BigInt(signed.quote.maxPrincipal),
    aprBps: signed.quote.aprBps,
    takeBps: signed.quote.takeBps,
    expiry: BigInt(signed.quote.expiry),
  };
  const lenderSig = signed.signature;

  // ---- fill with the payload appended
  const data = concatHex([
    encodeFunctionData({ abi, functionName: "fill", args: [request, borrowerSig, quote, lenderSig] }),
    extraData,
  ]);

  await pub.request({ method: "evm_setNextBlockTimestamp", params: [now] });
  const fillHash = await bw.sendTransaction({ to: gavel, data });
  const rc = await waitOk(fillHash, "fill");
  console.log(`fill mined in block ${rc.blockNumber} · gas ${rc.gasUsed}`);

  // ---- results
  const loan = await pub.readContract({ address: gavel, abi, functionName: "loanOf", args: [1n] });
  const collateral = await pub.readContract({ address: gavel, abi, functionName: "collateralOf", args: [1n] });
  const borrowerUsdt = await pub.readContract({ address: USDT, abi: ERC20, functionName: "balanceOf", args: [borrower.address] });
  const escrowNvdab = await pub.readContract({ address: NVDAB, abi: ERC20, functionName: "balanceOf", args: [gavel] });
  const debt = await pub.readContract({ address: gavel, abi, functionName: "debtOf", args: [1n] });

  assert.equal(String(loan[0]).toLowerCase(), borrower.address.toLowerCase(), "borrower mismatch");
  assert.equal(String(loan[1]).toLowerCase(), lender.address.toLowerCase(), "lender mismatch");
  assert.equal(BigInt(loan[2]), request.principal, "principal mismatch");
  assert.equal(Number(loan[7]), 0, "loan should be funded");
  assert.equal(BigInt(collateral[0].amount), amounts.NVDAB, "NVDAB collateral mismatch");
  assert.equal(BigInt(escrowNvdab), amounts.NVDAB, "NVDAB escrow mismatch");
  assert.equal(BigInt(debt), request.principal, "debt should equal principal at fill");
  const borrowerIds = await pub.readContract({ address: gavel, abi, functionName: "loansOf", args: [borrower.address] });
  assert.equal(borrowerIds.length, 1, "loansOf should index the new loan");

  console.log("");
  console.log("loan", {
    borrower: loan[0],
    lender: loan[1],
    principal: fmt(loan[2]),
    aprBps: Number(loan[3]),
    status: Number(loan[7]),
    maturity: new Date(Number(loan[6]) * 1000).toISOString(),
  });
  console.log("collateral escrowed:", collateral.map((c) => `${c.token.slice(0, 8)}… ${fmt(c.amount)}`).join(", "));
  console.log("borrower USDT:", fmt(borrowerUsdt), "| Gavel NVDAB:", fmt(escrowNvdab), "| debt:", fmt(debt));
}

main().catch((e) => {
  console.error("e2e failed:", e.shortMessage || e.message || e);
  if (e.details) console.error("details:", e.details);
  if (e.cause) console.error("cause:", e.cause.shortMessage || e.cause.message || e.cause);
  process.exit(1);
});
