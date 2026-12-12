// Every transaction the practice ledger applied since practice started, the
// newest at the top, with the practice time it landed at and its CIP-20
// message; and what the practice keeper did and found (spec §10, PM8), each
// action with its practice transaction, worded as the hosted keeper's run
// summary words it.

import { useClient } from "../../data/ClientContext";
import { shortHex } from "../../lib/format";
import "../../practice.css";
import { actionWords, activityRows } from "./keeperView";
import { utcSecond } from "./time";

export function PracticeActivity() {
  const { practice, version } = useClient();
  if (!practice) return null;
  // Read on every render: `version` moves after each transaction and each keeper pass, which renders this again.
  void version;
  const rows = activityRows(practice.ledger.history(), practice.keeper.actions);
  return (
    <div className="card practice-activity" aria-labelledby="practice-activity-title">
      <h2 id="practice-activity-title">Activity on the practice ledger</h2>
      {rows.length === 0 ? (
        <p className="muted small">Nothing yet.</p>
      ) : (
        <ol className="practice-txs">
          {rows.map((r) => {
            const k = r.keeper;
            const words = k ? actionWords(k.event) : null;
            return (
              <li key={r.key} className={k ? "practice-keeper-row" : undefined}>
                <div className="practice-tx-head">
                  <span className="mono small">{utcSecond(r.time)}</span>
                  {r.hash ? (
                    <span className="mono small muted" title={r.hash}>
                      {shortHex(r.hash, 8, 6)}
                    </span>
                  ) : (
                    <span className="small muted">no transaction</span>
                  )}
                </div>
                {k && words && (
                  <p className="small practice-tx-lines">
                    <span className="practice-keeper-job">Keeper · {k.job}</span>
                    {k.event.target && (
                      <span className="mono muted" title={k.event.target}>
                        {" "}
                        {shortHex(k.event.target, 8, 4)}
                      </span>
                    )}
                    {": "}
                    {words.flag && <strong className={`practice-keeper-flag ${k.event.level ?? ""}`}>{words.flag}: </strong>}
                    {words.text}
                  </p>
                )}
                {r.lines && r.lines.length > 0 ? (
                  <p className={`small practice-tx-lines${k ? " muted" : ""}`}>{r.lines.join(" ")}</p>
                ) : (
                  !k && <p className="small muted practice-tx-lines">No message.</p>
                )}
              </li>
            );
          })}
        </ol>
      )}
      <p className="muted small">
        Applied to the practice ledger in this tab, not on chain. Nothing here has an explorer page. Rows marked Keeper are the
        practice keeper's: the hosted keeper's pass, run here as the clock moves.
      </p>
    </div>
  );
}
