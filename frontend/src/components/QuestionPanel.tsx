// The market's question document, checked against its on-chain question_hash
// in the browser, and for ADA/USD questions a re-check of the resolution:
// both sources fetched now, the document's rule applied, next to what the
// chain says and the evidence the resolution steps carried.

import { useEffect, useState } from "react";
import { adaUsdTerms, questionText } from "verdict-off-chain";
import { sha256Hex } from "../data/chain/questions";
import { useClient } from "../data/ClientContext";
import {
  chainOutcomeOf,
  checkResolution,
  krakenCovers,
  pickEvidence,
  type ResolutionCheck,
  type SourceCheck,
} from "../data/resolution";
import type { Evidence, EvidenceSet, Market } from "../data/types";
import { formatDateTime, shortHex, txUrl } from "../lib/format";
import { clockNow } from "../lib/hooks";
import { NETWORK } from "../env";
import { Copy } from "./Copy";

const MIN = 60_000;

type HashState = "checking" | "match" | "mismatch";

function useHashCheck(m: Market): HashState | null {
  const [state, setState] = useState<HashState | null>(null);
  const q = m.question;
  const want = m.datum.questionHash;
  useEffect(() => {
    if (!q) return setState(null);
    let live = true;
    setState("checking");
    sha256Hex(questionText(q)).then((h) => live && setState(h === want ? "match" : "mismatch"));
    return () => {
      live = false;
    };
  }, [q, want]);
  return state;
}

const fmtClose = (v: number | null | undefined) => (v === null ? "none" : v === undefined ? "—" : v.toString());

const ACTION_LABEL: Record<string, string> = {
  propose: "Resolver's proposal",
  veto: "Guardian's veto",
  decide: "Guardian's decision",
  stage: "Stage record",
};

// On a market with open disputes a proposal is disputed by whoever locks the bond, and the arbiter decides.
const DISPUTE_LABEL: Record<string, string> = { ...ACTION_LABEL, veto: "Dispute", decide: "Arbiter's decision" };

/** How the status line names a challenged proposal. */
export const challengedNote = (disputes: boolean) => (disputes ? " (disputed; the arbiter decides)" : " (vetoed by the guardian)");

/** What the question hash badge says when the hash matches: demo data is not on chain. */
export const hashMatchText = (mock: boolean) =>
  mock ? "hash matches the market's question hash (demo data)" : "hash matches the on-chain question hash";

function EvidenceRow({ e, disputes }: { e: Evidence; disputes: boolean }) {
  return (
    <div className="evidence">
      <div className="row between wrap gap">
        <strong>{(disputes ? DISPUTE_LABEL : ACTION_LABEL)[e.action] ?? e.action}</strong>
        <span className="small muted">
          {e.source === "metadata" ? "CIP-20 message (label 674)" : `deployments/${NETWORK}.stage.json`}
          {e.txHash && (
            <>
              {" · "}
              <a href={txUrl(NETWORK, e.txHash)} target="_blank" rel="noreferrer" className="mono">
                {shortHex(e.txHash)}
              </a>
            </>
          )}
        </span>
      </div>
      <div className="small">
        {e.outcome && (
          <>
            {e.source === "stage" ? "The rule on its closes gives" : "States"} <strong>{e.outcome}</strong> ·{" "}
          </>
        )}
        Kraken <span className="mono">{fmtClose(e.observation.kraken)}</span>, Coinbase{" "}
        <span className="mono">{fmtClose(e.observation.coinbase)}</span>
      </div>
    </div>
  );
}

const STATUS_CLASS: Record<SourceCheck["status"], string> = {
  match: "ok",
  differs: "err",
  expired: "muted",
  missing: "warn",
  unstated: "muted",
};

function CheckResult({
  check,
  evidence,
  set,
  disputes,
}: {
  check: ResolutionCheck;
  evidence: Evidence | null;
  set: EvidenceSet;
  disputes: boolean;
}) {
  const tone =
    check.verdict === "matches" ? "ok" : check.verdict === "differs" ? "err" : check.verdict === "unproposed" ? "info" : "warn";
  return (
    <div className="stack check">
      <div className={`verdict ${tone}`}>{check.headline}</div>
      <table className="table">
        <thead>
          <tr>
            <th>Source</th>
            <th className="num">Close now</th>
            <th className="num">Stated</th>
            <th>Check</th>
          </tr>
        </thead>
        <tbody>
          {check.sources.map((s) => (
            <tr key={s.name}>
              <td>{s.name}</td>
              <td className="num mono">{fmtClose(s.fresh)}</td>
              <td className="num mono">{fmtClose(s.stated)}</td>
              <td className={`small ${STATUS_CLASS[s.status]}`}>{s.text}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <dl className="kv">
        <div>
          <dt>Computed answer</dt>
          <dd>
            {check.computed ? (
              <>
                <strong>{check.computed}</strong>
                {check.mean !== null && <span className="muted small"> (mean of the closes {check.mean.toPrecision(6)})</span>}
              </>
            ) : (
              <span className="muted">not computable from what the sources serve now</span>
            )}
          </dd>
        </div>
        <div>
          <dt>On chain</dt>
          <dd>
            {check.chain ? (
              <>
                {check.chain.kind === "decided" ? "Decided" : "Proposed"} <strong>{check.chain.outcome}</strong>
                {check.chain.kind === "vetoed" && <span className="muted small">{challengedNote(disputes)}</span>}
              </>
            ) : (
              <span className="muted">nothing proposed</span>
            )}
          </dd>
        </div>
        <div>
          <dt>Compared with</dt>
          <dd>
            {evidence ? (
              evidence.source === "metadata" ? (
                "the evidence in the proposal's CIP-20 message"
              ) : (
                "the stage record's observation (the resolution transactions carry no CIP-20 evidence)"
              )
            ) : (
              <span className="muted">no stated evidence</span>
            )}
          </dd>
        </div>
      </dl>
      {check.notes.map((n) => (
        <p key={n} className="small">{n}</p>
      ))}
      {(set.onChain.length > 0 || set.stage) && (
        <div className="stack tight">
          <div className="muted small">Evidence</div>
          {set.onChain.map((e) => (
            <EvidenceRow key={`${e.txHash}:${e.action}`} e={e} disputes={disputes} />
          ))}
          {set.stage && <EvidenceRow e={set.stage} disputes={disputes} />}
        </div>
      )}
      {set.notes.map((n) => (
        <p key={n} className="muted small">{n}</p>
      ))}
    </div>
  );
}

function ResolutionCheckSection({ m, now }: { m: Market; now: number }) {
  const { client } = useClient();
  const terms = m.question ? adaUsdTerms(m.question) : null;
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ check: ResolutionCheck; evidence: Evidence | null; set: EvidenceSet } | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!m.question) return null;
  if (!terms) {
    return (
      <p className="muted small">
        This question is not in the ADA/USD threshold form the browser can re-check. Read its sources and void rule above.
      </p>
    );
  }
  const ready = now >= terms.observeAt + MIN;
  const disputes = !!m.dispute;
  const chain = chainOutcomeOf(m.datum.status, disputes);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const [fresh, set] = await Promise.all([client.observe(terms.observeAt), client.evidenceOf(m)]);
      const evidence = pickEvidence(set);
      const check = checkResolution({
        threshold: terms.threshold,
        observeAt: terms.observeAt,
        now: clockNow(),
        fresh,
        status: m.datum.status,
        evidence,
        disputes,
      });
      setResult({ check, evidence, set });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack resolution-check">
      <dl className="kv">
        <div>
          <dt>Threshold</dt>
          <dd className="mono">{terms.threshold} USD</dd>
        </div>
        <div>
          <dt>Observation</dt>
          <dd>
            {new Date(terms.observeAt).toISOString().slice(0, 16).replace("T", " ")} UTC{" "}
            <span className="muted small">({formatDateTime(terms.observeAt)} local)</span>
          </dd>
        </div>
        <div>
          <dt>On chain</dt>
          <dd>
            {chain ? (
              <>
                {chain.kind === "decided" ? "Decided" : "Proposed"} <strong>{chain.outcome}</strong>
                {chain.kind === "vetoed" && <span className="muted small">{challengedNote(disputes)}</span>}
              </>
            ) : (
              <span className="muted">nothing proposed yet</span>
            )}
          </dd>
        </div>
      </dl>
      <div className="row gap wrap">
        <button type="button" className="btn" disabled={!ready || busy} onClick={run}>
          {busy ? "Fetching the sources…" : result ? "Check again" : "Check the resolution"}
        </button>
        <span className="muted small">
          {ready
            ? `Fetches Kraken and Coinbase from this browser${client.mode === "mock" ? " (demo data: the closes are simulated)" : ""}.${
                krakenCovers(terms.observeAt, now) ? "" : " Kraken keeps 1-minute candles for about 12 hours, so it no longer covers this minute."
              }`
            : `Available once the observation time has passed (${formatDateTime(terms.observeAt + MIN)}).`}
        </span>
      </div>
      {error && <p className="err small">{error}</p>}
      {result && <CheckResult check={result.check} evidence={result.evidence} set={result.set} disputes={disputes} />}
    </div>
  );
}

export function QuestionPanel({ m, now }: { m: Market; now: number }) {
  const { client } = useClient();
  const hash = useHashCheck(m);
  const d = m.datum;
  return (
    <div className="card">
      <h2>Question &amp; resolution</h2>
      {m.question ? (
        <>
          {/* The question itself is the page's title (MarketDetail's CaseTitle), so it is not repeated here. */}
          {m.question.description && <p>{m.question.description}</p>}
          <dl className="kv">
            <div>
              <dt>Sources</dt>
              <dd>
                {m.question.sources.length ? (
                  <ol className="sources">
                    {m.question.sources.map((s) => (
                      <li key={s} className="small">{s}</li>
                    ))}
                  </ol>
                ) : (
                  <span className="muted">none listed</span>
                )}
              </dd>
            </div>
            <div>
              <dt>Void rule</dt>
              <dd>{m.question.voidRule || <span className="muted">none stated</span>}</dd>
            </div>
            <div>
              <dt>Question hash</dt>
              <dd>
                <Copy value={d.questionHash} display={shortHex(d.questionHash)} label="question hash" />{" "}
                {hash === "match" && <span className="badge ok">{hashMatchText(client.mode === "mock")}</span>}
                {hash === "mismatch" && <span className="badge err">does not match the market's question hash</span>}
                {hash === "checking" && <span className="muted small">checking…</span>}
                <div className="muted small">SHA-256 of the document's canonical JSON, computed in this browser.</div>
              </dd>
            </div>
          </dl>
        </>
      ) : (
        <>
          {m.questionError ? (
            // A read failed: that says nothing about whether the question can be reproduced.
            <p className="warn">
              The market's question could not be read just now: {m.questionError.replace(/[.\s]+$/, "")}. It is read again on
              the next refresh.
            </p>
          ) : (
            <p className="muted">
              No published question document, and no CIP-20 message of the market's transactions, reproduces this
              market's question hash.
            </p>
          )}
          <dl className="kv">
            <div>
              <dt>Question hash</dt>
              <dd>
                <Copy value={d.questionHash} display={shortHex(d.questionHash)} label="question hash" />
              </dd>
            </div>
          </dl>
        </>
      )}
      {m.question && (
        <>
          <h3 className="section">Check the resolution</h3>
          <ResolutionCheckSection m={m} now={now} />
        </>
      )}
    </div>
  );
}
