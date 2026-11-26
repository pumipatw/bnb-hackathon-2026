import React, { useEffect, useState } from "react";
import { getConfig } from "./lib.js";
import Borrower from "./Borrower.jsx";
import Lender from "./Lender.jsx";
import Wallet from "./Wallet.jsx";

const TABS = [
  ["borrow", "Borrow"],
  ["underwrite", "Underwrite"],
  ["wallet", "Wallet"],
];

export default function App() {
  const [tab, setTab] = useState((location.hash || "#borrow").slice(1));
  const [cfg, setCfg] = useState(null);
  const [cfgError, setCfgError] = useState("");

  useEffect(() => {
    getConfig()
      .then((value) => {
        if (!value) throw new Error("no /api/config");
        setCfg(value);
      })
      .catch((e) => setCfgError(e.message || "config unavailable"));
    const onHash = () => setTab((location.hash || "#borrow").slice(1));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const go = (t) => {
    location.hash = t;
    setTab(t);
  };

  return (
    <>
      <header>
        <div className="topbar">
          <div className="brand"><span className="brandmark">G</span><span>Gavel</span></div>
          <div className="tabs" role="tablist" aria-label="Workspace">
            {TABS.map(([id, label]) => (
              <button
                type="button"
                role="tab"
                aria-selected={tab === id}
                key={id}
                className={tab === id ? "on" : ""}
                onClick={() => go(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="header-meta">
            <span className="network">{cfg ? `Chain ${cfg.chainId}` : "Offline"}</span>
            {cfg && <span className="addrpill" title={`Gavel contract ${cfg.gavel}`}>{`${cfg.gavel.slice(0, 6)}…${cfg.gavel.slice(-4)}`}</span>}
          </div>
        </div>
      </header>

      {!cfg ? (
        <main>
          <section className="card">
            <h2>{cfgError ? "Configuration unavailable" : "Connecting"}</h2>
            <div className="empty">{cfgError ? "The local deployment could not be loaded." : "Loading local deployment…"}</div>
            {cfgError && <div className="actions"><button onClick={() => location.reload()}>Retry</button></div>}
          </section>
        </main>
      ) : tab === "underwrite" ? (
        <Lender cfg={cfg} />
      ) : tab === "wallet" ? (
        <Wallet cfg={cfg} onNavigate={go} />
      ) : (
        <Borrower cfg={cfg} />
      )}
    </>
  );
}
