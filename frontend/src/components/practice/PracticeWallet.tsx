// Practice mode's wallets, in place of the connected wallet while practice is
// on: every action signs with the acting practice wallet (useActor), so the
// header shows that one, never the connected wallet's balances. A
// counterparty is a second throwaway wallet on the same ledger: trading
// against one's own orders needs one. The practice keeper's wallet is listed
// too, but cannot be chosen: it signs only the keeper's passes (spec §10,
// PM11).

import { useEffect, useId, useRef, useState } from "react";

import { useClient } from "../../data/ClientContext";
import { VerdictError } from "../../data/client";
import type { PracticeAccount } from "../../data/practice";
import { addressParts, formatAda, formatCollateral, shortAddress } from "../../lib/format";
import { useQuery } from "../../lib/hooks";
import "../../practice.css";

/** "Wallet 1", "Wallet 2", in the order the session made them. */
const nameOf = (accounts: readonly PracticeAccount[], a: PracticeAccount) => `Wallet ${accounts.indexOf(a) + 1}`;

/** The session's wallets with their test ADA and tUSD, the acting one chosen, and a way to add a counterparty. */
export function PracticeWallets({ compact = false }: { compact?: boolean }) {
  const { client, version, practice, practiceAccount, actAs, invalidate } = useClient();
  const accounts = practice?.accounts ?? [];
  const balances = useQuery(
    () => Promise.all(accounts.map((a) => client.balancesOf(a.ctx))),
    [client, version, accounts.length],
  );
  const keeperAddress = practice?.keeper.address ?? null;
  const keeperFunds = useQuery(
    () => (keeperAddress ? client.balancesOf(keeperAddress) : Promise.resolve(null)),
    [client, version, keeperAddress],
  );
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const groupId = useId();
  if (!practice || !practiceAccount) return null;
  const kb = keeperFunds.data;

  const add = async () => {
    setAdding(true);
    setError(null);
    try {
      await practice.newAccount();
      invalidate();
    } catch (e) {
      setError(e instanceof VerdictError || e instanceof Error ? e.message : String(e));
    } finally {
      setAdding(false);
    }
  };

  return (
    <div className={`practice-wallets${compact ? " compact" : ""}`}>
      <p className="label" id={groupId}>
        Acting as
      </p>
      <ul className="practice-accounts" aria-labelledby={groupId}>
        {accounts.map((a, i) => {
          const on = a === practiceAccount;
          const b = balances.data?.[i];
          return (
            <li key={a.ctx.address}>
              <button
                type="button"
                aria-pressed={on}
                className={`practice-account${on ? " active" : ""}`}
                onClick={() => !on && actAs(a)}
              >
                <span className="practice-account-name">
                  {nameOf(accounts, a)}
                  {i > 0 && <span className="muted"> · counterparty</span>}
                </span>
                <span className="mono small practice-account-addr" title={a.ctx.address}>
                  {shortAddress(a.ctx.address)}
                </span>
                <span className="mono small practice-account-funds">
                  {b ? `${formatAda(b.lovelace)} · ${formatCollateral(b.collateral)}` : balances.error ? "balance not read" : "…"}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {keeperAddress && (
        <div className="practice-keeper-wallet">
          <span className="practice-account-name">The practice keeper</span>
          <span className="mono small practice-account-addr" title={keeperAddress}>
            {shortAddress(keeperAddress)}
          </span>
          <span className="mono small practice-account-funds">
            {kb ? formatAda(kb.lovelace) : keeperFunds.error ? "balance not read" : "…"}
          </span>
          {!compact && <span className="small muted practice-keeper-wallet-note">Signs only the keeper's passes; actions cannot use it.</span>}
        </div>
      )}
      <button type="button" className="btn small" onClick={() => void add()} disabled={adding}>
        {adding ? "Adding…" : "Add a counterparty"}
      </button>
      {error && (
        <p className="err small" role="alert">
          {error}
        </p>
      )}
      <p className="muted small">
        Throwaway wallets with test ADA and tUSD that exist only in this tab. Actions sign with the wallet chosen here, never
        with a connected wallet.
      </p>
    </div>
  );
}

/** The header's wallet button while practice is on: the acting practice wallet, and the switcher in its menu. */
export function PracticeWalletButton() {
  const { practice, practiceAccount } = useClient();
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

  if (!practice || !practiceAccount) return null;
  const { tail } = addressParts(practiceAccount.ctx.address);
  const name = nameOf(practice.accounts, practiceAccount);
  return (
    <div className="wallet connected practice-wallet" ref={ref}>
      <button
        ref={button}
        type="button"
        className="btn"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`Practice wallet: ${name}, ${practiceAccount.ctx.address}`}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="practice-wallet-mark" aria-hidden="true">
          Practice
        </span>
        <span className="wallet-label">
          <span className="wallet-tail">…{tail}</span>
        </span>
      </button>
      {open && (
        <div className="menu" id={menuId} role="region" aria-label="Practice wallets">
          <div className="menu-section">
            <PracticeWallets compact />
          </div>
        </div>
      )}
    </div>
  );
}
