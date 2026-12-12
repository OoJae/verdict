// A market's practice controls, on its page while practice is on: the clock's
// four moments of this market (spec §10, PM5), and the steps the app leaves
// to the command line on the chain: proposing the result, as the market's
// resolver (a market opened in practice names the wallet's own key, or the
// practice keeper's), and the sweep after the claim deadline. Dispute, Let
// stand, Redeem and Settle bond stay in their own panels, which act through
// the practice client. While the practice keeper is on, it takes the steps
// anyone may take as the clock passes them (PM9); this card says which, and
// what the keeper last did here.

import { useState } from "react";

import { useClient } from "../../data/ClientContext";
import { VerdictError } from "../../data/client";
import { isPracticeKeeper, MOMENT_LABEL, MOMENTS, type PracticeMoment } from "../../data/practice";
import type { Market, Outcome } from "../../data/types";
import { clockMoved, useNow, useQuery } from "../../lib/hooks";
import { useRunner } from "../useRunner";
import "../../practice.css";
import { actionWords } from "./keeperView";
import { utcMinute } from "./time";

const OUTCOMES: Outcome[] = ["Yes", "No", "Void"];
const MIN = 60_000;

export function PracticeMarketTools({ m }: { m: Market }) {
  const { practice, practiceAccount, version, invalidate } = useClient();
  const now = useNow(1000);
  const id = m.datum.marketId;
  const moments = useQuery(() => (practice ? practice.moments(id) : Promise.resolve(null)), [practice, id, version], 0);
  const { run, busy } = useRunner();
  const [moving, setMoving] = useState<PracticeMoment | "read" | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!practice || !practiceAccount) return null;

  const d = m.datum;
  const ctx = practiceAccount.ctx;
  const r = d.resolver;
  const resolverIsMe = r.type === "Single" && r.credential.type === "VerificationKey" && r.credential.hash === practiceAccount.wallet.pkh;
  const open = d.status.type === "Open";
  const canPropose = open && now >= d.resolveAfter && now < d.resolutionTimeout;
  const swept = now > d.claimDeadline;
  const keeperOn = practice.keeper.enabled;
  const byKeeper = m.keeper ? isPracticeKeeper(m.keeper.keyHash) : false;
  // What the keeper last did or found on this market, in the run summary's words.
  const lastSeen = practice.keeper.actions.filter((a) => a.event.target === id).at(-1);
  const lastWords = lastSeen ? actionWords(lastSeen.event) : null;
  // A market opened for the practice keeper is observed at its cutoff; the keeper reads the sources a minute later.
  const readFrom = d.cutoff + MIN;

  const jump = async (moment: PracticeMoment | number) => {
    setMoving(typeof moment === "number" ? "read" : moment);
    setError(null);
    try {
      await practice.jumpTo(moment, id);
      clockMoved();
      invalidate();
    } catch (e) {
      setError(e instanceof VerdictError || e instanceof Error ? e.message : String(e));
    } finally {
      setMoving(null);
    }
  };

  const proposeNote = !open
    ? "A result has been proposed for this market."
    : now < d.resolveAfter
      ? `Proposals open at ${utcMinute(d.resolveAfter)}: jump to Proposal, then propose.`
      : now >= d.resolutionTimeout
        ? "The resolution timeout has passed: the market timed out, and every token pays half a unit."
        : null;

  return (
    <div className="card practice-tools" aria-labelledby={`practice-tools-${id}`}>
      <div className="practice-tools-head">
        <h2 id={`practice-tools-${id}`}>Practice clock</h2>
        <span className="mono small muted">Now {utcMinute(now)}</span>
      </div>
      <p className="muted small">Move the clock forward to this market's next moment. It never goes back.</p>
      <div className="practice-moments" role="group" aria-label="Jump to a moment of this market">
        {MOMENTS.map((k) => {
          const at = moments.data?.[k] ?? null;
          const reached = at !== null && at <= now;
          return (
            <button
              key={k}
              type="button"
              className="btn practice-moment"
              disabled={at === null || reached || moving !== null}
              onClick={() => void jump(k)}
            >
              <span>{MOMENT_LABEL[k]}</span>
              <span className="mono small">{moving === k ? "moving…" : at === null ? "does not apply" : reached ? "now" : utcMinute(at)}</span>
            </button>
          );
        })}
      </div>
      {moments.error && <p className="err small">{moments.error}</p>}
      {error && (
        <p className="err small" role="alert">
          {error}
        </p>
      )}

      {lastSeen && lastWords && (
        <p className="small practice-keeper-last">
          <span className="practice-keeper-job">Keeper · {lastSeen.job}</span>, {utcMinute(lastSeen.at)}:{" "}
          {lastWords.flag && <strong className={`practice-keeper-flag ${lastSeen.event.level ?? ""}`}>{lastWords.flag}: </strong>}
          {lastWords.text}
        </p>
      )}

      {byKeeper && (
        <div className="practice-step">
          <h3>Proposed by the practice keeper</h3>
          <p className="muted small">
            This market's resolver is the practice keeper's. It proposes from the Kraken and Coinbase closes the question
            names, reading them from a minute after the observation time ({utcMinute(readFrom)}), and only once the
            sources serve that minute in real time; until then it proposes nothing. Run the keeper from the practice bar to
            try again.
          </p>
          {open && now < readFrom && (
            <button type="button" className="btn" disabled={moving !== null} onClick={() => void jump(readFrom)}>
              {moving === "read" ? "Moving…" : `Move the clock to ${utcMinute(readFrom)}`}
            </button>
          )}
          {!keeperOn && <p className="small warn">The keeper is off: it runs only when you run it from the practice bar.</p>}
        </div>
      )}

      {d.status.type === "Disputed" && keeperOn && (
        <p className="muted small">
          While the keeper is on, it lets the proposal stand once the arbiter has stayed silent into the last third of the
          decision window, returning the bond, and settles any bond whose dispute is over.
        </p>
      )}

      {resolverIsMe && (
        <div className="practice-step">
          <h3>Propose the result</h3>
          <p className="muted small">
            This market's resolver is the acting practice wallet's own key, so it proposes the result itself. The challenge
            window follows, as on the chain.
          </p>
          <div className="row gap wrap" role="group" aria-label="Propose a result">
            {OUTCOMES.map((o) => (
              <button
                key={o}
                type="button"
                className="btn"
                disabled={!canPropose || busy}
                onClick={() => void run(`Proposed ${o}`, () => practice.propose(ctx, id, o))}
              >
                Propose {o}
              </button>
            ))}
          </div>
          {proposeNote && <p className="muted small">{proposeNote}</p>}
        </div>
      )}

      <div className="practice-step">
        <h3>Sweep</h3>
        <p className="muted small">
          After the claim deadline, what is left in the market's pools goes to the protocol's fee address and the market's
          creator. Anyone may sweep.
        </p>
        <button type="button" className="btn" disabled={!swept || busy} onClick={() => void run("Swept the market", () => practice.sweep(ctx, id))}>
          Sweep
        </button>
        {!swept && (
          <p className="muted small">
            The claim deadline is {utcMinute(d.claimDeadline)}.{keeperOn ? " The keeper sweeps when the clock passes it." : ""}
          </p>
        )}
      </div>
    </div>
  );
}
