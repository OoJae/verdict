// Transaction results and errors, shown bottom-right. A submitted transaction
// stays up until it is in a block, so nobody takes the wait for a failure.
// When it lands, the seal stamps onto its notice: the app's one celebratory
// moment (a simulated demo transaction is done at once, and stamps at once;
// so is one practice mode applied to its private ledger, with no explorer link).

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useClient } from "../data/ClientContext";
import { NETWORK } from "../env";
import { ADA_FAUCET_URL, TUSD_FAUCET_HREF, faucetHints } from "../lib/faucet";
import { shortHex, txUrl } from "../lib/format";
import { Mark } from "./Mark";

/** Links to the faucets an error message calls for (test networks only). */
function FaucetLinks({ detail }: { detail: string }) {
  if (NETWORK === "mainnet") return null;
  const h = faucetHints(detail);
  if (!h.ada && !h.tusd) return null;
  return (
    <div className="notice-detail">
      {h.ada && (
        <a href={ADA_FAUCET_URL} target="_blank" rel="noreferrer">
          Get test ADA from the Cardano testnet faucet
        </a>
      )}
      {h.ada && h.tusd && " · "}
      {h.tusd && <a href={TUSD_FAUCET_HREF}>Get tUSD from the faucet on the Protocol page</a>}
    </div>
  );
}

export interface Notice {
  id: number;
  kind: "success" | "error" | "info";
  title: string;
  detail?: string;
  txHash?: string;
  simulated?: boolean;
  /** Applied to practice mode's ledger in this tab: never on chain. Set by the provider while practice is on. */
  practice?: boolean;
  /** Submitted, not yet seen in a block. */
  pending?: boolean;
  /** Seen in a block. */
  confirmed?: boolean;
}

/** How long to wait for a block before saying so (ChainClient stops polling at 5 min). */
const PENDING_MS = 5 * 60_000 + 15_000;

interface NoticeApi {
  notify: (n: Omit<Notice, "id" | "pending" | "confirmed">) => void;
}

const Ctx = createContext<NoticeApi | null>(null);
let seq = 0;

export function NoticeProvider({ children }: { children: ReactNode }) {
  const { settled, client } = useClient();
  const practiceRef = useRef(false);
  practiceRef.current = client.mode === "practice";
  const [items, setItems] = useState<Notice[]>([]);
  const dismiss = useCallback((id: number) => setItems((xs) => xs.filter((x) => x.id !== id)), []);
  const notify = useCallback(
    (given: Omit<Notice, "id" | "pending" | "confirmed">) => {
      const id = ++seq;
      const n = given.txHash !== undefined && practiceRef.current ? { ...given, practice: true } : given;
      const pending = n.kind === "success" && n.txHash !== undefined && !n.simulated && !n.practice;
      setItems((xs) => [...xs.slice(-3), { ...n, id, pending }]);
      if (pending) {
        setTimeout(
          () =>
            setItems((xs) =>
              xs.map((x) =>
                x.id === id && x.pending
                  ? { ...x, pending: false, kind: "info", detail: "Not seen in a block after 5 minutes. Check it on Cardanoscan before trying again." }
                  : x,
              ),
            ),
          PENDING_MS,
        );
      } else setTimeout(() => dismiss(id), n.kind === "error" ? 12_000 : 8_000);
    },
    [dismiss],
  );
  useEffect(() => {
    const landed = items.filter((x) => x.pending && x.txHash && settled.has(x.txHash));
    if (landed.length === 0) return;
    const ids = new Set(landed.map((x) => x.id));
    setItems((xs) => xs.map((x) => (ids.has(x.id) ? { ...x, pending: false, confirmed: true, detail: "Confirmed in a block." } : x)));
    for (const id of ids) setTimeout(() => dismiss(id), 8_000);
  }, [items, settled, dismiss]);
  const api = useMemo(() => ({ notify }), [notify]);
  return (
    <Ctx.Provider value={api}>
      {children}
      <div className="notices" aria-live="polite">
        {items.map((n) => (
          <div key={n.id} className={`notice notice-${n.kind}${sealed(n) ? " sealed" : ""}`}>
            {sealed(n) && <Mark size={34} className="notice-seal" />}
            <div className="notice-title">
              <strong>{n.title}</strong>
              <button type="button" className="icon-btn" onClick={() => dismiss(n.id)} aria-label="Dismiss">
                ×
              </button>
            </div>
            {n.pending && <div className="notice-detail">Submitted. Waiting for a block, usually a minute or so…</div>}
            {n.detail && <div className="notice-detail">{n.detail}</div>}
            {n.detail && n.kind === "error" && <FaucetLinks detail={n.detail} />}
            {n.txHash &&
              (n.practice ? (
                <div className="notice-detail">
                  Applied to the practice ledger (not on chain). Tx <span className="mono">{shortHex(n.txHash)}</span>
                </div>
              ) : n.simulated ? (
                <div className="notice-detail">
                  Simulated tx <span className="mono">{shortHex(n.txHash)}</span> (demo data, not on chain)
                </div>
              ) : (
                <a className="notice-detail" href={txUrl(NETWORK, n.txHash)} target="_blank" rel="noreferrer">
                  <span className="mono">{shortHex(n.txHash)}</span> on Cardanoscan
                </a>
              ))}
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

/** A transaction that is done: confirmed in a block, simulated on demo data, or applied to the practice ledger. */
function sealed(n: Notice): boolean {
  return n.kind === "success" && !n.pending && n.txHash !== undefined && (n.confirmed === true || n.simulated === true || n.practice === true);
}

export function useNotices(): NoticeApi {
  const v = useContext(Ctx);
  if (!v) throw new Error("useNotices outside NoticeProvider");
  return v;
}
