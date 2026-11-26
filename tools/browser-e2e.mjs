#!/usr/bin/env node
/**
 * Drives the two UIs end to end with a real browser:
 *   borrower adds collateral -> publishes -> lender signs a quote -> borrower fills
 *   -> time-travel to maturity -> repay.
 *
 *   node tools/browser-e2e.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "playwright-core";

const BASE = process.env.RELAY || "http://127.0.0.1:4173";
const RPC = process.env.RPC || "http://127.0.0.1:8545";
const CONFIG = JSON.parse(readFileSync(new URL("../mockup/config.json", import.meta.url)));
const SHOT = "/tmp/opencode";

async function rpc(method, params = []) {
  const r = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

const text = async (page, sel) => ((await page.textContent(sel)) || "").replace(/\s+/g, " ").trim();

async function waitConnected(page) {
  await page.waitForFunction(() => (document.querySelector("#acct")?.textContent || "").startsWith("0x"), null, {
    timeout: 20_000,
  });
}

// keep the chain at real time so the Atlas payload never looks stale; undo the maturity warp at the end
const SNAPSHOT = await rpc("evm_snapshot");

const browser = await chromium.launch({
  executablePath: "/usr/bin/google-chrome",
  args: ["--no-sandbox", "--disable-gpu"],
});
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });

try {
  // ---------------------------------------------------------------- borrower
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.error("page error:", e.message));
  await page.goto(`${BASE}/app/#borrow`);
  await page.waitForSelector("text=Request", { timeout: 25_000 });
  console.log("1. borrower tab up");

  await page.selectOption("select", "TSLAB");
  await page.waitForTimeout(600);
  await page.fill(".qty", "200");
  await page.waitForTimeout(300);
  await page.fill(".cashin", "40000");
  await page.waitForTimeout(300);
  const requestText = await text(page, ".card:has-text('Request')");
  assert.match(requestText, /collateral\s*\$[\d,]+/, "collateral value should render");
  assert.match(requestText, /LTV\s*[\d.]+%/, "LTV should render");
  console.log("2. basket", (await text(page, ".asset")).slice(0, 80), "→", requestText.match(/collateral\s*\$[\d,]+.*?LTV\s*[\d.]+%/)?.[0]);

  await page.click("button:has-text('Get Quote')");
  await page.waitForFunction(
    () => [...document.querySelectorAll("button")].some((b) => b.textContent.includes("Accept best")),
    null,
    { timeout: 45_000 },
  );
  console.log("3. quotes in, first:", (await text(page, ".quote")).slice(0, 70));

  // ------------------------------------------------------------------ lender
  await page.click("button:has-text('Underwrite')");
  await page.waitForSelector("text=Open request", { timeout: 20_000 });
  await page.waitForTimeout(800);
  console.log("4. lender sees:", (await text(page, ".card")).slice(0, 120));

  await page.fill('label:has-text("spread") input', "-0.8");
  await page.waitForTimeout(200);
  await page.click("button:has-text('Sign & publish')");
  await page.waitForSelector(".sig", { timeout: 20_000 });
  console.log("5. lender signed:", (await text(page, ".sig")).slice(0, 26) + "…");
  await page.screenshot({ path: `${SHOT}/e2e-lender.png` });

  // ------------------------------------------------------------ fill cheapest
  await page.click("button:has-text('Borrow')");
  await page.waitForSelector("button:has-text('Accept best')", { timeout: 30_000 });
  await page.waitForTimeout(2500);
  console.log("6. accepting:", (await text(page, "button:has-text('Accept best')")).trim());
  await page.click("button:has-text('Accept best')");
  try {
    await page.waitForFunction(() => document.querySelector(".log")?.textContent.includes("filled in block"), null, { timeout: 40_000 });
  } catch {
    console.log("FILL DID NOT LAND:", await page.textContent(".log"));
    throw new Error("fill failed");
  }
  await page.waitForTimeout(1200);
  const loansText = await text(page, ".card:has-text('Your loans')");
  assert.match(loansText, /Funded/, "filled loan should be funded");
  assert.match(loansText, /\$40,000/, "loan principal should match the signed request");
  console.log("7. loans:", loansText.slice(0, 140));

  // ------------------------------------------------------------ warp to maturity
  await rpc("evm_increaseTime", [31 * 24 * 3600]);
  await rpc("evm_mine");
  await page.reload();
  await page.waitForSelector(".loanrow", { timeout: 25_000 });
  console.log("8. at maturity:", (await text(page, ".card:has-text('Your loans')")).slice(0, 140));

  await page.click(".loanrow button:has-text('Repay')");
  try {
    await page.waitForFunction(() => /repay #\d+ ok/.test(document.querySelector(".log")?.textContent || ""), null, { timeout: 40_000 });
  } catch {
    console.log("REPAY DID NOT LAND:", await page.textContent(".log"));
    throw new Error("repay failed");
  }
  await page.waitForTimeout(1800);
  const repaidText = await text(page, ".card:has-text('Your loans')");
  assert.match(repaidText, /Repaid/, "loan should be repaid");
  assert.match(repaidText, /settled/, "repaid loan should show settled");
  console.log("9. after repay:", repaidText.slice(0, 120));
  await page.screenshot({ path: `${SHOT}/e2e-borrower.png`, fullPage: true });

  console.log("e2e ok");
} finally {
  await browser.close();
  try {
    await rpc("evm_revert", [SNAPSHOT]);
    // the revert undoes the loan and the approvals, so clear the relay request too
    await fetch(`${BASE}/api/rfq/reset`, { method: "POST" });
  } catch (e) {
    console.error("revert failed:", e.message);
  }
}
