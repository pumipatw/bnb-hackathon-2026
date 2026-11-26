import React, { useEffect, useMemo, useState } from "react";
import {
  ANVIL, ERC20, QUOTE_TYPES, clientsForRole, domain, ensureCurrencyApproval, formatUnits, getRelay, loadTokenMeta,
  postJson, priceModel, pub, to18, uiFromRaw, usd, waitOk,
} from "./lib.js";

export default function Lender({ cfg }) {
  const [prices, setPrices] = useState({});
  const [metas, setMetas] = useState({});
  const [usdtDecimals, setUsdtDecimals] = useState(18);
  const [st, setSt] = useState(null);
  const [spread, setSpread] = useState(0);
  const [capacity, setCapacity] = useState(500000);
  const [take, setTake] = useState(9300);
  const [bal, setBal] = useState(null);
  const [allow, setAllow] = useState(null);
  const [log, setLog] = useState([]);
  const [busy, setBusy] = useState(false);

  const { account, wallet } = useMemo(() => clientsForRole("lender", ANVIL.lender), []);
  const gavel = cfg.gavel;

  const say = (m) => setLog((l) => [`${new Date().toLocaleTimeString()} ${m}`, ...l].slice(0, 80));

  async function refreshMarket() {
    const r = await fetch("/api/prices", { cache: "no-store" });
    const j = await r.json();
    setPrices(j.marks || {});
    return j.marks || {};
  }

  useEffect(() => {
    loadTokenMeta(cfg.tokens).then(setMetas);
    pub
      .readContract({ address: cfg.usdt, abi: ERC20, functionName: "decimals" })
      .then((d) => setUsdtDecimals(Number(d)))
      .catch(() => {});
    refreshMarket().catch(() => {});
    refreshBalance();
    let alive = true;
    const tick = async () => {
      if (!alive) return;
      try {
        setSt(await getRelay());
      } catch {}
      setTimeout(tick, 2000);
    };
    tick();
    return () => {
      alive = false;
    };
  }, []);

  async function refreshBalance() {
    try {
      const [b, a] = await Promise.all([
        pub.readContract({ address: cfg.usdt, abi: ERC20, functionName: "balanceOf", args: [account.address] }),
        pub.readContract({ address: cfg.usdt, abi: ERC20, functionName: "allowance", args: [account.address, gavel] }),
      ]);
      setBal(b);
      setAllow(a);
    } catch (e) {
      say("balance read failed: " + (e.shortMessage || e.message));
    }
  }

  async function approveUsdt() {
    try {
      say("approving USDT…");
      const hash = await wallet.writeContract({ address: cfg.usdt, abi: ERC20, functionName: "approve", args: [gavel, 2n ** 256n - 1n] });
      await waitOk(hash);
      say("USDT approved");
      refreshBalance();
    } catch (e) {
      say("approve failed: " + (e.shortMessage || e.message));
    }
  }

  const req = st?.request;
  const reqMeta = useMemo(() => {
    if (!req) return null;
    try {
      const syms = req.tokens.map((addr) => cfg.tokens.find((t) => t.addr.toLowerCase() === addr.toLowerCase())?.sym);
      if (syms.some((s) => !s)) return { error: "request contains an unknown token" };
      return { syms, amounts: req.amounts.map((a) => BigInt(a)) };
    } catch {
      return { error: "malformed request" };
    }
  }, [req, cfg.tokens]);

  const principal18 = req ? to18(req.principal, usdtDecimals) : 0n;
  const model = useMemo(() => {
    if (!reqMeta || reqMeta.error) return null;
    return priceModel(reqMeta.syms, reqMeta.amounts, prices, principal18, metas);
  }, [reqMeta, prices, principal18, metas]);

  const apr = model?.valid ? +(model.apr + Number(spread || 0)).toFixed(2) : 0;
  const mine = (st?.quotes || []).find((q) => q.quote.lender.toLowerCase() === account.address.toLowerCase());
  const capacityRaw = (() => {
    const n = Math.round(Number(capacity));
    return Number.isFinite(n) && n > 0 ? BigInt(n) * 10n ** BigInt(usdtDecimals) : 0n;
  })();

  async function publishQuote() {
    if (busy || !st || !req || !reqMeta || reqMeta.error) return;
    setBusy(true);
    try {
      if (!metas[reqMeta.syms[0]]) throw new Error("token metadata still loading");
      const marks = await refreshMarket();
      const fresh = priceModel(reqMeta.syms, reqMeta.amounts, marks, principal18, metas);
      if (!fresh.valid) {
        throw new Error(`missing or stale Atlas marks: ${fresh.missing.join(", ") || "non-positive basket"}`);
      }
      if (capacityRaw <= 0n) throw new Error("capacity must be positive");
      if (bal === null) throw new Error("USDT balance not loaded");
      if (bal < capacityRaw) {
        throw new Error(`USDT balance ${formatUnits(bal, usdtDecimals)} is below the quoted capacity`);
      }
      if (allow !== null && allow < capacityRaw) {
        await ensureCurrencyApproval(account.address, wallet, cfg.usdt, gavel, capacityRaw, say);
        await refreshBalance();
      }

      const quoteApr = +(fresh.apr + Number(spread || 0)).toFixed(2);
      const quote = {
        lender: account.address,
        requestHash: st.requestHash,
        maxPrincipal: capacityRaw,
        aprBps: Math.round(quoteApr * 100),
        takeBps: Number(take),
        expiry: BigInt(Math.floor(Date.now() / 1000) + 3600),
      };
      if (quote.aprBps <= 0 || quote.takeBps <= 0 || quote.takeBps > 10_000) {
        throw new Error("APR and take price must be positive");
      }
      const signature = await account.signTypedData({ domain: domain(gavel), types: QUOTE_TYPES, primaryType: "Quote", message: quote });
      await postJson("/api/rfq/quote", {
        requestHash: st.requestHash,
        quote: {
          lender: quote.lender,
          requestHash: quote.requestHash,
          maxPrincipal: quote.maxPrincipal.toString(),
          aprBps: quote.aprBps,
          takeBps: quote.takeBps,
          expiry: Number(quote.expiry),
        },
        signature,
        pricing: { apr: quoteApr, ltv: fresh.ltv, basket: Math.round(fresh.value) },
      });
      say(`quoted ${quoteApr.toFixed(2)}% for ${usd(Number(capacity))}`);
    } catch (e) {
      say("quote failed: " + (e.shortMessage || e.message));
    } finally {
      setBusy(false);
    }
  }

  const missing = model?.missing || [];
  return (
    <>
      <main>
        <section className="card">
          <h2>Open request</h2>
          {!req ? (
            <div className="empty">No open request.</div>
          ) : reqMeta?.error ? (
            <div className="notice error">{reqMeta.error}</div>
          ) : (
            <>
              <div className="row"><span>Borrower</span><b>{req.borrower.slice(0, 10)}…</b></div>
              <div className="row"><span>Principal</span><b>{usd(Number(req.principal) / 10 ** usdtDecimals)}</b></div>
              <div className="row"><span>Collateral</span><b>{usd(model.value)}</b></div>
              <div className="row"><span>LTV</span><b>{(model.ltv * 100).toFixed(1)}%</b></div>
              <div className="row"><span>Term</span><b>{Math.round(req.tenor / 86400)} days</b></div>
              <div className="row"><span>Quote deadline</span><b>{new Date(req.quoteDeadline * 1000).toLocaleTimeString()}</b></div>
              <div className="basket">
                {reqMeta.syms.map((s, i) => (
                  <span key={s}>
                    {s} {formatUnits(uiFromRaw(reqMeta.amounts[i], metas[s] || { decimals: 18, multiplier: 10n ** 18n }), metas[s]?.decimals || 18)}
                  </span>
                ))}
              </div>
            </>
          )}
          {missing.length > 0 && <div className="notice">Prices unavailable: {missing.join(", ")}</div>}
          <div className="row" style={{ marginTop: 10 }}><span>USDT balance</span><b>{bal === null ? "—" : usd(Number(bal) / 10 ** usdtDecimals)}</b></div>
          <div className="row"><span>Allowance</span><b>{allow === null ? "—" : allow > 2n ** 200n ? "Unlimited" : usd(Number(allow) / 10 ** usdtDecimals)}</b></div>
          <div className="actions"><button className="ghost" onClick={approveUsdt}>Approve USDT</button></div>
        </section>

        {req && !reqMeta?.error && (
          <section className="card">
            <h2>Your quote</h2>
            <div className="row total"><span>Estimated APR</span><b>{model.valid ? `${apr.toFixed(2)}%` : "—"}</b></div>
            <label className="field"><span>Spread (points)</span><input className="num" type="number" step="0.1" value={spread} onChange={(e) => setSpread(e.target.value)} /></label>
            <label className="field"><span>Capacity (USDT)</span><input className="num" type="number" min="1" value={capacity} onChange={(e) => setCapacity(e.target.value)} /></label>
            <label className="field"><span>Take price (bps)</span><input className="num" type="number" min="1" max="10000" value={take} onChange={(e) => setTake(e.target.value)} /></label>
            <div className="actions primary">
              <button onClick={publishQuote} disabled={busy || !model.valid || !metas[reqMeta.syms[0]]}>
                {busy ? "Publishing…" : `${mine ? "Update" : "Sign"} quote · ${apr.toFixed(2)}%`}
              </button>
            </div>

            <details className="details">
              <summary>Pricing breakdown</summary>
              <div>
                <div className="row"><span>Base</span><b>{model.valid ? model.components.base.toFixed(2) : "—"}</b></div>
                <div className="row"><span>Volatility</span><b>{model.valid ? model.components.vol.toFixed(2) : "—"}</b></div>
                <div className="row"><span>Correlation / liquidity / buffer</span><b>{(1.5 + 1.2 + 0.4).toFixed(2)}</b></div>
                <div className="row"><span>LTV credit</span><b>{model.valid ? (4.0 - model.components.base).toFixed(2) : "—"}</b></div>
              </div>
            </details>

            {mine && (
              <>
                <h3>Published quote</h3>
                <div className="row"><span>APR</span><b>{(mine.quote.aprBps / 100).toFixed(2)}%</b></div>
                <div className="row"><span>Capacity</span><b>{usd(Number(mine.quote.maxPrincipal) / 10 ** usdtDecimals)}</b></div>
                <div className="row"><span>Take price</span><b>{(mine.quote.takeBps / 100).toFixed(0)}%</b></div>
                <div className="row"><span>Expires</span><b>{new Date(mine.quote.expiry * 1000).toLocaleTimeString()}</b></div>
              </>
            )}

            <h3>Order book ({(st?.quotes || []).length})</h3>
            {(st?.quotes || []).length === 0 ? (
              <div className="empty">No quotes yet.</div>
            ) : (
              st.quotes.map((q, i) => (
                <div className={`quote${q.quote.lender.toLowerCase() === account.address.toLowerCase() ? " mine" : ""}`} key={i}>
                  <span>{q.quote.lender.slice(0, 10)}…</span>
                  <b>{(q.quote.aprBps / 100).toFixed(2)}%</b>
                  <span>{usd(Number(q.quote.maxPrincipal) / 10 ** usdtDecimals)}</span>
                </div>
              ))
            )}
          </section>
        )}
      </main>
      {log.length > 0 && (
        <details className="activity">
          <summary>Activity ({log.length})</summary>
          <pre className="log" aria-live="polite">{log.join("\n")}</pre>
        </details>
      )}
    </>
  );
}
