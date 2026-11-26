const EMPTY = Object.freeze({
  requestHash: null,
  request: null,
  borrowerSig: null,
  ts: 0,
  quotes: [],
});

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

export class Relay {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async getRfq() {
    const stored = await this.state.storage.get("rfq");
    return stored || { ...EMPTY, quotes: [] };
  }

  async putRfq(rfq) {
    await this.state.storage.put("rfq", rfq);
    return rfq;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const action = url.pathname;

    if (action.endsWith("/state")) {
      return json(await this.getRfq());
    }

    if (action.endsWith("/request")) {
      const body = await request.json();
      const rfq = {
        requestHash: body.requestHash,
        request: body.request,
        borrowerSig: body.borrowerSig,
        ts: Date.now(),
        quotes: [],
      };
      return json(await this.putRfq(rfq));
    }

    if (action.endsWith("/quote")) {
      const body = await request.json();
      const rfq = await this.getRfq();
      if (!rfq.requestHash || String(body.quote?.requestHash).toLowerCase() !== String(rfq.requestHash).toLowerCase()) {
        return json({ error: "stale request" }, 409);
      }
      const lender = String(body.quote.lender).toLowerCase();
      rfq.quotes = (rfq.quotes || []).filter((q) => String(q.quote?.lender).toLowerCase() !== lender);
      rfq.quotes.push({
        quote: body.quote,
        signature: body.signature,
        pricing: body.pricing || null,
        ts: Date.now(),
      });
      return json(await this.putRfq(rfq));
    }

    if (action.endsWith("/reset")) {
      return json(await this.putRfq({ ...EMPTY, quotes: [] }));
    }

    return json({ error: "not found" }, 404);
  }
}
