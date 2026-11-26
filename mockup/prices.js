"use strict";

/**
 * Live Atlas marks for the mockup.
 *
 * Feed ids are registered explicitly. Only feeds we actually have ids for go live; the rest keep
 * the simulated mark so the demo still works without credentials or network.
 */
const FEEDS = {
  NVDAB: "1005", // BNBChain (S) NVDAB/USD
  TSLAB: "1206", // TSLAB / USDT
  MSTRB: "1115", // Venus MSTRB/USD
};

const TTL_MS = 5_000;
const STALE_S = 180;

function decode(extraData) {
  const buf = Buffer.from(extraData.slice(2), "hex");
  let q = buf.length;
  const marker = buf.subarray(q - 2, q).toString("hex");
  q -= 2;
  const sig = buf.subarray(q - 65, q);
  q -= 65;
  const count = buf[q - 1];
  q -= 1;

  const packages = [];
  for (let i = 0; i < count; i++) {
    const pkg = buf.subarray(q - (i + 1) * 20, q - i * 20);
    const feedId = Number(pkg.readUIntBE(0, 4));
    const raw = BigInt("0x" + pkg.subarray(4, 14).toString("hex"));
    const timestamp = Number(pkg.readUIntBE(14, 6));
    let price = Number(raw) / 1e18;
    packages.push({ feedId, price, timestamp });
  }
  return { marker, count, signature: sig, packages: packages.reverse() };
}

function createFeed(apiKey, log = () => {}, feedMap = FEEDS) {
  if (!apiKey) return null;

  let PullOracleConsumerClient;
  try {
    ({ PullOracleConsumerClient } = require("@atlas-oracle/pull-oracle-consumer-sdk"));
  } catch (e) {
    log("atlas sdk not installed, using static marks");
    return null;
  }

  const client = new PullOracleConsumerClient({
    http: { apiKey },
    validate: true,
    maxDelay: STALE_S,
    maxFutureDrift: 60,
    maxPackageCount: 10,
  });

  let cache = { at: 0, value: {} };
  let warned = false;
  let lastError = null;

  async function fetchAll() {
    const syms = Object.keys(feedMap).filter((s) => feedMap[s]);
    if (!syms.length) return {};

    const ids = syms.map((s) => feedMap[s]);
    const { extraData } = await client.fetchPrices(ids);
    const { packages } = decode(extraData);
    const byId = new Map(packages.map((p) => [String(p.feedId), p]));

    const out = {};
    for (const sym of syms) {
      const p = byId.get(String(feedMap[sym]));
      if (p) out[sym] = { price: p.price, ts: p.timestamp, feedId: String(feedMap[sym]) };
    }
    return out;
  }

  async function marksStatus(force = false) {
    const now = Date.now();
    if (!force && now - cache.at < TTL_MS) {
      return { value: cache.value, at: cache.at, fresh: true, error: null };
    }
    try {
      const value = await fetchAll();
      if (Object.keys(value).length) {
        cache = { at: now, value };
        lastError = null;
        warned = false;
        return { value: cache.value, at: cache.at, fresh: true, error: null };
      }
      lastError = "no marks returned";
    } catch (e) {
      lastError = String((e && e.message) || e);
      if (!warned) {
        log("atlas fetch failed: " + lastError);
        warned = true;
      }
    }
    return { value: cache.value, at: cache.at, fresh: false, error: lastError };
  }

  return {
    feedIds: feedMap,
    /** Raw signed Atlas payload for a set of feed ids, ready to append to calldata. */
    async payload(ids) {
      const { extraData } = await client.fetchPrices(ids.map(String));
      return extraData;
    },
    /** Compatibility wrapper. Prefer {marksStatus} when freshness matters. */
    async marks(force = false) {
      return (await marksStatus(force)).value;
    },
    async marksStatus(force = false) {
      return marksStatus(force);
    },
  };
}

module.exports = { createFeed, decode, FEEDS };
