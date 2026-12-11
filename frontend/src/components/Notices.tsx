// Transaction results and errors, shown bottom-right.

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { NETWORK } from "../env";
import { shortHex, txUrl } from "../lib/format";

export interface Notice {
  id: number;
  kind: "success" | "error" | "info";
  title: string;
  detail?: string;
  txHash?: string;
  simulated?: boolean;
}

interface NoticeApi {
  notify: (n: Omit<Notice, "id">) => void;
}

const Ctx = createContext<NoticeApi | null>(null);
let seq = 0;

export function NoticeProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Notice[]>([]);
  const dismiss = useCallback((id: number) => setItems((xs) => xs.filter((x) => x.id !== id)), []);
  const notify = useCallback(
    (n: Omit<Notice, "id">) => {
      const id = ++seq;
      setItems((xs) => [...xs.slice(-3), { ...n, id }]);
      setTimeout(() => dismiss(id), n.kind === "error" ? 12_000 : 8_000);
    },
    [dismiss],
  );
  const api = useMemo(() => ({ notify }), [notify]);
  return (
    <Ctx.Provider value={api}>
      {children}
      <div className="notices" aria-live="polite">
        {items.map((n) => (
          <div key={n.id} className={`notice notice-${n.kind}`}>
            <div className="notice-title">
              <strong>{n.title}</strong>
              <button type="button" className="icon-btn" onClick={() => dismiss(n.id)} aria-label="Dismiss">
                ×
              </button>
            </div>
            {n.detail && <div className="notice-detail">{n.detail}</div>}
            {n.txHash &&
              (n.simulated ? (
                <div className="notice-detail mono">Simulated tx {shortHex(n.txHash)} (demo data, not on chain)</div>
              ) : (
                <a className="notice-detail mono" href={txUrl(NETWORK, n.txHash)} target="_blank" rel="noreferrer">
                  {shortHex(n.txHash)} on Cardanoscan
                </a>
              ))}
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

export function useNotices(): NoticeApi {
  const v = useContext(Ctx);
  if (!v) throw new Error("useNotices outside NoticeProvider");
  return v;
}
