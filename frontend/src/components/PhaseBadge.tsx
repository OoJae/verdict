import type { Effective, Phase } from "../data/types";
import { effectiveLabel } from "../data/phase";

const HINT: Record<Phase, string> = {
  Trading: "Mint sets, burn sets",
  Closed: "Waiting for a resolution proposal",
  Challenge: "Outcome proposed; challenge window open",
  Dispute: "Proposal challenged; waiting for a decision",
  Final: "Resolved; redemptions open",
  TimedOut: "No proposal in time; every token pays half",
  Expired: "Claim deadline passed; claims are closed, and what is left can be swept",
};

/** A phase as the stamps and the list's filters name it (brand/DESIGN.md, "Phase stamps"). */
export const PHASE_LABEL: Record<Phase, string> = {
  Trading: "Trading",
  Closed: "Closed",
  Challenge: "Challenge window",
  Dispute: "Disputed",
  Final: "Final",
  TimedOut: "Timed out",
  Expired: "Expired",
};

export function PhaseBadge({ phase, effective }: { phase: Phase; effective?: Effective }) {
  const label =
    phase === "Final" && effective?.type === "Final"
      ? `Final · ${effective.outcome}`
      : phase === "Expired" && effective?.type === "Final"
        ? `Expired · ${effective.outcome}`
        : phase === "Expired" && effective?.type === "TimedOut"
          ? "Expired · timed out"
          : PHASE_LABEL[phase];
  return (
    <span className={`badge phase-${phase.toLowerCase()}`} title={`${HINT[phase]}${effective ? ` (${effectiveLabel(effective)})` : ""}`}>
      {label}
    </span>
  );
}
