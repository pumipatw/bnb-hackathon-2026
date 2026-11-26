import React, { useEffect, useMemo, useState } from "react";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  ANVIL, ERC20, assetValue18, csrfToken, formatUnits, getMarket, injectedAvailable, loadTokenMeta, markFresh,
  priceWei, pub, requestInjectedAddress, uiFromRaw, usd,
} from "./lib.js";

const LS = "gavel.wallets";
const ACTIVE = "gavel.activeWallet";
const ROLE_KEYS = ["gavel.borrowerPk", "gavel.lenderPk"];

// One-time migration: never leave private keys in persistent localStorage.
function migrateKeys() {
  try {
    const oldWallets = localStorage.getItem(LS);
    const oldActive = localStorage.getItem(ACTIVE);
    if (oldWallets && !sessionStorage.getItem(LS)) sessionStorage.setItem(LS, oldWallets);
    if (oldActive && !sessionStorage.getItem(ACTIVE)) sessionStorage.setItem(ACTIVE, oldActive);
    for (const key of ROLE_KEYS) {
      const old = localStorage.getItem(key);
      if (old && !sessionStorage.getItem(key)) sessionStorage.setItem(key, old);
    }
    localStorage.removeItem(LS);
    localStorage.removeItem(ACTIVE);
    for (const key of ROLE_KEYS) localStorage.removeItem(key);
  } catch {
    /* storage unavailable */
  }
}
migrateKeys();
const STYLE = {
  ANTB: ["#d97757", "A"], NVDAB: ["#76b900", "NV"], TSLAB: ["#e31937", "T"], MSTRB: ["#f7931a", "M"],
  USDT: ["#26a17b", "₮"], ETH: ["#627eea", "Ξ"],
};

const ICON_SRC = {
  NVDAB: "./tokens/nvdab.svg",
  TSLAB: "./tokens/tslab.svg",
  MSTRB: "./tokens/mstrb.svg",
  USDT: "./tokens/usdt.svg",
};

function Icon({ sym, size = 32 }) {
  const [c, g] = STYLE[sym] || ["#3a3a44", (sym || "?")[0]];
  return (
    <span className="ic" style={{ "--c": c, width: size, height: size, fontSize: Math.round(size * 0.36) }}>
      {ICON_SRC[sym] ? <img className="icimg" src={ICON_SRC[sym]} alt="" /> : g}
    </span>
  );
}

const seed = () => [
  { id: "w1", name: "Borrower (anvil #1)", pk: ANVIL.borrower },
  { id: "w2", name: "Lender (anvil #5)", pk: ANVIL.lender },
];

export default function Wallet({ cfg, onNavigate }) {
  const [wallets, setWallets] = useState(() => {
    try {
      const w = JSON.parse(sessionStorage.getItem(LS) || "[]");
      return w.length ? w : seed();
    } catch {
      return seed();
    }
  });
  const [activeId, setActiveId] = useState(() => sessionStorage.getItem(ACTIVE));
  const [prices, setPrices] = useState({});
  const [metas, setMetas] = useState({});
  const [usdtDecimals, setUsdtDecimals] = useState(18);
  const [portfolio, setPortfolio] = useState(null);
  const [imp, setImp] = useState("");
  const [ack, setAck] = useState(false);
  const [revealed, setRevealed] = useState({});
  const [log, setLog] = useState([]);
  const [walletMode, setWalletMode] = useState(() => sessionStorage.getItem("gavel.walletMode") || "demo");
  const [injectedAddress, setInjectedAddress] = useState(() => sessionStorage.getItem("gavel.injectedAddress") || "");

  const allWallets = useMemo(
    () =>
      walletMode === "injected" && injectedAddress
        ? [{ id: "injected", name: "Browser wallet", address: injectedAddress, injected: true }, ...wallets]
        : wallets,
    [walletMode, injectedAddress, wallets],
  );
  const active = allWallets.find((w) => w.id === activeId) || allWallets[0];
  const say = (m) => setLog((l) => [`${new Date().toLocaleTimeString()} ${m}`, ...l].slice(0, 60));

  useEffect(() => {
    sessionStorage.setItem(LS, JSON.stringify(wallets));
  }, [wallets]);
  useEffect(() => {
    getMarket().then((m) => setPrices(m.marks)).catch(() => {});
    loadTokenMeta(cfg.tokens).then(setMetas);
    pub
      .readContract({ address: cfg.usdt, abi: ERC20, functionName: "decimals" })
      .then((d) => setUsdtDecimals(Number(d)))
      .catch(() => {});
  }, []);
  useEffect(() => {
    if (!activeId && active) setActiveId(active.id);
    if (active) {
      sessionStorage.setItem(ACTIVE, active.id);
      loadPortfolio(active);
    }
  }, [active, prices, metas, usdtDecimals]);

  async function loadPortfolio(w) {
    const address = w.injected ? w.address : privateKeyToAccount(w.pk).address;
    const eth = await pub.getBalance({ address });
    const usdt = await pub.readContract({ address: cfg.usdt, abi: ERC20, functionName: "balanceOf", args: [address] });
    const rows = [];
    for (const t of cfg.tokens) {
      const b = await pub.readContract({ address: t.addr, abi: ERC20, functionName: "balanceOf", args: [address] });
      const meta = metas[t.sym] || { decimals: t.decimals || 18, multiplier: 10n ** 18n };
      const mark = prices[t.sym];
      const px = markFresh(mark) ? Number(mark.price) : 0;
      const ui = uiFromRaw(b, meta);
      rows.push({
        sym: t.sym,
        name: t.name,
        bal: Number(formatUnits(ui, meta.decimals)),
        px,
        value: Number(assetValue18(b, meta, priceWei(px))) / 1e18,
        stale: !markFresh(mark),
      });
    }
    const usdtBal = Number(formatUnits(usdt, usdtDecimals));
    setPortfolio({
      address,
      eth: Number(eth) / 1e18,
      rows: [{ sym: "USDT", name: "Tether", bal: usdtBal, px: 1, value: usdtBal, stale: false }, ...rows],
      total: usdtBal + rows.reduce((a, r) => a + r.value, 0),
    });
  }

  async function connectInjected() {
    try {
      const address = await requestInjectedAddress();
      sessionStorage.setItem("gavel.walletMode", "injected");
      sessionStorage.setItem("gavel.injectedAddress", address);
      setWalletMode("injected");
      setInjectedAddress(address);
      setActiveId("injected");
      say(`connected browser wallet ${address.slice(0, 10)}…`);
    } catch (e) {
      say("wallet connect failed: " + (e.message || e));
    }
  }

  function disconnectInjected() {
    sessionStorage.removeItem("gavel.injectedAddress");
    sessionStorage.setItem("gavel.walletMode", "demo");
    setWalletMode("demo");
    setInjectedAddress("");
    setActiveId(wallets[0]?.id);
    setPortfolio(null);
    say("browser wallet disconnected");
  }

  function setRoleFor(w, role) {
    setActiveId(w.id);
    if (w.injected) {
      sessionStorage.setItem("gavel.walletMode", "injected");
      sessionStorage.setItem("gavel.injectedAddress", w.address);
      setWalletMode("injected");
      setInjectedAddress(w.address);
    } else {
      sessionStorage.setItem("gavel.walletMode", "demo");
      sessionStorage.setItem(`gavel.${role}Pk`, w.pk);
      setWalletMode("demo");
    }
    say(`${w.name} is now the ${role} for this tab`);
  }

  function addGenerated() {
    const pk = generatePrivateKey();
    const acct = privateKeyToAccount(pk);
    const w = { id: "w" + Date.now(), name: "Wallet " + (wallets.length + 1), pk };
    sessionStorage.setItem("gavel.walletMode", "demo");
    setWalletMode("demo");
    setWallets((x) => [...x, w]);
    setActiveId(w.id);
    say(`generated ${acct.address} — fund it with the faucet`);
  }

  function importKey() {
    if (!ack) return say("confirm the demo-only storage warning first");
    if (!/^0x[0-9a-fA-F]{64}$/.test(imp)) return say("private key must be 32 bytes hex");
    const acct = privateKeyToAccount(imp);
    const w = { id: "w" + Date.now(), name: "Imported " + acct.address.slice(2, 6), pk: imp };
    sessionStorage.setItem("gavel.walletMode", "demo");
    setWalletMode("demo");
    setWallets((x) => [...x, w]);
    setActiveId(w.id);
    setImp("");
    say(`imported ${acct.address} — stored in this tab only`);
  }

  function deleteWallet(w) {
    if (w.injected) return disconnectInjected();
    if (!window.confirm(`Delete "${w.name}"? Its private key will be removed from this tab.`)) return;
    for (const key of ROLE_KEYS) {
      if (sessionStorage.getItem(key) === w.pk) sessionStorage.removeItem(key);
    }
    setWallets((x) => (x.length > 1 ? x.filter((y) => y.id !== w.id) : x));
    setRevealed((r) => ({ ...r, [w.id]: false }));
    say(`deleted ${w.name}`);
  }

  function clearAllKeys() {
    if (!window.confirm("Forget every wallet and role key in this tab? This cannot be undone.")) return;
    for (const key of [LS, ACTIVE, ...ROLE_KEYS, "gavel.walletMode", "gavel.injectedAddress"]) {
      sessionStorage.removeItem(key);
      localStorage.removeItem(key);
    }
    setWalletMode("demo");
    setInjectedAddress("");
    setWallets(seed());
    setActiveId(seed()[0].id);
    setRevealed({});
    setPortfolio(null);
    say("all local keys cleared");
  }

  function toggleReveal(w) {
    if (!revealed[w.id] && !window.confirm("Show this private key? Anyone who sees it controls the wallet.")) return;
    setRevealed((r) => ({ ...r, [w.id]: !r[w.id] }));
  }

  async function copyKey(w) {
    try {
      await navigator.clipboard.writeText(w.pk);
      say("private key copied — do not paste it into a website");
    } catch {
      say("clipboard unavailable");
    }
  }

  async function faucet() {
    if (!active || !portfolio) return;
    say(`faucet → ${portfolio.address.slice(0, 10)}…`);
    try {
      const r = await fetch("/api/faucet", {
        method: "POST",
        headers: { "content-type": "application/json", "x-gavel-csrf": csrfToken() },
        body: JSON.stringify({ address: portfolio.address }),
      });
      const b = await r.json();
      if (!r.ok) throw new Error(b.error);
      say("faucet: 1 ETH + 100k USDT + 1k each bStock");
      loadPortfolio(active);
    } catch (e) {
      say("faucet failed: " + e.message);
    }
  }

  function useFor(role) {
    if (!active) return;
    setRoleFor(active, role);
    onNavigate?.(role === "borrower" ? "borrow" : "underwrite");
  }

  return (
    <>
      <main>
        <section className="card">
          <h2>Wallets</h2>
          {allWallets.map((w) => {
            const acct = w.injected ? w.address : privateKeyToAccount(w.pk).address;
            return (
              <div className={"wallet" + (w.id === active?.id ? " on" : "")} key={w.id}>
                <div className="wtop">
                  <span className="wdot" />
                  <b>{w.name}</b>
                  <span className="muted addr">{acct.slice(0, 6)}…{acct.slice(-4)}</span>
                </div>
                <div className="actions">
                  {w.id === active?.id ? <span className="muted">Active</span> : <button className="ghost" onClick={() => setActiveId(w.id)}>View</button>}
                  <button className="ghost" onClick={() => setRoleFor(w, "borrower")}>Borrow</button>
                  <button className="ghost" onClick={() => setRoleFor(w, "lender")}>Lend</button>
                  {!w.injected && <button className="ghost" onClick={() => toggleReveal(w)}>{revealed[w.id] ? "Hide key" : "Export"}</button>}
                  {!w.injected && revealed[w.id] && <button className="ghost" onClick={() => copyKey(w)}>Copy</button>}
                  <button className="ghost danger" onClick={() => deleteWallet(w)} aria-label={w.injected ? "Disconnect browser wallet" : `Delete ${w.name}`}>
                    {w.injected ? "Disconnect" : "×"}
                  </button>
                </div>
                {!w.injected && revealed[w.id] && <div className="sig" style={{ marginTop: 8 }}>{w.pk}</div>}
              </div>
            );
          })}
          <div className="wallet-warning">Demo keys stay in this tab. Use a browser wallet for real funds.</div>
          <div className="actions">
            <button onClick={connectInjected} disabled={!injectedAvailable()}>Connect wallet</button>
            <button className="ghost" onClick={addGenerated}>Generate demo</button>
          </div>
          <div className="actions">
            <input
              className="wide"
              type="password"
              autoComplete="off"
              spellCheck={false}
              aria-label="Private key"
              placeholder="Private key"
              value={imp}
              onChange={(e) => setImp(e.target.value)}
            />
            <button className="ghost" onClick={importKey} disabled={!ack}>Import</button>
          </div>
          <label className="ack">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
            I’m using a disposable demo key.
          </label>
          <div className="actions">
            <button className="ghost danger" onClick={clearAllKeys}>Forget all</button>
          </div>
        </section>

        <section className="card">
          <h2>Portfolio</h2>
          <div className="total">
            <span>{active?.name}{portfolio ? ` · ${portfolio.address.slice(0, 8)}…${portfolio.address.slice(-6)}` : ""}</span>
            <b>{portfolio ? usd(portfolio.total) : "—"}</b>
          </div>
          {portfolio?.rows.map((r) => {
            const share = portfolio.total > 0 ? (r.value / portfolio.total) * 100 : 0;
            return (
              <div className="pf" key={r.sym}>
                <Icon sym={r.sym} />
                <div className="pfname">
                  <b>{r.sym}</b>
                  <small>{r.name}</small>
                </div>
                <div className="pfbal">
                  {r.bal.toLocaleString("en-US", { maximumFractionDigits: 2 })}
                  <small>@ {r.stale ? "stale mark" : r.px ? `$${r.px.toFixed(2)}` : "—"}</small>
                </div>
                <div className="pfval">{usd(r.value)}<small>{share.toFixed(1)}%</small></div>
              </div>
            );
          })}
          <div className="row" style={{ marginTop: 10 }}><span>Gas balance</span><b>{portfolio ? portfolio.eth.toFixed(3) + " ETH" : "—"}</b></div>
          <div className="actions">
            {cfg.demo !== false && <button onClick={faucet}>Faucet</button>}
            <button className="ghost" onClick={() => useFor("borrower")}>Borrow</button>
            <button className="ghost" onClick={() => useFor("lender")}>Underwrite</button>
          </div>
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
