import { describe, expect, it } from "vitest";
import { assetValue18, markFresh, parseUnits, priceModel, rawFromUI, to18, uiFromRaw } from "./lib.js";

const meta = { decimals: 18, multiplier: 10n ** 18n };
const scaled = { decimals: 18, multiplier: 1_000_778_223_752_807_865n };

describe("token math", () => {
  it("matches the contract value formula, including uiMultiplier", () => {
    const raw = 100n * 10n ** 18n;
    const price = 150n * 10n ** 18n;
    expect(assetValue18(raw, meta, price)).toBe(15_000n * 10n ** 18n);
    // 100 * 1.000778... * 150 = 15011.673...
    const scaledValue = assetValue18(raw, scaled, price);
    expect(scaledValue).toBe(15_011n * 10n ** 18n + 673_356_292_117_975_000n);
  });

  it("round-trips UI and raw units through fromUIAmount semantics", () => {
    const ui = parseUnits("12.5", 18);
    const raw = rawFromUI(ui, scaled);
    expect(uiFromRaw(raw, scaled)).toBeLessThanOrEqual(ui);
  });

  it("converts currency decimals to 18-decimal USD", () => {
    expect(to18(1_000_000n, 6)).toBe(1_000_000n * 10n ** 12n);
    expect(to18(1n, 18)).toBe(1n);
  });
});

describe("freshness and quote model", () => {
  const now = Math.floor(Date.now() / 1000);
  const prices = {
    NVDAB: { price: 150, ts: now },
    TSLAB: { price: 400, ts: now },
  };

  it("rejects stale marks", () => {
    expect(markFresh({ price: 1, ts: now - 181 })).toBe(false);
    expect(markFresh({ price: 0, ts: now })).toBe(false);
    expect(markFresh({ price: 1, ts: now })).toBe(true);
  });

  it("refuses to price a basket with a missing mark", () => {
    const model = priceModel(["NVDAB", "MSTRB"], [10n ** 18n, 10n ** 18n], prices, 100n * 10n ** 18n, {});
    expect(model.valid).toBe(false);
    expect(model.missing).toContain("MSTRB");
  });

  it("prices a complete basket and reports LTV", () => {
    const model = priceModel(
      ["NVDAB", "TSLAB"],
      [100n * 10n ** 18n, 10n * 10n ** 18n],
      prices,
      10_000n * 10n ** 18n,
      {},
    );
    expect(model.valid).toBe(true);
    expect(model.value).toBe(19_000);
    expect(model.ltv).toBeCloseTo(0.5263, 4);
    expect(model.apr).toBeGreaterThan(0);
  });
});
