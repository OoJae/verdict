// A market's practice controls, on its page while practice is on: the clock's
// four moments of this market (spec §10, PM5), and the steps the app leaves
// to the command line on the chain: proposing the result, as the market's
// resolver (a market opened in practice names the wallet's own key), and the
// sweep after the claim deadline. Dispute, Let stand, Redeem and Settle bond
// stay in their own panels, which act through the practice client.

import { useState } from "react";

import { useClient } from "../../data/ClientContext";
import { VerdictError } from "../../data/client";
import { MOMENT_LABEL, MOMENTS, type PracticeMoment } from "../../data/practice";
import type { Market, Outcome } from "../../data/types";
import { clockMoved, useNow, useQuery } from "../../lib/hooks";
import { useRunner } from "../useRunner";
import "../../practice.css";
import { utcMinute } from "./time";

const OUTCOMES: Outcome[] = ["Yes", "No", "Void"];

export function PracticeMarketTools({ m }: { m: Market }) {
  const { practice, practiceAccount, version, invalidate } = useClient();
  const now = useNow(1000);
  const id = m.datum.marketId;
  const moments = useQuery(() => (practice ? practice.moments(id) : Promise.resolve(null)), [practice, id, version], 0);
  const { run, busy } = useRunner();
  const [moving, setMoving] = useState<PracticeMoment | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!practice || !practiceAccount) return null;

  const d = m.datum;
  const ctx = practiceAccount.ctx;
  const r = d.resolver;
  const resolverIsMe = r.type === "Single" && r.credential.type === "VerificationKey" && r.credential.hash === practiceAccount.wallet.pkh;
  const open = d.status.type === "Open";
  const canPropose = open && now >= d.resolveAfter && now < d.resolutionTimeout;
  const swept = now > d.claimDeadline;

  const jump = async (moment: PracticeMoment) => {
    setMoving(moment);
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
        {!swept && <p className="muted small">The claim deadline is {utcMinute(d.claimDeadline)}.</p>}
      </div>
    </div>
  );
}
