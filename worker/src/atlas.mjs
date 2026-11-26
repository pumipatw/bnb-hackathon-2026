const ATLAS_URL = "https://api.atlasoracle.io/report/v1/price/latest";

function strip0x(value) {
  return String(value || "").replace(/^0x/i, "");
}

function hexToBytes(hex) {
  const clean = strip0x(hex);
  if (clean.length % 2) throw new Error("invalid hex");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function readUInt(bytes, start, length) {
  let value = 0n;
  for (let i = 0; i < length; i++) value = (value << 8n) | BigInt(bytes[start + i]);
  return value;
}

export function decodeAtlasPackages(extraData) {
  const bytes = hexToBytes(extraData);
  let offset = bytes.length;

  const marker = (bytes[offset - 2] << 8) | bytes[offset - 1];
  offset -= 2;
  if (marker !== 0x7096) throw new Error("invalid Atlas marker");

  offset -= 65; // signature
  const count = bytes[offset - 1];
  offset -= 1;

  if (offset < count * 20) throw new Error("truncated Atlas payload");

  const packages = [];
  const start = offset - count * 20;
  for (let i = 0; i < count; i++) {
    const p = start + i * 20;
    const feedId = readUInt(bytes, p, 4).toString();
    const rawPrice = readUInt(bytes, p + 4, 10);
    const timestamp = Number(readUInt(bytes, p + 14, 6));
    packages.push({ feedId, price: Number(rawPrice) / 1e18, timestamp });
  }
  return packages;
}

async function fetchAtlas(env, feedIds) {
  if (!env.ATLAS_API_KEY) throw new Error("ATLAS_API_KEY is not configured");

  const res = await fetch(ATLAS_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": env.ATLAS_API_KEY,
    },
    body: JSON.stringify({ signed: true, feedIds: feedIds.map(String) }),
  });

  if (!res.ok) throw new Error(`Atlas HTTP ${res.status}`);
  const body = await res.json();
  if (body.status && body.status.error_code && body.status.error_code !== "0") {
    throw new Error(`Atlas ${body.status.error_code}: ${body.status.error_message || "error"}`);
  }
  const data = body.data;
  if (!data || !data.payload || !data.signature || !data.magicMarker) {
    throw new Error("Atlas returned an incomplete payload");
  }

  const extraData = `0x${strip0x(data.payload)}${strip0x(data.signature)}${strip0x(data.magicMarker)}`;
  return { extraData, packages: decodeAtlasPackages(extraData) };
}

export async function fetchAtlasExtraData(env, feedIds) {
  const { extraData } = await fetchAtlas(env, feedIds);
  return extraData;
}

export async function fetchAtlasMarks(env, tokens) {
  const { packages } = await fetchAtlas(env, tokens.map((t) => t.feed));
  const byId = new Map(packages.map((p) => [String(p.feedId), p]));
  const marks = {};
  for (const token of tokens) {
    const pkg = byId.get(String(token.feed));
    if (pkg) {
      marks[token.sym] = { price: pkg.price, ts: pkg.timestamp, feedId: String(token.feed) };
    }
  }
  return marks;
}
