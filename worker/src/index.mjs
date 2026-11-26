import { CONFIG } from "./config.mjs";
import { fetchAtlasExtraData, fetchAtlasMarks } from "./atlas.mjs";
import { HttpError, verifyRelayRequest, verifyRelayQuote } from "./verify.mjs";

export { Relay } from "./relay.mjs";

const MAX_BODY = 65_536;
const rpcOrigin = new URL(CONFIG.rpc).origin;
const CSP =
  `default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; ` +
  `script-src 'self'; connect-src 'self' ${rpcOrigin}; ` +
  `frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy": CSP,
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function javascript(body) {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) headers.set(key, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function readJson(request) {
  const type = String(request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") throw new HttpError(415, "content-type must be application/json");
  const text = (await request.text()).trim();
  if (!text) return {};
  if (text.length > MAX_BODY) throw new HttpError(413, "body too large");
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid json");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "json object required");
  }
  return body;
}

function relayStub(env) {
  return env.RELAY.get(env.RELAY.idFromName("gavel-mainnet"));
}

let priceCache = { at: 0, marks: {}, error: null };

async function getMarks(env) {
  if (Date.now() - priceCache.at < 5_000 && Object.keys(priceCache.marks).length) {
    return priceCache.marks;
  }
  try {
    const marks = await fetchAtlasMarks(env, CONFIG.tokens);
    if (Object.keys(marks).length) priceCache = { at: Date.now(), marks, error: null };
    return marks;
  } catch (e) {
    priceCache.error = String((e && e.message) || e);
    return priceCache.marks;
  }
}

async function handleApi(request, env, url) {
  const { pathname, searchParams } = url;
  const method = request.method.toUpperCase();

  if (pathname === "/api/health" && method === "GET") {
    return json({ ok: true, chainId: CONFIG.chainId, gavel: CONFIG.gavel });
  }

  if (pathname === "/api/config" && method === "GET") {
    return json(CONFIG);
  }

  if (pathname === "/api/runtime.js" && method === "GET") {
    return javascript(
      `window.__GAVEL_CONFIG__ = ${JSON.stringify({ rpc: CONFIG.rpc, chainId: CONFIG.chainId })};`,
    );
  }

  if (pathname === "/api/prices" && method === "GET") {
    const now = Math.floor(Date.now() / 1000);
    const marks = await getMarks(env);
    const stale = CONFIG.tokens
      .map((t) => t.sym)
      .filter((sym) => {
        const mark = marks[sym];
        return (
          !mark ||
          !(Number(mark.price) > 0) ||
          !Number.isFinite(Number(mark.ts)) ||
          now - Number(mark.ts) > 180
        );
      });
    return json({
      marks,
      ts: now,
      feeds: Object.fromEntries(CONFIG.tokens.map((t) => [t.sym, t.feed])),
      stale,
      error: priceCache.error,
    });
  }

  if (pathname === "/api/oracle" && method === "GET") {
    const ids = (searchParams.get("feeds") || "").split(",").filter(Boolean);
    if (!ids.length) throw new HttpError(400, "feeds required");
    const allowed = new Set(CONFIG.tokens.map((t) => String(t.feed)));
    if (ids.some((id) => !allowed.has(String(id)))) throw new HttpError(400, "unknown feed");
    try {
      const extraData = await fetchAtlasExtraData(env, ids);
      return json({ extraData, ts: Math.floor(Date.now() / 1000) });
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 502);
    }
  }

  if (pathname === "/api/rfq/state" && method === "GET") {
    return relayStub(env).fetch("https://relay/state");
  }

  if (pathname === "/api/rfq/request" && method === "POST") {
    const body = await readJson(request);
    const verified = await verifyRelayRequest(body, CONFIG);
    return relayStub(env).fetch("https://relay/request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(verified),
    });
  }

  if (pathname === "/api/rfq/quote" && method === "POST") {
    const body = await readJson(request);
    const stub = relayStub(env);
    const state = await (await stub.fetch("https://relay/state")).json();
    if (!state.requestHash) throw new HttpError(409, "no open request");
    const verified = await verifyRelayQuote(body, state, CONFIG);
    return stub.fetch("https://relay/quote", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(verified),
    });
  }

  if (pathname === "/api/rfq/reset" && method === "POST") {
    if (!env.RESET_TOKEN || request.headers.get("x-reset-token") !== env.RESET_TOKEN) {
      throw new HttpError(403, "forbidden");
    }
    return relayStub(env).fetch("https://relay/reset", { method: "POST" });
  }

  if (pathname === "/api/faucet" && method === "POST") {
    return json({ error: "faucet disabled on this network" }, 503);
  }

  throw new HttpError(404, "unknown endpoint");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith("/api/")) return await handleApi(request, env, url);

      if (url.pathname === "/app" || url.pathname.startsWith("/app/")) {
        return Response.redirect(new URL("/", url).toString(), 302);
      }

      const asset = await env.ASSETS.fetch(request);
      return withSecurityHeaders(asset);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (!(e instanceof HttpError)) console.error("request failed", e);
      return json({ error: e && e.message ? e.message : "internal error" }, status);
    }
  },
};
