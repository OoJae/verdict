import type { MarketDatum } from "../data/types";
import { formatDateTime, formatRelative } from "../lib/format";

interface Step {
  label: string;
  at: number | null;
  note?: string;
}

/** Key instants of a market, in order, marked past or upcoming. */
export function Timeline({ m, now, createdAt }: { m: MarketDatum; now: number; createdAt: number | null }) {
  const steps: Step[] = [];
  if (createdAt) steps.push({ label: "Created", at: createdAt });
  steps.push({ label: "Trading closes (cutoff)", at: m.cutoff });
  steps.push({ label: "Resolution opens", at: m.resolveAfter });
  const s = m.status;
  if (s.type === "Proposed") {
    steps.push({ label: `Proposed ${s.outcome}; final unless vetoed`, at: s.finalizeAfter, note: "end of challenge window" });
  } else if (s.type === "Disputed") {
    steps.push({ label: `Vetoed (proposal was ${s.proposed}); Void unless arbitrated`, at: s.decideBy, note: "decide by" });
  } else if (s.type === "Decided") {
    steps.push({ label: `Arbitrated: ${s.outcome}`, at: null });
  }
  steps.push({
    label: s.type === "Open" ? "Times out without a proposal" : "Resolution timeout",
    at: m.resolutionTimeout,
  });
  steps.push({ label: "Claim deadline; what is left can be swept after", at: m.claimDeadline });

  // Chronological; an undated arbitration sits just after resolution opens.
  const key = (x: Step) => x.at ?? m.resolveAfter + 1;
  const ordered = [...steps].sort((a, b) => key(a) - key(b));

  return (
    <ol className="timeline">
      {ordered.map((st, i) => {
        const past = st.at === null || st.at <= now;
        return (
          <li key={i} className={past ? "past" : "future"}>
            <span className="dot" aria-hidden="true" />
            <div>
              <div className="small">{st.label}</div>
              {st.at !== null && (
                <span className="when">
                  {formatDateTime(st.at)} · {formatRelative(st.at, now)}
                </span>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
