import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ANVIL, MAX_LTV, REQUEST_TYPES, assetValue18, clientsForRole, domain, ensureApprovals, ensureCurrencyApproval,
  formatUnits, getPayload, getRelay, gavelAbi, hydrate, loadTokenMeta, markFresh, parseUnits, postJson,
  priceWei, pub, rawFromUI, statusClass, statusNames, uiFromRaw, usd, waitOk, ERC20,
  encodeFunctionData, concatHex,
} from "./lib.js";

const ICONS = { ANTB: ["#d97757", "A"], NVDAB: ["#76b900", "NV"], TSLAB: ["#e31937", "T"], MSTRB: ["#f7931a", "M"] };

const ICON_SRC = {
  NVDAB: "./tokens/nvdab.svg",
  TSLAB: "./tokens/tslab.svg",
  MSTRB: "./tokens/mstrb.svg",
  USDT: "./tokens/usdt.svg",
};

function Icon({ sym, size = 30 }) {
  const [c, g] = ICONS[sym] || ["#3a3a44", (sym || "?")[0]];
  return (
    <span className="ic" style={{ "--c": c, width: size, height: size, fontSize: Math.round(size * 0.36) }}>
      {ICON_SRC[sym] ? <img className="icimg" src={ICON_SRC[sym]} alt="" /> : g}
    </span>
  );
}

export default function Borrower({ cfg }) {
  const [prices, setPrices] = useState({});
  const [metas, setMetas] = useState({});
  const [usdtDecimals, setUsdtDecimals] = useState(18);
  const [picked, setPicked] = useState([]); // { sym, qty } in UI token units
  const [balances, setBalances] = useState({}); // sym -> raw BigInt
  const [amount, setAmount] = useState(0); // principal in settlement-currency whole units
  const [tenorDays, setTenorDays] = useState(30);
  const [quotes, setQuotes] = useState([]);
  const [published, setPublished] = useState(null);
  const [filledHash, setFilledHash] = useState(null);
  const [loans, setLoans] = useState([]);
  const [log, setLog] = useState([]);
  const [busy, setBusy] = useState(false);
  const [busyAction, setBusyAction] = useState(null);
  const [quoteChecks, setQuoteChecks] = useState({});
  const pubRef = useRef(null);
  const publishedRef = useRef(null);
  const aliveRef = useRef(true);

  const { account, wallet } = useMemo(() => clientsForRole("borrower", ANVIL.borrower), []);
  const gavel = cfg.gavel;
  const tokens = cfg.tokens;

  const say = (m) => setLog((l) => [`${new Date().toLocaleTimeString()} ${m}`, ...l].slice(0, 80));

  async function refreshMarket() {
    const r = await fetch("/api/prices", { cache: "no-store" });
    const j = await r.json();
    setPrices(j.marks || {});
    return j.marks || {};
  }

  useEffect(() => {
    aliveRef.current = true;
    const metaPromise = loadTokenMeta(tokens).then(setMetas);
    const decimalsPromise = pub
      .readContract({ address: cfg.usdt, abi: ERC20, functionName: "decimals" })
      .then((d) => setUsdtDecimals(Number(d)))
      .catch(() => {});
    Promise.all([metaPromise, decimalsPromise]).then(() => {
      loadBalances();
      loadLoans();
    });
    refreshMarket().catch(() => {});
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // Poll the relay, but only adopt a request that belongs to this account. A cleared or
  // foreign request must not stay on screen as if it were ours.
  useEffect(() => {
    let alive = true;
    let timer = null;
    const tick = async () => {
      if (!alive) return;
      try {
        const st = await getRelay();
        const mine = Boolean(
          st.requestHash && st.request && String(st.request.borrower).toLowerCase() === account.address.toLowerCase(),
        );
        if (!mine) {
          publishedRef.current = null;
          setPublished(null);
          setQuotes([]);
          setFilledHash(null);
        } else {
          if (!publishedRef.current || publishedRef.current.requestHash !== st.requestHash) {
            const hydrated = hydrate(st);
            publishedRef.current = hydrated;
            setPublished(hydrated);
            setFilledHash(null);
          }
          setQuotes(st.quotes || []);
          if (pubRef.current !== st.requestHash) {
            pubRef.current = st.requestHash;
            try {
              const done = await pub.readContract({ address: gavel, abi: gavelAbi, functionName: "filled", args: [st.requestHash] });
              if (done) setFilledHash(st.requestHash);
            } catch {}
          }
        }
      } catch {}
      timer = setTimeout(tick, 2000);
    };
    tick();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [gavel, account.address]);

  // Everything money-related stays in raw token units / 18-decimal USD until display.
  const E18 = 10n ** 18n;
  const metaFor = (sym) => metas[sym] || { decimals: 18, multiplier: E18 };
  const qtyUIWei = (p) => parseUnits(String(p.qty || "0").replace(/\.$/, "") || "0", metaFor(p.sym).decimals);
  const qtyRawWei = (p) => rawFromUI(qtyUIWei(p), metaFor(p.sym));
  const priceWeiFor = (sym) => priceWei(prices[sym]?.price);
  const valueWei = picked.reduce(
    (a, p) => a + assetValue18(qtyRawWei(p), metaFor(p.sym), priceWeiFor(p.sym)),
    0n,
  );
  const value = Number(valueWei / E18);
  // 65% LTV, rounded down to the $100 grid the slider uses.
  const grid = 100n * E18;
  const maxWei = ((valueWei * 65n) / 100n / grid) * grid;
  const maxPrincipal = Math.min(Number(maxWei / E18), Number.MAX_SAFE_INTEGER);

  const principalWei = parseUnits(String(amount || 0), usdtDecimals);
  const ltv = valueWei > 0n ? Number((principalWei * 10_000n) / valueWei) / 10_000 : 0;

  useEffect(() => {
    if (maxPrincipal === 0) setAmount(0);
    else setAmount((a) => (a > maxPrincipal ? maxPrincipal : a));
  }, [maxPrincipal]);

  const tenor = BigInt(Math.max(1, Math.min(365, Math.round(Number(tenorDays) || 30))) * 86_400);
  const missingMarks = picked.filter((p) => !markFresh(prices[p.sym])).map((p) => p.sym);
  const marketOk = picked.length > 0 && missingMarks.length === 0;

  async function loadBalances() {
    const out = {};
    for (const t of tokens) {
      try {
        out[t.sym] = await pub.readContract({ address: t.addr, abi: ERC20, functionName: "balanceOf", args: [account.address] });
      } catch {
        out[t.sym] = 0n;
      }
    }
    setBalances(out);
    return out;
  }

  async function loadLoans() {
    try {
      // The contract indexes borrower loans, so this does not depend on a global scan window.
      const ids = await pub.readContract({ address: gavel, abi: gavelAbi, functionName: "loansOf", args: [account.address] });
      const now = Number((await pub.getBlock()).timestamp);
      const rows = await Promise.all(
        ids.map(async (idBn) => {
          const id = Number(idBn);
          const [l, debt, payoff, assets] = await Promise.all([
            pub.readContract({ address: gavel, abi: gavelAbi, functionName: "loanOf", args: [BigInt(id)] }),
            pub.readContract({ address: gavel, abi: gavelAbi, functionName: "debtOf", args: [BigInt(id)] }),
            pub.readContract({ address: gavel, abi: gavelAbi, functionName: "payoffPreview", args: [BigInt(id)] }),
            pub.readContract({ address: gavel, abi: gavelAbi, functionName: "collateralOf", args: [BigInt(id)] }),
          ]);
          const coll = assets.map((a) => ({
            sym: tokens.find((t) => t.addr.toLowerCase() === a.token.toLowerCase())?.sym || a.token.slice(0, 6),
            token: a.token,
            amount: a.amount,
          }));
          return {
            id, borrower: l[0], lender: l[1], principal: l[2], apr: l[3], take: l[4],
            maturity: Number(l[6]), status: Number(l[7]), claimed: l[8], debt,
            payoff: payoff[1], payoffAtMaturity: payoff[2], coll, now,
          };
        }),
      );
      setLoans(rows.sort((a, b) => b.id - a.id));
    } catch (e) {
      say("read failed: " + (e.shortMessage || e.message));
    }
  }

  const trimAmount = (s) => (String(s).includes(".") ? String(s).replace(/0+$/, "").replace(/\.$/, "") : String(s));

  function addToken(sym) {
    const bal = balances[sym];
    const meta = metaFor(sym);
    setPicked((p) => [
      ...p,
      { sym, qty: bal !== undefined ? trimAmount(formatUnits(uiFromRaw(bal, meta), meta.decimals)) : "" },
    ]);
  }

  // Collateral inputs are UI token amounts; allow the token's full decimal precision.
  function setQty(sym, qty) {
    const meta = metaFor(sym);
    let clean = String(qty).replace(/[^\d.]/g, "").replace(/(\..*)\./g, "$1");
    if (clean.startsWith(".")) clean = "0" + clean;
    clean = clean.replace(/^0+(?=\d)/, "");
    if (!clean) clean = "";
    const [whole, fraction] = clean.split(".");
    const limited = fraction === undefined ? whole : `${whole}.${fraction.slice(0, meta.decimals)}`;
    setPicked((p) => p.map((x) => (x.sym === sym ? { ...x, qty: limited } : x)));
  }
  function removeToken(sym) {
    setPicked((p) => p.filter((x) => x.sym !== sym));
  }

  async function getQuote() {
    if (busy) return;
    setBusy(true);
    try {
      if (!picked.length) throw new Error("add collateral first");
      if (principalWei <= 0n) throw new Error("choose a principal");
      if (!metas[picked[0].sym]) throw new Error("token metadata still loading");

      // Refresh immediately before signing and reject incomplete/stale marks.
      const marks = await refreshMarket();
      const missing = picked.filter((p) => !markFresh(marks[p.sym])).map((p) => p.sym);
      if (missing.length) throw new Error(`missing or stale Atlas marks: ${missing.join(", ")}`);

      const chosen = picked.filter((p) => qtyRawWei(p) > 0n);
      if (!chosen.length) throw new Error("add a positive collateral amount");

      // Recompute the cap from the marks we are about to sign against. Do not silently clamp the
      // principal; ask the borrower to review the new terms instead.
      const freshValueWei = chosen.reduce(
        (a, p) => a + assetValue18(qtyRawWei(p), metaFor(p.sym), priceWei(marks[p.sym].price)),
        0n,
      );
      const freshMaxWei = ((freshValueWei * 65n) / 100n / grid) * grid;
      if (principalWei > freshMaxWei) {
        throw new Error(`price moved: reduce the principal to ${usd(Number(freshMaxWei / E18))} or less`);
      }

      for (const p of chosen) {
        const bal = balances[p.sym] ?? 0n;
        const raw = qtyRawWei(p);
        if (raw > bal) {
          throw new Error(
            `not enough ${p.sym}: wallet has ${formatUnits(uiFromRaw(bal, metaFor(p.sym)), metaFor(p.sym).decimals)}, request needs ${p.qty}`,
          );
        }
      }

      const items = chosen.map((p) => {
        const t = tokens.find((x) => x.sym === p.sym);
        return { sym: p.sym, token: t.addr, amount: qtyRawWei(p) };
      });
      await ensureApprovals(account.address, wallet, gavel, items, say);

      const tokensArr = [], amts = [], syms = [], feeds = {};
      for (const it of items) {
        const t = tokens.find((x) => x.addr === it.token);
        if (!t || !t.feed) throw new Error(`missing feed configuration for ${it.sym}`);
        tokensArr.push(it.token);
        amts.push(it.amount);
        syms.push(t.sym);
        feeds[t.sym] = t.feed;
      }
      const request = {
        borrower: account.address,
        tokens: tokensArr,
        amounts: amts,
        principal: principalWei,
        tenor,
        quoteDeadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
        nonce: BigInt(Date.now()),
      };
      const requestHash = await pub.readContract({ address: gavel, abi: gavelAbi, functionName: "hashRequest", args: [request] });
      const signature = await account.signTypedData({ domain: domain(gavel), types: REQUEST_TYPES, primaryType: "Request", message: request });
      await postJson("/api/rfq/request", {
        requestHash,
        borrowerSig: signature,
        request: {
          borrower: request.borrower,
          tokens: tokensArr,
          amounts: amts.map(String),
          principal: request.principal.toString(),
          tenor: Number(request.tenor),
          quoteDeadline: Number(request.quoteDeadline),
          nonce: Number(request.nonce),
          symbols: syms,
          feeds,
        },
      });
      const publishedRequest = { requestHash, request, signature, syms, feeds };
      publishedRef.current = publishedRequest;
      setPublished(publishedRequest);
      setFilledHash(null);
      say(`request ${requestHash.slice(0, 10)}… sent, waiting for quotes`);
    } catch (e) {
      say("request failed: " + (e.shortMessage || e.message));
    } finally {
      setBusy(false);
    }
  }

  async function checkQuote(q) {
    if (!published) return { ok: false, reason: "no request" };
    if (String(q.quote.requestHash).toLowerCase() !== published.requestHash.toLowerCase()) {
      return { ok: false, reason: "different request" };
    }
    if (BigInt(q.quote.maxPrincipal) < published.request.principal) return { ok: false, reason: "under size" };
    if (Number(q.quote.expiry) <= Math.floor(Date.now() / 1000)) return { ok: false, reason: "expired" };

    const principal = published.request.principal;
    const [bal, allow] = await Promise.all([
      pub.readContract({ address: cfg.usdt, abi: ERC20, functionName: "balanceOf", args: [q.quote.lender] }),
      pub.readContract({ address: cfg.usdt, abi: ERC20, functionName: "allowance", args: [q.quote.lender, gavel] }),
    ]);
    if (bal < principal) return { ok: false, reason: "lender balance too low" };
    if (allow < principal) return { ok: false, reason: "lender allowance too low" };
    return { ok: true, reason: "" };
  }

  useEffect(() => {
    let alive = true;
    (async () => {
      const out = {};
      for (const q of quotes) {
        const key = String(q.quote.lender).toLowerCase();
        try {
          out[key] = await checkQuote(q);
        } catch (e) {
          out[key] = { ok: false, reason: e.shortMessage || e.message || "check failed" };
        }
      }
      if (alive) setQuoteChecks(out);
    })();
    return () => {
      alive = false;
    };
  }, [quotes, published, cfg.usdt, gavel]);

  const fundable = quotes
    .map((q, i) => ({
      q,
      i,
      ok: quoteChecks[String(q.quote.lender).toLowerCase()]?.ok === true,
      reason: quoteChecks[String(q.quote.lender).toLowerCase()]?.reason || "checking…",
    }))
    .filter((x) => x.ok)
    .sort((a, b) => a.q.quote.aprBps - b.q.quote.aprBps);
  const best = fundable[0];

  async function accept() {
    if (!best || !published || busy) return;
    setBusy(true);
    try {
      const fresh = await checkQuote(best.q);
      if (!fresh.ok) throw new Error(`quote no longer fundable: ${fresh.reason}`);

      const marks = await refreshMarket();
      const missing = published.syms.filter((s) => !markFresh(marks[s]));
      if (missing.length) throw new Error(`missing or stale Atlas marks: ${missing.join(", ")}`);

      const items = published.request.tokens.map((addr, i) => ({
        sym: tokens.find((t) => t.addr === addr)?.sym || addr.slice(0, 8),
        token: addr,
        amount: published.request.amounts[i],
      }));
      // The collateral must still be in the wallet: an earlier fill may have escrowed it.
      for (const it of items) {
        const bal = await pub.readContract({ address: it.token, abi: ERC20, functionName: "balanceOf", args: [account.address] });
        if (bal < it.amount) {
          throw new Error(
            `not enough ${it.sym}: wallet has ${formatUnits(bal, metaFor(it.sym).decimals)}, request needs ${formatUnits(it.amount, metaFor(it.sym).decimals)} — it may already be pledged`,
          );
        }
      }
      await ensureApprovals(account.address, wallet, gavel, items, say);

      const extraData = await getPayload(Object.values(published.feeds));
      const q = best.q;
      const quote = {
        lender: q.quote.lender,
        requestHash: q.quote.requestHash,
        maxPrincipal: BigInt(q.quote.maxPrincipal),
        aprBps: q.quote.aprBps,
        takeBps: q.quote.takeBps,
        expiry: BigInt(q.quote.expiry),
      };
      const data = concatHex([
        encodeFunctionData({ abi: gavelAbi, functionName: "fill", args: [published.request, published.signature, quote, q.signature] }),
        extraData,
      ]);
      say("sending fill…");
      const hash = await wallet.sendTransaction({ to: gavel, data });
      const rc = await waitOk(hash);
      say(`filled in block ${rc.blockNumber}`);
      // The relay watches Filled events and clears itself; this is just local UI state.
      publishedRef.current = null;
      setPublished(null);
      setQuotes([]);
      setFilledHash(null);
      await Promise.all([loadBalances(), loadLoans()]);
    } catch (e) {
      const msg = e.shortMessage || e.message || String(e);
      say("fill failed: " + (msg.includes("0xe450d38c") ? "not enough collateral in the wallet (already pledged?)" : msg));
    } finally {
      setBusy(false);
    }
  }

  async function loanAction(fn, id) {
    if (busyAction !== null) return;
    setBusyAction(id);
    try {
      if (fn === "repay" || fn === "closeEarly") {
        // Use the contract's payoff view so the approval and the submitted tx match exactly.
        const [, payoffNow, payoffAtMaturity] = await pub.readContract({
          address: gavel,
          abi: gavelAbi,
          functionName: "payoffPreview",
          args: [BigInt(id)],
        });
        const due = fn === "repay" ? payoffAtMaturity : payoffNow;
        const bal = await pub.readContract({ address: cfg.usdt, abi: ERC20, functionName: "balanceOf", args: [account.address] });
        if (bal < due) {
          throw new Error(`insufficient USDT: need ${formatUnits(due, usdtDecimals)}, wallet has ${formatUnits(bal, usdtDecimals)}`);
        }
        await ensureCurrencyApproval(account.address, wallet, cfg.usdt, gavel, due, say);
        say(`${fn} #${id} · payoff ${formatUnits(due, usdtDecimals)} USDT`);
        const hash = await wallet.writeContract({ address: gavel, abi: gavelAbi, functionName: fn, args: [BigInt(id)] });
        const rc = await waitOk(hash);
        say(`${fn} #${id} ok in block ${rc.blockNumber}`);
      } else if (fn === "claimCollateral") {
        // Try the batch first. If one issuer has paused/blocklisted a token, claim the rest
        // independently instead of letting the whole basket revert.
        try {
          const hash = await wallet.writeContract({ address: gavel, abi: gavelAbi, functionName: "claimCollateral", args: [BigInt(id)] });
          const rc = await waitOk(hash);
          say(`claimCollateral #${id} ok in block ${rc.blockNumber}`);
        } catch (batchError) {
          const loan = loans.find((x) => x.id === id);
          let claimed = 0;
          for (let i = 0; i < (loan?.coll.length || 0); i++) {
            try {
              const hash = await wallet.writeContract({
                address: gavel,
                abi: gavelAbi,
                functionName: "claimCollateralAsset",
                args: [BigInt(id), BigInt(i)],
              });
              await waitOk(hash);
              claimed++;
              say(`claimed ${loan.coll[i].sym} #${id}`);
            } catch (e) {
              say(`claim ${loan.coll[i].sym} #${id} skipped: ${e.shortMessage || e.message}`);
            }
          }
          if (!claimed) throw batchError;
        }
      } else {
        throw new Error(`unsupported action ${fn}`);
      }
      await Promise.all([loadBalances(), loadLoans()]);
    } catch (e) {
      say(`${fn} failed: ` + (e.shortMessage || e.message));
    } finally {
      setBusyAction(null);
    }
  }

  const collValueOf = (l) =>
    Number(l.coll.reduce((a, c) => a + assetValue18(c.amount, metaFor(c.sym), priceWeiFor(c.sym)), 0n) / E18);
  const available = tokens.filter((t) => !picked.some((p) => p.sym === t.sym) && (balances[t.sym] ?? 0n) > 0n);
  const outstanding = loans.filter((l) => l.status === 0).reduce((a, l) => a + Number(l.debt) / 10 ** usdtDecimals, 0);

  return (
    <>
      <main>
        <section className="card">
          <h2>Request</h2>
          <div>
            {picked.length === 0 && <div className="empty">No collateral selected.</div>}
            {picked.map((p) => {
              const t = tokens.find((x) => x.sym === p.sym);
              const px = prices[p.sym]?.price || 0;
              return (
                <div className="asset" key={p.sym}>
                  <Icon sym={p.sym} />
                  <div>
                    <b className="tick">
                      {p.sym}
                      <img className="bs" src="./bstocks.svg" alt="bStocks" title="bStocks tokenized equity" />
                    </b>
                    <div className="assetSub">
                      <span className="nm">{t.name}</span>
                      {balances[p.sym] !== undefined && (
                        <span className="bal">
                          <b>{formatUnits(uiFromRaw(balances[p.sym], metaFor(p.sym)), metaFor(p.sym).decimals)}</b> available
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="qtywrap">
                    <input className="qty" value={p.qty} placeholder="0" inputMode="decimal" onChange={(e) => setQty(p.sym, e.target.value)} aria-label={`${p.sym} collateral amount`} />
                    <button className="max" onClick={() => setQty(p.sym, formatUnits(uiFromRaw(balances[p.sym] ?? 0n, metaFor(p.sym)), metaFor(p.sym).decimals))}>max</button>
                  </div>
                  <span className="val">
                    {usd(Number(assetValue18(qtyRawWei(p), metaFor(p.sym), priceWeiFor(p.sym)) / E18))}
                    <small>{markFresh(prices[p.sym]) ? `@ $${Number(px).toFixed(2)}` : "stale mark"}</small>
                  </span>
                  <button className="rm" aria-label={`Remove ${p.sym}`} onClick={() => removeToken(p.sym)}>×</button>
                </div>
              );
            })}
          </div>

          {available.length > 0 && (
            <select
              value=""
              onChange={(e) => {
                if (e.target.value) addToken(e.target.value);
              }}
            >
              <option value="">+ add collateral…</option>
              {available.map((t) => (
                <option key={t.sym} value={t.sym}>
                  {t.sym} · {t.name}
                </option>
              ))}
            </select>
          )}

          <div className="row" style={{ marginTop: 12 }}><span>Collateral value</span><b>{usd(value)}</b></div>
          <div className="row">
            <span>Loan amount</span>
            <span className="cashwrap">
              $
              <input
                className="cashin"
                inputMode="numeric"
                placeholder="0"
                value={amount === 0 ? "" : amount.toLocaleString("en-US")}
                onChange={(e) => {
                  const digits = String(e.target.value).replace(/[^\d]/g, "").replace(/^0+(?=\d)/, "");
                  setAmount(Math.min(Number(digits || 0), maxPrincipal));
                }}
                aria-label="principal amount"
              />
              <button type="button" className="ghost max" disabled={!maxPrincipal} onClick={() => setAmount(maxPrincipal)}>Max</button>
            </span>
          </div>
          <div className="form-meta"><span>Up to {usd(maxPrincipal)}</span></div>
          <div className="row"><span>LTV</span><b style={{ color: value && ltv > MAX_LTV - 0.005 ? "var(--gold)" : undefined }}>{value ? (ltv * 100).toFixed(1) + "%" : "—"}</b></div>
          <div className="row">
            <span>Term</span>
            <span className="cashwrap">
              <input
                type="number"
                min={1}
                max={365}
                value={tenorDays}
                onChange={(e) => setTenorDays(Math.max(1, Math.min(365, Number(e.target.value) || 1)))}
                aria-label="tenor in days"
                style={{ width: 72 }}
              />
              days
            </span>
          </div>
          {missingMarks.length > 0 && <div className="notice">Prices unavailable: {missingMarks.join(", ")}</div>}
          <div className="actions primary">
            <button onClick={getQuote} disabled={busy || !marketOk || value <= 0 || amount <= 0}>{busy ? "Publishing…" : "Get quotes"}</button>
          </div>
        </section>

        <section className="card">
          <h2>Quotes</h2>
          {filledHash && published?.requestHash === filledHash ? (
            <div className="empty">This request has been filled.</div>
          ) : !published ? (
            <div className="empty">No open request.</div>
          ) : quotes.length === 0 ? (
            <div className="empty">Waiting for quotes…</div>
          ) : (
            <>
              {quotes
                .map((q, i) => ({ q, i, check: quoteChecks[String(q.quote.lender).toLowerCase()] }))
                .map(({ q, i, check }) => {
                  const ok = check?.ok === true;
                  const isBest = best && best.i === i;
                  return (
                    <div className={`quote${ok ? "" : " dim"}${isBest ? " best" : ""}`} key={i}>
                      <span className="lender">
                        {q.quote.lender.slice(0, 10)}…{isBest && <em className="tag">best</em>}
                      </span>
                      <b>{(q.quote.aprBps / 100).toFixed(2)}%</b>
                      <span>{usd(Number(q.quote.maxPrincipal) / 10 ** usdtDecimals)}</span>
                      <span className="muted">{ok ? "" : check?.reason || "checking…"}</span>
                    </div>
                  );
                })}
              <div className="accept">
                <button onClick={accept} disabled={!best || busy}>
                  {busy ? "Accepting…" : best
                    ? `Accept ${(best.q.quote.aprBps / 100).toFixed(2)}% · ${usd(Number(published.request.principal) / 10 ** usdtDecimals)}`
                    : "No fundable quotes"}
                </button>
              </div>
            </>
          )}
        </section>

        <section className="card">
          <h2>Your loans</h2>
          {loans.length === 0 ? (
            <div className="empty">No loans yet.</div>
          ) : (
            <>
              <div className="row" style={{ marginBottom: 12 }}>
                <span>{loans.length} loan{loans.length > 1 ? "s" : ""}</span>
                <b>{usd(outstanding)} outstanding</b>
              </div>
              <div className="loan-list">
                {loans.map((l) => {
                  const matured = l.now >= l.maturity;
                  const principal = Number(l.principal) / 10 ** usdtDecimals;
                  const debt = Number(l.debt) / 10 ** usdtDecimals;
                  const payoff = Number(l.payoff) / 10 ** usdtDecimals;
                  const remaining = l.coll.some((c) => c.amount > 0n);
                  return (
                    <div className="loanrow" key={l.id}>
                      <div className="lh">
                        <span><b>#{l.id}</b><em className={`st ${statusClass[l.status]}`}>{statusNames[l.status]}</em></span>
                        <span className="amt">{usd(principal)}<em>{(Number(l.apr) / 100).toFixed(2)}% APR</em></span>
                      </div>
                      <div className="lcoll">
                        {l.coll.map((c) => (
                          <span className="chip" key={c.sym}>
                            {c.sym} {formatUnits(uiFromRaw(c.amount, metaFor(c.sym)), metaFor(c.sym).decimals)}
                          </span>
                        ))}
                        <span>{usd(collValueOf(l))}</span>
                        {l.status === 0 && collValueOf(l) > 0 && (
                          <span className="ltvpill">LTV {((debt / collValueOf(l)) * 100).toFixed(1)}%</span>
                        )}
                        {l.status !== 0 && l.claimed && <span className="rel">Released</span>}
                      </div>
                      <div className="lb">
                        <span>
                          {matured ? "Due" : "Matures"} {new Date(l.maturity * 1000).toLocaleDateString()}<br />
                          <b>{l.status === 0 ? `${usd(payoff)} ${matured ? "payoff" : "early payoff"}` : "Settled"}</b>
                        </span>
                        <span>
                          {l.status === 0 && matured && (
                            <button className="ghost" disabled={busyAction !== null} onClick={() => loanAction("repay", l.id)}>{busyAction === l.id ? "Working…" : "Repay"}</button>
                          )}
                          {l.status === 0 && !matured && (
                            <button className="ghost" disabled={busyAction !== null} onClick={() => loanAction("closeEarly", l.id)}>{busyAction === l.id ? "Working…" : "Close early"}</button>
                          )}
                          {((l.status === 1 || l.status === 2 || l.status === 4) && !l.claimed && remaining) && (
                            <button className="ghost" disabled={busyAction !== null} onClick={() => loanAction("claimCollateral", l.id)}>{busyAction === l.id ? "Working…" : "Claim"}</button>
                          )}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </section>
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
