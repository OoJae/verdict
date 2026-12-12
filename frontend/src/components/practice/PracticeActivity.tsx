// Every transaction the practice ledger applied since practice started, newest
// first, with the practice time it landed at and its CIP-20 message.

import { useClient } from "../../data/ClientContext";
import { shortHex } from "../../lib/format";
import "../../practice.css";
import { utcSecond } from "./time";

export function PracticeActivity() {
  const { practice, version } = useClient();
  if (!practice) return null;
  // Read on every render: `version` moves after each transaction, which renders this again.
  void version;
  const txs = [...practice.ledger.history()].reverse();
  return (
    <div className="card practice-activity" aria-labelledby="practice-activity-title">
      <h2 id="practice-activity-title">Activity on the practice ledger</h2>
      {txs.length === 0 ? (
        <p className="muted small">Nothing yet.</p>
      ) : (
        <ol className="practice-txs">
          {txs.map((t) => (
            <li key={t.hash}>
              <div className="practice-tx-head">
                <span className="mono small">{utcSecond(t.time)}</span>
                <span className="mono small muted" title={t.hash}>
                  {shortHex(t.hash, 8, 6)}
                </span>
              </div>
              {t.lines && t.lines.length > 0 ? (
                <p className="small practice-tx-lines">{t.lines.join(" ")}</p>
              ) : (
                <p className="small muted practice-tx-lines">No message.</p>
              )}
            </li>
          ))}
        </ol>
      )}
      <p className="muted small">Applied to the practice ledger in this tab, not on chain. Nothing here has an explorer page.</p>
    </div>
  );
}
