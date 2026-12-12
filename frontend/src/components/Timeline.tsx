import type { MarketDatum } from "../data/types";
import { formatDateTime, formatRelative } from "../lib/format";

export interface Step {
  label: string;
  at: number | null;
  /** What the time means, said beside it. */
  note?: string;
}

/**
 * A market's key instants, in order. Each label says what happens while the
 * time is ahead and what happened once it has passed, so a final market no
 * longer reads "final unless vetoed". `disputes`: the market's guardian is
 * the dispute script, so anyone may dispute a proposal with a bond and the
 * arbiter decides, rather than a guardian that vetoes.
 */
export function timelineSteps(m: MarketDatum, now: number, opts: { createdAt: number | null; disputes: boolean }): Step[] {
  const past = (at: number) => at <= now;
  const steps: Step[] = [];
  if (opts.createdAt) steps.push({ label: "Created", at: opts.createdAt });
  steps.push({ label: past(m.cutoff) ? "Trading closed (cutoff)" : "Trading closes (cutoff)", at: m.cutoff });
  steps.push({ label: past(m.resolveAfter) ? "Resolution opened" : "Resolution opens", at: m.resolveAfter });
  const s = m.status;
  if (s.type === "Proposed") {
    steps.push(
      past(s.finalizeAfter)
        ? { label: `Final: ${s.outcome}`, at: s.finalizeAfter, note: "the challenge window ended" }
        : {
            label: `Proposed ${s.outcome}; final unless ${opts.disputes ? "disputed" : "vetoed"}`,
            at: s.finalizeAfter,
            note: "the challenge window ends",
          },
    );
  } else if (s.type === "Disputed") {
    if (past(s.decideBy)) {
      steps.push({ label: "Final: Void", at: s.decideBy, note: opts.disputes ? "nobody decided in time" : "the guardian did not decide in time" });
    } else if (opts.disputes) {
      steps.push({
        label: `Disputed (the proposal was ${s.proposed}); the arbiter decides`,
        at: s.decideBy,
        note: "decision due; near the end anyone can let the proposal stand, and if nobody does it is Void",
      });
    } else {
      steps.push({
        label: `Vetoed (the proposal was ${s.proposed}); the guardian decides`,
        at: s.decideBy,
        note: "decision due; Void if the guardian does not decide",
      });
    }
  } else if (s.type === "Decided") {
    steps.push({ label: opts.disputes ? `Decided: ${s.outcome}` : `Arbitrated: ${s.outcome}`, at: null });
  }
  if (s.type === "Open") {
    steps.push(
      past(m.resolutionTimeout)
        ? { label: "Timed out with no proposal", at: m.resolutionTimeout, note: "every token pays half a unit" }
        : { label: "Times out if nothing is proposed", at: m.resolutionTimeout, note: "then every token pays half a unit" },
    );
  } else {
    steps.push({ label: past(m.resolutionTimeout) ? "Proposals closed" : "Proposals close", at: m.resolutionTimeout });
  }
  steps.push(
    past(m.claimDeadline)
      ? { label: "Claims closed", at: m.claimDeadline, note: "what is left can be swept" }
      : { label: "Claim deadline", at: m.claimDeadline, note: "what is left can be swept after" },
  );
  // Chronological; an undated decision sits just after resolution opens.
  const key = (x: Step) => x.at ?? m.resolveAfter + 1;
  return [...steps].sort((a, b) => key(a) - key(b));
}

/** Key instants of a market, in order, marked past or upcoming. */
export function Timeline({ m, now, createdAt, disputes }: { m: MarketDatum; now: number; createdAt: number | null; disputes: boolean }) {
  return (
    <ol className="timeline">
      {timelineSteps(m, now, { createdAt, disputes }).map((st, i) => {
        const past = st.at === null || st.at <= now;
        return (
          <li key={i} className={past ? "past" : "future"}>
            <span className="dot" aria-hidden="true" />
            <div>
              <div className="small">{st.label}</div>
              {st.at !== null && (
                <span className="when">
                  {formatDateTime(st.at)} · {formatRelative(st.at, now)}
                  {st.note && ` · ${st.note}`}
                </span>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
