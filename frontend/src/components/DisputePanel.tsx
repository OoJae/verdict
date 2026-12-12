// Open disputes on a market whose guardian is the dispute script: anyone can
// dispute a proposed result by locking a bond, the arbiter decides, and a
// dispute the arbiter ignores can be let stand. See `dispute` in
// spec/verdict.md §5.

import { useClient } from "../data/ClientContext";
import type { Market } from "../data/types";
import { NETWORK } from "../env";
import { formatAda, formatDateTime, shortHex, txUrl } from "../lib/format";
import { useActor } from "../wallet/useActor";
import { Countdown } from "./Countdown";
import { useRunner } from "./useRunner";

/** Settling a forfeited bond pays its submitter this much (verdict/dispute.settle_tip). */
const SETTLE_TIP = 2_000_000n;

export function DisputePanel({ m, now }: { m: Market; now: number }) {
  const { client } = useClient();
  const actor = useActor();
  const { run, busy } = useRunner();
  const d = m.dispute;
  if (!d) return null;
  const st = m.datum.status;
  const bondAda = formatAda(d.info.bond);
  const arbiter = d.info.arbiterLabel ?? "the arbiter";
  const id = m.datum.marketId;
  const act = (label: string, fn: () => Promise<string>) => actor.ctx && run(label, fn);

  let body: React.ReactNode;
  if (st.type === "Open") {
    body = (
      <p className="muted">
        Once a result is proposed, any holder can dispute it before the challenge window closes by locking {bondAda}.{" "}
        {arbiter} then decides. If the result is overturned the bond goes back; if it stands, the bond goes to the Cardano
        treasury, so nobody here gains by turning a dispute down.
      </p>
    );
  } else if (st.type === "Proposed" && now < st.finalizeAfter) {
    body = (
      <>
        <p>
          {st.outcome} was proposed. If you think it is wrong, check it with <strong>Check the resolution</strong> above
          before you dispute it.
        </p>
        <dl className="quote">
          <div>
            <dt>Bond</dt>
            <dd className="mono">{bondAda}</dd>
          </div>
          <div>
            <dt>Overturned</dt>
            <dd>the bond comes back to you</dd>
          </div>
          <div>
            <dt>Confirmed</dt>
            <dd>the bond goes to the Cardano treasury</dd>
          </div>
          <div>
            <dt>Nobody decides</dt>
            <dd>near the end anyone can let the proposal stand, and the bond comes back</dd>
          </div>
        </dl>
        <Countdown at={st.finalizeAfter} now={now} label="Disputes close" />
        <button
          type="button"
          className="btn block"
          disabled={!!actor.blocked || busy}
          onClick={() => act("Disputed the result", () => client.disputeResult(actor.ctx!, { marketId: id }))}
        >
          {busy ? "Working…" : `Dispute this result (lock ${bondAda})`}
        </button>
        {actor.blocked && <p className="muted small">{actor.blocked}</p>}
      </>
    );
  } else if (st.type === "Disputed") {
    const lapsed = now >= st.decideBy;
    const canStand = d.bond !== null && d.standFrom !== null && now >= d.standFrom && !lapsed;
    body = d.bond ? (
      <>
        <p>
          Disputed by <span className="mono">{shortHex(d.bond.challenger, 10, 6)}</span> with a {formatAda(d.bond.lovelace)}{" "}
          bond. {arbiter} decides by {formatDateTime(st.decideBy)}.
          {d.standFrom !== null && ` From ${formatDateTime(d.standFrom)}, if it has not, anyone can let the proposal (${st.proposed}) stand and the bond goes back.`}
        </p>
        {!lapsed && <Countdown at={st.decideBy} now={now} label="Decision due" />}
        {!lapsed && (
          <button
            type="button"
            className="btn block"
            disabled={!canStand || !!actor.blocked || busy}
            onClick={() => act("Let the proposal stand", () => client.letResultStand(actor.ctx!, { marketId: id }))}
          >
            {busy ? "Working…" : canStand ? `Let ${st.proposed} stand` : `Can be let stand from ${formatDateTime(d.standFrom ?? st.decideBy)}`}
          </button>
        )}
      </>
    ) : (
      <p>
        {arbiter} vetoed the proposal itself, with no bond. It decides by {formatDateTime(st.decideBy)}; if it does not,
        the market resolves Void.
      </p>
    );
  } else if (st.type === "Proposed") {
    body = <p className="muted">The challenge window closed with no dispute, so {st.outcome} is final.</p>;
  } else {
    body = <p className="muted">Disputes are closed: {st.type === "Decided" ? `${st.outcome} is final.` : "the result is final."}</p>;
  }

  const settle =
    d.bond && d.bond.fate !== "pending" ? (
      <div className="stack tight">
        <p className="small">
          {d.bond.fate === "returned"
            ? `The bond goes back to its challenger. Anyone can settle it.`
            : `The bond goes to the Cardano treasury. Whoever settles it keeps ${formatAda(SETTLE_TIP)}.`}
        </p>
        <button
          type="button"
          className="btn block"
          disabled={!!actor.blocked || busy}
          onClick={() => act("Settled the bond", () => client.settleBond(actor.ctx!, { marketId: id }))}
        >
          {busy ? "Working…" : "Settle the bond"}
        </button>
      </div>
    ) : null;

  const history = d.history ? (
    <div className="stack tight">
      <h3 className="small">How this dispute went</h3>
      <ol className="small">
        {d.history.steps.map((s) => (
          <li key={s.tx}>
            {s.step} ·{" "}
            <a href={txUrl(NETWORK, s.tx)} target="_blank" rel="noreferrer" className="mono">
              {shortHex(s.tx)}
            </a>
          </li>
        ))}
        {d.history.bond && <li>Bond {d.history.bond}</li>}
      </ol>
      <p className="muted small">The operator staged this dispute to show the path on {NETWORK}; the transactions are on chain.</p>
    </div>
  ) : null;

  return (
    <div className="card">
      <h2>Open disputes</h2>
      {body}
      {history}
      {settle}
    </div>
  );
}
