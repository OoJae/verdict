import { useEffect, useRef, useState } from "react";
import { NETWORK } from "../env";
import { formatAda, shortAddress } from "../lib/format";
import { useWallet } from "../wallet/WalletContext";

export function WalletButton() {
  const w = useWallet();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  const toggle = () => {
    if (!open) w.refreshInstalled();
    setOpen((o) => !o);
  };

  return (
    <div className="wallet" ref={ref}>
      <button type="button" className={`btn ${w.status === "connected" ? (w.wrongNetwork ? "danger" : "") : "primary"}`} onClick={toggle}>
        {w.status === "connecting" && "Connecting…"}
        {w.status === "disconnected" && "Connect wallet"}
        {w.status === "connected" && (
          <>
            {w.walletIcon && <img src={w.walletIcon} alt="" className="wallet-icon" />}
            {w.wrongNetwork ? "Wrong network" : shortAddress(w.address ?? "")}
          </>
        )}
      </button>
      {open && (
        <div className="menu">
          {w.status === "connected" ? (
            <>
              <div className="menu-section">
                <div className="muted small">{w.walletName}</div>
                <div className="mono small break">{w.address}</div>
                {w.lovelace !== null && <div>{formatAda(w.lovelace)}</div>}
              </div>
              {w.wrongNetwork && (
                <div className="menu-section err small">
                  The wallet is on {w.networkId === 1 ? "mainnet" : `network id ${w.networkId}`}. Switch it to {NETWORK} and reconnect.
                </div>
              )}
              {w.hasCollateral === false && !w.wrongNetwork && (
                <div className="menu-section warn small">
                  No collateral set. Enable collateral in your wallet settings (about 5 ADA) before using market actions.
                </div>
              )}
              {w.warnings.map((m) => (
                <div key={m} className="menu-section warn small">{m}</div>
              ))}
              <div className="menu-section row gap">
                <button type="button" className="btn small" onClick={() => w.refresh()}>Refresh</button>
                <button type="button" className="btn small ghost" onClick={() => { w.disconnect(); setOpen(false); }}>
                  Disconnect
                </button>
              </div>
            </>
          ) : w.installed.length === 0 ? (
            <div className="menu-section small">
              No CIP-30 wallet found in this browser. Install one (for example Lace, Eternl or Typhon), set it to {NETWORK}, then reload.
            </div>
          ) : (
            <>
              <div className="menu-section muted small">Choose a wallet ({NETWORK})</div>
              {w.installed.map((iw) => (
                <button
                  key={iw.id}
                  type="button"
                  className="menu-item"
                  onClick={async () => {
                    setOpen(false);
                    await w.connect(iw.id);
                  }}
                >
                  {iw.icon && <img src={iw.icon} alt="" className="wallet-icon" />}
                  {iw.name}
                </button>
              ))}
            </>
          )}
          {w.error && <div className="menu-section err small">{w.error}</div>}
        </div>
      )}
    </div>
  );
}
