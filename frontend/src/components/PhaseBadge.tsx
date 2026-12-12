import type { Effective, Phase } from "../data/types";
import { effectiveLabel } from "../data/phase";

const HINT: Record<Phase, string> = {
  Trading: "Mint sets, burn sets",
  Closed: "Waiting for a resolution proposal",
  Challenge: "Outcome proposed; challenge window open",
  Dispute: "Vetoed by the guardian; awaiting arbitration",
  Final: "Resolved; redemptions open",
  TimedOut: "No proposal in time; every token pays half",
  Expired: "Claim deadline passed; claims are closed, and what is left can be swept",
};

export function PhaseBadge({ phase, effective }: { phase: Phase; effective?: Effective }) {
  const label =
    phase === "Final" && effective?.type === "Final"
      ? `Final · ${effective.outcome}`
      : phase === "TimedOut"
        ? "Timed out"
        : phase === "Expired" && effective?.type === "Final"
          ? `Expired · ${effective.outcome}`
          : phase === "Expired" && effective?.type === "TimedOut"
            ? "Expired · timed out"
            : phase;
  return (
    <span className={`badge phase-${phase.toLowerCase()}`} title={`${HINT[phase]}${effective ? ` (${effectiveLabel(effective)})` : ""}`}>
      {label}
    </span>
  );
}
