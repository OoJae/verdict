// #/practice: turns practice mode on (the landing page links here) and shows
// what it holds: the market list of the practice ledger, a form to open a
// practice market, the session's wallets and its activity. Every other page
// works in practice too, through the practice client, until Leave.

import { useEffect, useMemo, useState } from "react";

import { isUnverified, sortMarkets } from "../../data/checks";
import { useClient } from "../../data/ClientContext";
import { phaseOf } from "../../data/phase";
import { useNow, useQuery } from "../../lib/hooks";
import { MarketRow } from "../../pages/Markets";
import { LoadState } from "../LoadState";
import "../../practice.css";
import { usePracticeEntry } from "./entry";
import { PracticeActivity } from "./PracticeActivity";
import { PracticeCreate } from "./PracticeCreate";
import { PracticeWallets } from "./PracticeWallet";
import { utcMinute } from "./time";

function PracticeMarkets() {
  const { client, version } = useClient();
  const now = useNow(1000);
  const q = useQuery(() => client.listMarkets(), [client, version], 0);
  const [all, setAll] = useState(false);
  const hidden = useMemo(() => (q.data ?? []).filter(isUnverified).length, [q.data]);
  const rows = useMemo(
    () => sortMarkets((q.data ?? []).filter((m) => all || !isUnverified(m)), now).map((m) => ({ m, info: phaseOf(m.datum, now) })),
    [q.data, now, all],
  );
  return (
    <section className="practice-markets" aria-labelledby="practice-markets-title">
      <div className="practice-section-head">
        <h2 id="practice-markets-title">Markets in the practice ledger</h2>
        {hidden > 0 && (
          <label className="check-row small muted">
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
            Show unverified markets ({hidden})
          </label>
        )}
      </div>
      {q.data === undefined ? (
        <LoadState q={q} label="Reading the practice ledger…" />
      ) : rows.length === 0 ? (
        <p className="empty">No markets yet. Open one with the form above.</p>
      ) : (
        <>
          <div className="docket-head" aria-hidden="true">
            <span className="label">Phase</span>
            <span className="label">Question</span>
            <span className="label">Implied YES</span>
            <span className="label">Open sets</span>
            <span className="label">Collateral</span>
          </div>
          <ul className="docket market-list">
            {rows.map(({ m, info }, i) => (
              <li key={m.datum.marketId}>
                <MarketRow m={m} info={info} now={now} index={i} />
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

export function PracticePage() {
  const { practice, busy, error, enter } = usePracticeEntry();
  // Opening this page turns practice on, once; Reset and Leave are in the banner.
  useEffect(() => {
    if (!practice) void enter();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <section className="practice-page">
      <div className="page-head">
        <div>
          <span className="eyebrow">{practice ? `Practice · copy of preprod at ${utcMinute(practice.snapshot.tip.time)}` : "Practice"}</span>
          <h1>Practice</h1>
          <p className="lede">
            The whole app on a private copy of preprod, held in this tab. A throwaway wallet gets test ADA and tUSD that
            exist only here. The same code builds every transaction and the same compiled validators check it, and nothing
            reaches a network. The clock moves only when you move it.
          </p>
        </div>
      </div>

      {!practice &&
        (error ? (
          <div className="card err stack tight" role="alert">
            <p>{error}</p>
            <div>
              <button type="button" className="btn small" onClick={() => void enter()} disabled={busy}>
                Try again
              </button>
            </div>
          </div>
        ) : (
          <div className="card practice-opening" role="status" aria-busy={busy}>
            <span className="practice-opening-bar" aria-hidden="true" />
            <p>Opening the practice ledger: loading the snapshot and the validators, then funding a throwaway wallet.</p>
          </div>
        ))}

      {practice && (
        <>
          <div className="practice-grid">
            <PracticeCreate />
            <div className="stack">
              <div className="card">
                <h2>Wallets</h2>
                <PracticeWallets />
              </div>
              <PracticeActivity />
            </div>
          </div>
          <PracticeMarkets />
        </>
      )}
    </section>
  );
}
