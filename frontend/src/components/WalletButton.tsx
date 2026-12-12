import { useEffect, useId, useRef, useState } from "react";
import { useClient } from "../data/ClientContext";
import { PracticeWalletButton } from "./practice/PracticeWallet";
import { DATA_MODE, NETWORK } from "../env";
import { ADA_FAUCET_URL } from "../lib/faucet";
import { addressParts, formatAda } from "../lib/format";
import { useWallet } from "../wallet/WalletContext";

/**
 * What a wallet with no collateral set means here: nothing to change. The
 * app's transaction builder puts up one of the wallet's UTxOs itself (see
 * ChainClient's `send`). The page banner and the wallet menu both say this.
 */
export const NO_COLLATERAL_NOTE =
  "Your wallet has no collateral set, so one of its UTxOs is put up as collateral for script transactions. It is " +
  "returned unless a script fails, and every transaction is checked against the scripts before you sign.";

/**
 * Connect wallet, or the connected wallet's menu. The header holds one; a
 * page may hold another (`place="page"`: the Portfolio with no wallet), whose
 * menu opens from its left edge instead of its right.
 */
export function WalletButton({ place = "header" }: { place?: "header" | "page" }) {
  const w = useWallet();
  const { practice } = useClient();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    // Focus leaving the menu (Tab past its last item) closes it.
    const onFocus = (e: FocusEvent) => {
      if (ref.current && e.target instanceof Node && !ref.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    document.addEventListener("focusin", onFocus);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("focusin", onFocus);
    };
  }, [open]);

  const toggle = () => {
    if (!open) w.refreshInstalled();
    setOpen((o) => !o);
  };

  // Practice mode acts as its own throwaway wallets, never the connected one.
  if (practice) return <PracticeWalletButton />;

  return (
    <div className={`wallet ${w.status}${place === "page" ? " wallet-page" : ""}`} ref={ref}>
      <button
        ref={button}
        type="button"
        className={`btn ${w.status === "connected" ? (w.wrongNetwork ? "danger" : "") : "primary"}`}
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={toggle}
      >
        {w.status === "connecting" && "Connecting…"}
        {w.status === "disconnected" && "Connect wallet"}
        {w.status === "connected" && (
          <>
            {w.walletIcon && <img src={w.walletIcon} alt="" className="wallet-icon" />}
            <span className="wallet-label">{w.wrongNetwork ? "Wrong network" : <AddressLabel address={w.address ?? ""} />}</span>
          </>
        )}
      </button>
      {open && (
        <div className="menu" id={menuId} role="region" aria-label="Wallet">
          {w.status === "connected" ? (
            <ConnectedMenu w={w} onDisconnect={() => setOpen(false)} />
          ) : w.installed.length === 0 ? (
            <div className="menu-section small">
              No CIP-30 wallet found in this browser. Install one (for example Lace, Eternl or Typhon), set it to {NETWORK}, then reload.
            </div>
          ) : (
            <>
              <div className="menu-section label">Choose a wallet ({NETWORK})</div>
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

/** The menu of a connected wallet: which wallet, what needs doing, refresh and disconnect. */
export function ConnectedMenu({ w, onDisconnect }: { w: ReturnType<typeof useWallet>; onDisconnect: () => void }) {
  const noAda = w.status === "connected" && !w.wrongNetwork && w.lovelace === 0n && NETWORK !== "mainnet" && DATA_MODE === "chain";
  return (
    <>
      <div className="menu-section">
        <div className="label">{w.walletName}</div>
        <div className="mono small break">{w.address}</div>
        {w.lovelace !== null && <div>{formatAda(w.lovelace)}</div>}
      </div>
      {w.wrongNetwork && (
        <div className="menu-section err small">
          The wallet is on {w.networkId === 1 ? "mainnet" : `network id ${w.networkId}`}. Switch it to {NETWORK} and reconnect.
        </div>
      )}
      {noAda && (
        <div className="menu-section warn small">
          This wallet has no ADA, which pays the network fee of every transaction.{" "}
          <a href={ADA_FAUCET_URL} target="_blank" rel="noreferrer">
            Get test ADA from the Cardano testnet faucet
          </a>
          , then refresh.
        </div>
      )}
      {w.hasCollateral === false && !w.wrongNetwork && DATA_MODE === "chain" && (
        <div className="menu-section muted small">{NO_COLLATERAL_NOTE}</div>
      )}
      {w.warnings.map((m) => (
        <div key={m} className="menu-section warn small">{m}</div>
      ))}
      <div className="menu-section row gap">
        <button type="button" className="btn small" onClick={() => w.refresh()}>Refresh</button>
        <button type="button" className="btn small ghost" onClick={() => { w.disconnect(); onDisconnect(); }}>
          Disconnect
        </button>
      </div>
    </>
  );
}

/**
 * The connected address, cut short. On a phone under 500 px wide the head is
 * hidden from sight (screen readers still read it): every address on the
 * network starts the same way ("addr_test1q…"), so the tail is the part worth
 * the room.
 */
function AddressLabel({ address }: { address: string }) {
  const { head, tail } = addressParts(address);
  if (!tail) return <>{head}</>;
  return (
    <>
      <span className="wallet-head">{head}</span>
      <span className="wallet-tail">…{tail}</span>
    </>
  );
}
