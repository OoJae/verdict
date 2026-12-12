// The Attacks page's Live tab: the attack report's attacks put to the live
// deployment. By default it shows the committed run (reports/live-attacks/,
// written by `just live-attacks`) and its proof; a visitor can run the
// attacks again against preprod through the app's provider, or, in practice
// mode, on the practice ledger. Each attack is one change to an honest
// transaction (its twin), and both are only evaluated: nothing is signed or
// submitted. The runner loads on the first run (data/attacks-live/run.ts).

import { useState } from "react";

import type { AttackReport, Rejection } from "../../data/attacks";
import { type ComparedRow, compareWithReport, type LiveAttackRun, loadLiveAttacks, parseLiveReport, parseProof, type ProofCase } from "../../data/attacks-live";
import { useClient } from "../../data/ClientContext";
import { NETWORK } from "../../env";
import { shortHex } from "../../lib/format";
import { href } from "../../lib/router";
import { useProvider } from "../../provider/ProviderContext";
import "../../practice.css";
import { utcSecond } from "./time";

// reports/live-attacks/<network>.json and <network>.proof.json, bundled at build time.
const files = import.meta.glob<unknown>("../../../../reports/live-attacks/*.json", { eager: true, import: "default" });
export const committed = parseLiveReport(files[`../../../../reports/live-attacks/${NETWORK}.json`]);
export const proof = parseProof(files[`../../../../reports/live-attacks/${NETWORK}.proof.json`]);

/** A time as the reports state it, or the text as given when it is not one. */
function when(t: string | number | undefined): string {
  if (t === undefined || t === "") return "—";
  const ms = typeof t === "number" ? t : Date.parse(t);
  return Number.isFinite(ms) ? utcSecond(ms) : String(t);
}

/** A time in a narrow cell: the date and the time each kept on one line. */
function WhenCell({ t }: { t: string | number | undefined }) {
  const s = when(t);
  const i = s.indexOf(" ");
  if (i < 0) return <span>{s}</span>;
  return (
    <span>
      <span className="live-nowrap">{s.slice(0, i)}</span> <span className="live-nowrap">{s.slice(i + 1)}</span>
    </span>
  );
}

const scripts = (xs: readonly string[]) => (xs.length ? xs.join("; ") : "—");

/** The verdict in words: refused, accepted, inconclusive, skipped, or not built (an error while building). */
export function verdictOf(r: ComparedRow["row"]): string {
  if (r.skipped) return "skipped";
  if (r.error && !r.verdict) return "not built";
  return r.verdict ?? "not built";
}

/** The honest twin in words. */
export function twinOf(r: ComparedRow["row"]): string {
  const c = r.control;
  if (!c) return "—";
  if (c.verdict === "accepted") return "accepted";
  if (c.verdict === "refused") return `refused by ${scripts(c.refusedBy)}`;
  return `not judged${c.reason ? `: ${c.reason}` : ""}`;
}

/** Why a row was skipped or not judged. */
export function reasonOf(r: ComparedRow["row"]): string {
  return r.skipped ?? r.reason ?? r.error ?? (r.control?.verdict === "inconclusive" ? r.control.reason : undefined) ?? "—";
}

function Agreement({ a }: { a: ComparedRow["agreement"] }) {
  return <span className={`live-agree live-agree-${a}`}>{a}</span>;
}

function MarketLink({ id }: { id: string }) {
  if (!/^[0-9a-f]{64}$/.test(id)) return <span className="muted">—</span>;
  return (
    <a href={href.market(id)} className="mono" title={id}>
      {id.slice(0, 8)}
    </a>
  );
}

function LiveTable({ rows, at, onShow }: { rows: ComparedRow[]; at: string | number; onShow: (r: Rejection) => void }) {
  return (
    <div className="table-wrap" role="region" aria-label="Live attack results" tabIndex={0}>
      <table className="table live-table" role="table">
        <thead role="rowgroup">
          <tr role="row">
            <th role="columnheader">Attack</th>
            <th role="columnheader">Rules</th>
            <th role="columnheader">Market</th>
            <th role="columnheader">Honest twin</th>
            <th role="columnheader">Changes</th>
            <th role="columnheader">Verdict</th>
            <th role="columnheader">Refused by</th>
            <th role="columnheader">Report recorded</th>
            <th role="columnheader">Agreement</th>
            <th role="columnheader">Reason</th>
            <th role="columnheader">Evaluated</th>
          </tr>
        </thead>
        <tbody role="rowgroup">
          {rows.map(({ row, recorded, agreement }, i) => (
            <tr key={`${row.attack}-${row.marketId}-${i}`} role="row">
              <td role="cell" data-label="Attack" className="live-attack">
                <span className="mono">{row.attack}</span> {row.title}
              </td>
              <td role="cell" data-label="Rules" className="mono">
                {row.rules.join(", ") || "—"}
              </td>
              <td role="cell" data-label="Market">
                <MarketLink id={row.marketId} />
              </td>
              <td role="cell" data-label="Honest twin">{twinOf(row)}</td>
              <td role="cell" data-label="Changes" className="mono small">
                {row.changed?.join(", ") || "—"}
              </td>
              <td role="cell" data-label="Verdict">{verdictOf(row)}</td>
              <td role="cell" data-label="Refused by" className="mono small">
                {scripts(row.refusedBy)}
              </td>
              <td role="cell" data-label="Report recorded" className="mono small">
                {recorded ? (
                  <button type="button" className="link-btn" onClick={() => onShow(recorded)} title="Show this row of the attack report">
                    {scripts(recorded.rejectedBy)}
                  </button>
                ) : (
                  scripts(row.recorded)
                )}
              </td>
              <td role="cell" data-label="Agreement">
                <Agreement a={agreement} />
              </td>
              <td role="cell" data-label="Reason" className="small live-reason">
                {reasonOf(row)}
              </td>
              <td role="cell" data-label="Evaluated" className="mono small">
                <WhenCell t={(row as { at?: string }).at ?? at} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ProofCaseView({ c }: { c: ProofCase }) {
  const tx = (t: ProofCase["control"], label: string) => (
    <tr role="row">
      <th scope="row" role="rowheader">
        {label}
      </th>
      <td role="cell" data-label="Tx" className="mono small" title={t.txHash}>
        {shortHex(t.txHash, 8, 6)}
      </td>
      <td role="cell" data-label="Practice ledger" className="mono small">
        {t.practice.refusedBy.length ? `refused by ${scripts(t.practice.refusedBy)}` : "accepted"}
      </td>
      <td role="cell" data-label="Chain" className="mono small">
        {t.chain.refusedBy.length ? `refused by ${scripts(t.chain.refusedBy)}` : "accepted"}
      </td>
    </tr>
  );
  return (
    <li className="proof-case">
      <h4>
        <span className="mono">{c.attack}</span> {c.title}
      </h4>
      <p className="small muted">
        Market <MarketLink id={c.marketId} /> · changes <span className="mono">{c.changed.join(", ") || "—"}</span>
      </p>
      <div className="table-wrap">
        <table className="table proof-table" role="table">
          <thead role="rowgroup">
            <tr role="row">
              <th role="columnheader">
                <span className="sr-only">Transaction</span>
              </th>
              <th role="columnheader">Tx</th>
              <th role="columnheader">Practice ledger</th>
              <th role="columnheader">Chain</th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {tx(c.control, "Honest twin")}
            {tx(c, "Attack")}
          </tbody>
        </table>
      </div>
    </li>
  );
}

export function LiveAttacks({ report, onShowRecorded }: { report: AttackReport; onShowRecorded: (r: Rejection) => void }) {
  const { provider, choice } = useProvider();
  const { practice } = useClient();
  const [ownRun, setRun] = useState<LiveAttackRun | null>(null);
  const [running, setRunning] = useState<"chain" | "practice" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(false);

  const go = async (where: "chain" | "practice") => {
    setRunning(where);
    setError(null);
    try {
      const m = await loadLiveAttacks();
      const r = where === "practice" && practice ? await m.runPracticeAttacks(practice, { all }) : await m.runAppChainAttacks({ provider, choice, all });
      setRun(r);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(null);
    }
  };

  // A run on the practice ledger stops showing once practice mode is left.
  const run = ownRun?.where === "practice" && !practice ? null : ownRun;
  const rows = run ? compareWithReport(run.rows, report) : committed ? compareWithReport(committed.results, report) : [];
  const count = (a: ComparedRow["agreement"]) => rows.filter((r) => r.agreement === a).length;
  const evaluator = run ? run.evaluator : (committed?.evaluator ?? "");
  const at = run ? run.at : (committed?.at ?? "");

  return (
    <div className="live-attacks">
      <div className="card">
        <h2>Live checks against {run?.where === "practice" ? "the practice ledger" : NETWORK}</h2>
        <p className="live-promise">
          <strong>Nothing is signed or submitted.</strong> An attack counts only when its honest twin was accepted.
        </p>
        <p className="muted small">
          Each attack of the table below is built against a real market as it is now, as one change to an honest transaction
          built in the same state (its twin). Both go to a script evaluator, the twin before the attack, which answers which script
          refused each. The result matches the attack report only when exactly the scripts the report recorded refused it.
        </p>
        <dl className="kv live-meta">
          <div>
            <dt>Showing</dt>
            <dd>{run ? (run.where === "practice" ? "your run on the practice ledger" : "your run, just now") : "the committed run"}</dd>
          </div>
          <div>
            <dt>Evaluated by</dt>
            <dd>{evaluator || "—"}</dd>
          </div>
          <div>
            <dt>At</dt>
            <dd className="mono">{when(at)}</dd>
          </div>
          {rows.length > 0 && (
            <div>
              <dt>Agreement</dt>
              <dd className="mono">
                {count("agrees")} agree · {count("differs")} differ · {count("open")} open
              </dd>
            </div>
          )}
        </dl>
        {!run && committed?.note && <p className="muted small">{committed.note}</p>}

        <div className="live-run">
          <button type="button" className="btn" onClick={() => void go("chain")} disabled={running !== null}>
            {running === "chain" ? "Running against preprod…" : "Run against preprod"}
          </button>
          {practice && (
            <button type="button" className="btn" onClick={() => void go("practice")} disabled={running !== null}>
              {running === "practice" ? "Running on the practice ledger…" : "Run on the practice ledger"}
            </button>
          )}
          <label className="check-row small">
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} disabled={running !== null} />
            Every market each attack applies to (default: one market per attack)
          </label>
          {run && (
            <button type="button" className="btn ghost small" onClick={() => setRun(null)} disabled={running !== null}>
              Show the committed run
            </button>
          )}
        </div>
        <p className="muted small">
          A run against preprod reads the live markets through this site's chain provider and makes two evaluations per
          attack.
        </p>
        <div aria-live="polite">
          {running && <p className="small">Building the attacks and their twins, then asking the evaluator…</p>}
          {error && <p className="err small">{error}</p>}
        </div>
      </div>

      <div className="card section-gap">
        <h2>Results</h2>
        {rows.length === 0 ? (
          <p className="empty">This build has no committed live run. Run `just live-attacks` and rebuild.</p>
        ) : (
          <LiveTable rows={rows} at={at} onShow={onShowRecorded} />
        )}
      </div>

      {proof && (
        <div className="card section-gap">
          <h2>Proof: the practice ledger and the chain agree</h2>
          <p className="muted small">
            {proof.note} Snapshot block <span className="mono">{proof.snapshot.block}</span> ({when(proof.snapshot.time)}),
            evaluated by {proof.evaluator} at <span className="mono">{when(proof.at)}</span>.
          </p>
          <ul className="proof-cases">
            {proof.cases.map((c) => (
              <ProofCaseView key={`${c.attack}-${c.txHash}`} c={c} />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
