(() => {
  "use strict";

  const $ = (s) => document.querySelector(s);
  const fmt = (n, d = 0) => n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  const usd = (n) => "$" + fmt(n);
  const esc = (v) =>
    String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const safeColor = (c) => (/^#[0-9a-fA-F]{3,8}$/.test(String(c || "")) ? String(c) : "#3a3a44");
  const csrfToken = () => {
    const m = document.cookie.match(/(?:^|;\s*)gavel_csrf=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : "";
  };
  const STEP = { REQUEST: 0, AUCTION: 1, FUNDED: 2, DUE: 3, RESOLVED: 4, CLOSED: 4 };

  const UI = {
    REQUEST: { req: "open", terms: "draft", liq: "maintenance 80%", live: "waiting",
      note: "One lender per loan. Quotes must cover the full principal." },
    AUCTION: { req: "open · 30d", terms: "quotes", liq: "maintenance 80%", live: "live quotes",
      note: "Pick one quote. Funding is a single escrow with a single counterparty." },
    FUNDED: { req: "matched", terms: "funded", liq: "maintenance 80%", live: "funded",
      note: "Escrowed with one lender. LTV above 80% allows a partial liquidation." },
    DUE: { req: "due", terms: "due", liq: "assignment at 93%", live: "matured",
      note: "Borrower unpaid at maturity. Collateral assigns at the take price." },
    RESOLVED: { req: "default", terms: "default", liq: "assignment at 93%", live: "defaulted",
      note: "Assignment recorded. Collateral is a pull, retryable after any pause." },
    CLOSED: { req: "closed", terms: "closed", liq: "none — prepaid", live: "closed early",
      note: "Borrower prepaid principal, accrued interest and 25% of unearned interest." },
  };

  const ACTIONS = {
    REQUEST: "/api/open",
    AUCTION: "/api/accept",
    FUNDED: "/api/mature",
    DUE: "/api/resolve",
    RESOLVED: "/api/reset",
    CLOSED: "/api/reset",
  };

  let current = null;
  let lastBidCount = -1;
  let lastPhase = null;
  const MAX_LTV = 0.65;
  const draft = {}; // sym -> quantity while building a request
  let draftLtv = 0.65; // target LTV while building a request

  const LC = {
    REQUEST:  { active: ["request"],  done: [] },
    AUCTION:  { active: ["quotes"],   done: ["request"] },
    FUNDED:   { active: ["term"],     done: ["request", "quotes", "funded"] },
    DUE:      { active: ["maturity"], done: ["request", "quotes", "funded", "term"] },
    RESOLVED: { active: ["assigned"], done: ["request", "quotes", "funded", "term", "maturity", "default"] },
    CLOSED:   { active: ["closed"],   done: ["request", "quotes", "funded", "term"] },
  };
  const LC_NODES = ["request", "quotes", "funded", "term", "maturity", "repaid", "default", "assigned", "closed"];
  const LC_NOW = { REQUEST: "request", AUCTION: "quotes", FUNDED: "in term", DUE: "maturity", RESOLVED: "assignment", CLOSED: "closed early" };

  function paintLifecycle(s) {
    const cfg = LC[s.phase] || LC.REQUEST;
    for (const n of LC_NODES) {
      const g = document.getElementById("lc-" + n);
      if (!g) continue;
      g.classList.toggle("active", cfg.active.includes(n));
      g.classList.toggle("done", cfg.done.includes(n) && !cfg.active.includes(n));
    }
    const q = s.bids.length;
    const f = s.bids.filter((b) => b.fills).length;
    const qc = document.getElementById("lc-quotes-c");
    if (qc) qc.textContent = q ? `${q} quotes · ${f} cover` : "lenders quote full size";
    const sel = s.bids.find((b) => b.id === s.selected);
    const fc = document.getElementById("lc-funded-c");
    if (fc) fc.textContent = sel ? `${sel.lender} @ ${sel.apr.toFixed(1)}%` : "one lender, one escrow";
    const now = document.getElementById("lcNow");
    if (now) now.textContent = LC_NOW[s.phase] || "";
  }


  function spark(seed, color) {
    let v = 50;
    const pts = [];
    let s = seed;
    for (let i = 0; i < 22; i++) {
      s = (s * 1103515245 + 12345) % 2147483648;
      v += ((s / 2147483648) - 0.48) * 9;
      v = Math.max(8, Math.min(92, v));
      pts.push([i * (100 / 21), 100 - v]);
    }
    const d = pts.map((p, i) => (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1)).join(" ");
    return `<svg class="spark" viewBox="0 0 100 100" preserveAspectRatio="none"><path d="${d}" fill="none" stroke="${color}" stroke-width="6" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
  }

  function bidRow(b, selected) {
    const canFill = b.fills;
    const cls = ["bid", "in"];
    if (!canFill) cls.push("out");
    if (selected) cls.push("filled", "open");
    return `
      <div class="${cls.join(" ")}" data-id="${Number(b.id)}" data-fill="${(Number(b.capacity) * 100).toFixed(0)}"
           role="${canFill ? "button" : "group"}" tabindex="${canFill ? "0" : "-1"}"
           style="${canFill ? "cursor:pointer" : ""}">
        <div class="av" style="background:linear-gradient(140deg,#2b2b33,#1a1a1f);color:#cfcfd6;border:1px solid #33333d">${esc(b.tag)}</div>
        <div>
          <div class="lender">${esc(b.lender)}${selected ? ' <span style="color:var(--gold);font-size:10px;font-family:var(--mono);margin-left:6px">SELECTED</span>' : ""}</div>
          <div class="meta">assign ${Number(b.take)}% · ${canFill ? "covers principal" : "cannot fund alone"}</div>
        </div>
        <div class="apr"><b>${Number(b.apr).toFixed(1)}%</b><small>fixed APR</small></div>
        <div class="col">${usd(Number(b.max))}<small style="${canFill ? "" : "color:var(--red)"}">${canFill ? "capacity" : "under size"}</small></div>
        <div class="col">${Number(b.take)}%<small>take price</small></div>
        <div class="fillbar"><i style="background:${canFill ? 'linear-gradient(90deg, rgba(240,185,11,.95), rgba(201,149,0,.6))' : '#3a3a44'}"></i></div>
        <div class="breakdown">
          <div class="stack">${b.parts.map(([n, v, c]) => `<i style="width:${((Number(v) / Number(b.apr)) * 100).toFixed(2)}%;background:${safeColor(c)}"></i>`).join("")}</div>
          <div class="legend">${b.parts.map(([n, v, c]) => `<span><s style="background:${safeColor(c)}"></s>${esc(n)} ${Number(v).toFixed(1)}</span>`).join("")}<span style="color:#61616e">= ${Number(b.apr).toFixed(1)}%</span></div>
        </div>
      </div>`;
  }

  function paint(s) {
    current = s;
    const pi = STEP[s.phase] !== undefined ? STEP[s.phase] : 0;
    const ui = UI[s.phase] || UI.REQUEST;
    const sel = s.bids.find((b) => b.id === s.selected) || null;
    const fundable = s.bids.filter((b) => b.fills).length;

    document.querySelectorAll("#stepper .step").forEach((el) => {
      const i = +el.dataset.s;
      el.classList.toggle("done", i < pi);
      el.classList.toggle("active", i === pi);
    });
    $("#phaseLbl").textContent = `phase ${pi + 1} / 5`;

    /* request */
    $("#reqState").textContent = ui.req;
    if (s.phase === "REQUEST" && lastPhase !== "REQUEST") {
      for (const a of s.collateral) draft[a.sym] = a.qty;
      draftLtv = 0.65;
      const inp = $("#ltvIn");
      if (inp) inp.value = "65";
    }
    lastPhase = s.phase;

    const editing = document.activeElement && document.activeElement.classList
      && document.activeElement.classList.contains("qtyin");
    if (!editing) {
      $("#basket").innerHTML = s.collateral.map((a, i) => `
      <div class="asset">
        <div class="tk" style="background:${safeColor(a.color)}">${esc(String(a.sym).slice(0, 2))}</div>
        <div>
          <div class="sym">${esc(a.sym)}<small>${esc(a.name)}</small>${a.live ? `<span class="livedot" title="Atlas feed ${esc(a.feedId)} · ${Math.max(0, Math.floor(Date.now() / 1000 - a.ts))}s ago"></span>` : ""}</div>
          <div class="qty">${
            s.phase === "REQUEST"
              ? `<input class="qtyin" data-sym="${esc(a.sym)}" value="${esc(a.qty)}" inputmode="decimal" aria-label="${esc(a.sym)} quantity">`
              : fmt(a.qty)
          } × $${fmt(a.px, 2)}</div>
        </div>
        <div class="right">
          ${spark(i + 7, safeColor(a.color))}
          <div class="val num">${usd(a.value)}<small>${(a.share * 100).toFixed(1)}%</small></div>
        </div>
      </div>`).join("");

      if (s.phase === "REQUEST") {
        $("#basket").querySelectorAll(".qtyin").forEach((inp) => {
          inp.addEventListener("input", () => {
            const q = Number(inp.value);
            draft[inp.dataset.sym] = Number.isFinite(q) && q > 0 ? q : 0;
            localTotals();
          });
        });
      }
    }

    const ltvIn = $("#ltvIn");
    if (ltvIn) {
      ltvIn.disabled = s.phase !== "REQUEST";
      if (s.phase !== "REQUEST") ltvIn.value = (s.ltv * 100).toFixed(0);
    }
    if (s.phase === "REQUEST") {
      localTotals();
    } else {
      $("#collVal").textContent = usd(s.collateralValue);
      $("#principalReq").textContent = usd(s.principal);
      $("#ltvMark").style.left = Math.min(99, s.ltv * 100) + "%";
    }
    const reqCaption = document.getElementById("lc-request-c");
    if (reqCaption) reqCaption.textContent = `${s.collateral.length} bStocks · ${usd(s.principal)} · 30d`;

    /* quotes */
    $("#liveTxt").textContent = (s.phase === "AUCTION" && s.clockSec === 0) ? "quotes closed" : ui.live;
    if (s.phase === "AUCTION") {
      $("#clock").innerHTML = s.clockSec > 0
        ? "closes in <b>00:" + String(s.clockSec).padStart(2, "0") + "</b>"
        : "<b>00:00</b>";
    } else if (s.phase === "REQUEST") {
      $("#clock").innerHTML = "—";
    } else {
      $("#clock").innerHTML = "<b>closed</b>";
    }

    const box = $("#bids");
    if (s.bids.length !== lastBidCount || box.dataset.sel !== String(s.selected)) {
      lastBidCount = s.bids.length;
      box.dataset.sel = String(s.selected);
      if (!s.bids.length) {
        box.innerHTML = `<div class="empty"><b>No quotes yet</b>Post the request. Lenders quote the full amount; a 1:1 loan needs one that covers it.</div>`;
      } else {
        box.innerHTML = s.bids.map((b) => bidRow(b, b.id === s.selected)).join("");
        box.querySelectorAll(".bid").forEach((el, i) => {
          el.style.animationDelay = i * 40 + "ms";
          const bar = el.querySelector(".fillbar i");
          const w = el.dataset.fill;
          requestAnimationFrame(() => { bar.style.width = w + "%"; });
          const choose = () => {
            const id = Number(el.dataset.id);
            const b = current && current.bids.find((x) => x.id === id);
            if (!b || !b.fills || current.phase !== "AUCTION") return;
            post(`/api/select?id=${id}`);
          };
          el.addEventListener("click", choose);
          el.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter" || ev.key === " ") {
              ev.preventDefault();
              choose();
            }
          });
        });
      }
    }

    $("#aucTxTxt").textContent = s.tx.auction;

    /* terms */
    $("#termsState").textContent = ui.terms;
    $("#blendApr").classList.toggle("empty", !sel);
    $("#blendApr").innerHTML = sel ? sel.apr.toFixed(1) + "<span>%</span>" : "—";
    $("#blendSub").innerHTML = sel
      ? `${esc(sel.lender)} · ${s.tenorDays} days`
      : s.bids.length
        ? `<b style="color:var(--red)">no quote covers the principal</b>`
        : "waiting for quotes";
    $("#cp").textContent = sel ? sel.lender : "—";
    $("#interest").textContent = sel ? usd(s.interest) : "—";
    $("#matures").textContent = new Date(s.matures + "T00:00:00Z").toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
    $("#liq").textContent = ui.liq;

    let label = "Post request";
    let disabled = false;
    if (s.phase === "AUCTION") {
      if (sel) label = `Accept ${sel.lender.split(" ")[0]} @ ${sel.apr.toFixed(1)}%`;
      else { label = fundable ? "Select a quote" : "Awaiting a quote that covers it"; disabled = true; }
    } else if (s.phase === "FUNDED") label = "Advance to maturity";
    else if (s.phase === "DUE") label = "Resolve default";
    else if (s.phase === "RESOLVED" || s.phase === "CLOSED") label = "Reset";
    $("#cta").textContent = label;
    $("#cta").classList.toggle("ghost", s.phase === "RESOLVED" || s.phase === "CLOSED");
    $("#closeEarly").style.display = s.phase === "FUNDED" ? "block" : "none";
    $("#cta").disabled = disabled;
    $("#ctaNote").textContent = ui.note;

    paintLifecycle(s);

    /* resolution */
    if (s.closed) {
      const c = s.closed;
      $("#res").style.display = "block";
      $("#resPill").textContent = "borrower closed early";
      $("#resMeta").textContent = `day ${c.day} of ${s.tenorDays} · prepayment at ${c.apr.toFixed(1)}%`;
      $("#resNote").textContent = "prepaid · collateral released as a pull claim, retryable if the token is paused";
      $("#resGrid").style.gridTemplateColumns = "1fr";
      $("#resGrid").innerHTML = `
        <div class="uw wide">
          <div>
            <div class="top">
              <div class="av" style="width:30px;height:30px;border-radius:9px;background:linear-gradient(140deg,#2b2b33,#1a1a1f);color:#cfcfd6;border:1px solid #33333d;font-size:11px">${esc(c.tag)}</div>
              <div><div class="nm" style="font-size:14px">${esc(c.lender)}</div><div class="sh">sole lender · prepaid on day ${c.day} of ${s.tenorDays}</div></div>
            </div>
            <div class="chips">
              <div class="chip"><span>principal returned</span><b>${usd(s.principal)}</b></div>
              <div class="chip"><span>accrued interest (${c.day}d)</span><b>${usd(c.accrued)}</b></div>
              <div class="chip"><span>break fee · 25% of unearned</span><b>${usd(c.breakFee)}</b></div>
            </div>
          </div>
          <div>
            <div class="recov"><span>payoff</span><b style="color:var(--txt)">${usd(c.payoff)}</b></div>
            <div class="recov" style="border:0;padding-top:6px"><span>saved vs full term</span><b style="color:var(--green)">${usd(c.saved)}</b></div>
            <div class="recov"><span>collateral</span><b style="color:var(--txt)">returned</b></div>
          </div>
        </div>`;
    } else if (s.claims && s.claims.length) {
      $("#resPill").textContent = "borrower defaulted at maturity";
      $("#res").style.display = "block";
      const c = s.claims[0];
      $("#resGrid").style.gridTemplateColumns = "1fr";
      $("#resGrid").innerHTML = `
        <div class="uw wide">
          <div>
            <div class="top">
              <div class="av" style="width:30px;height:30px;border-radius:9px;background:linear-gradient(140deg,#2b2b33,#1a1a1f);color:#cfcfd6;border:1px solid #33333d;font-size:11px">${esc(c.tag)}</div>
              <div><div class="nm" style="font-size:14px">${esc(c.lender)}</div><div class="sh">sole lender · ${c.apr.toFixed(1)}% · assigned at ${c.take}% of mark</div></div>
            </div>
            <div class="chips">${c.tokens.map((t) => `<div class="chip"><span>${esc(t.sym)}</span><b>${fmt(t.qty, 2)}</b></div>`).join("")}</div>
          </div>
          <div>
            <div class="recov"><span>principal + interest at risk</span><b style="color:var(--muted)">${usd(c.principalAtRisk)}</b></div>
            <div class="recov" style="border:0;padding-top:6px"><span>collateral received</span><b style="color:var(--txt)">${usd(c.collateralValue)}</b></div>
            <div class="recov"><span>recovery</span><b>${(c.recovery * 100).toFixed(1)}%</b></div>
          </div>
        </div>`;
      const mTotal = s.marks ? s.marks.reduce((a, m) => a + m.value, 0) : 0;
      $("#resMeta").textContent = `basket ${((mTotal / s.collateralValue - 1) * 100).toFixed(1)}% at maturity · assigned at ${s.assignmentPct}% of mark`;
      $("#resNote").textContent = "claims recorded · collateral is a retryable pull, so an issuer pause can't trap it";
    } else {
      $("#res").style.display = "none";
    }
  }

  function draftValue() {
    if (!current) return 0;
    return current.collateral.reduce((a, c) => a + (draft[c.sym] ?? c.qty) * c.px, 0);
  }

  function localTotals() {
    const value = draftValue();
    $("#collVal").textContent = usd(value);
    const principal = Math.floor((draftLtv * value) / 1000) * 1000;
    $("#principalReq").textContent = usd(principal);
    $("#ltvMark").style.left = Math.min(99, draftLtv * 100) + "%";
    $("#cta").disabled = value <= 0 || principal <= 0;
    current.__draftPrincipal = principal;
    const cap = document.getElementById("lc-request-c");
    if (cap) cap.textContent = `${current.collateral.length} bStocks · ${usd(principal)} · 30d`;
  }

  async function postRequest() {
    if (!current) return;
    const items = current.collateral
      .map((a) => ({ sym: a.sym, qty: Number(draft[a.sym] ?? a.qty) }))
      .filter((i) => i.qty > 0);
    const principal = current.__draftPrincipal || Math.floor((MAX_LTV * draftValue()) / 1000) * 1000;
    try {
      const r = await fetch("/api/request", {
        method: "POST",
        headers: { "content-type": "application/json", "x-gavel-csrf": csrfToken() },
        body: JSON.stringify({ items, principal }),
      });
      const body = await r.json();
      if (!r.ok) {
        $("#ctaNote").textContent = body.error + (body.max ? ` — max ${usd(body.max)}` : "");
        $("#ctaNote").style.color = "var(--red)";
        return;
      }
      $("#ctaNote").style.color = "";
      paint(body.state);
    } catch (e) {
      $("#ctaNote").textContent = "server unreachable";
    }
  }

  async function post(url) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "x-gavel-csrf": csrfToken() } });
      const body = await r.json();
      if (body && body.phase) paint(body);
    } catch (e) { /* offline */ }
  }

  function subscribe() {
    try {
      const es = new EventSource("/api/events");
      es.onmessage = (e) => {
        try {
          const msg = JSON.parse(e.data);
          if (msg.state) paint(msg.state);
        } catch (_) { /* ignore */ }
      };
    } catch (_) { /* ignore */ }
  }

  function offline() {
    $("#bids").innerHTML = `<div class="empty"><b>Mockup server not running</b>Start it with <code style="color:#f0b90b">node server.js</code> in the <code style="color:#f0b90b">mockup</code> folder, then open <code style="color:#f0b90b">http://127.0.0.1:4173</code>.</div>`;
    $("#liveTxt").textContent = "offline";
    $("#cta").disabled = true;
  }

  async function boot() {
    const q = new URLSearchParams(location.search);
    const url = "/api/state" + (q.has("phase") ? "?phase=" + q.get("phase") : "");
    try {
      const r = await fetch(url, { cache: "no-store" });
      if (!r.ok) throw new Error("no api");
      paint(await r.json());
    } catch (e) {
      offline();
      return;
    }
    const ltvParam = Number(q.get("ltv"));
    if (Number.isFinite(ltvParam) && ltvParam > 0) {
      draftLtv = Math.min(MAX_LTV, ltvParam / 100);
      const el = $("#ltvIn");
      if (el) el.value = String(Math.round(draftLtv * 100));
      localTotals();
    }

    if (q.has("phase") || q.has("snapshot")) return;
    subscribe();
    if (q.has("auto")) await post("/api/play");
  }

  $("#ltvIn").addEventListener("input", () => {
    const el = $("#ltvIn");
    const raw = Number(el.value);
    if (Number.isFinite(raw) && raw > MAX_LTV * 100) el.value = String(MAX_LTV * 100);
    const v = Number(el.value);
    draftLtv = Math.min(MAX_LTV, Math.max(0.01, Number.isFinite(v) ? v / 100 : MAX_LTV));
    localTotals();
  });

  $("#cta").addEventListener("click", () => {
    if (!current || $("#cta").disabled) return;
    if (current.phase === "REQUEST") return postRequest();
    post(ACTIONS[current.phase] || "/api/open");
  });
  $("#closeEarly").addEventListener("click", () => post("/api/close"));
  $("#play").addEventListener("click", () => post("/api/play"));
  $("#reset").addEventListener("click", () => { lastBidCount = -1; post("/api/reset"); });

  boot();
})();
