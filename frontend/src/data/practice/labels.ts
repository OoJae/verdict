// The names of a market's moments the practice clock can jump to (spec §10,
// PM5). Kept apart from ./session.ts so the app's screens can name them
// without loading practice mode's chunk.

/** A moment of a market's life: a key of `PracticeMoments` (./session.ts). */
export type PracticeMoment = "tradingCloses" | "proposal" | "final" | "claimDeadline";

export const MOMENT_LABEL: Record<PracticeMoment, string> = {
  tradingCloses: "Trading closes",
  proposal: "Proposal",
  final: "Final",
  claimDeadline: "Claim deadline",
};

/** The moments in the order a market meets them. */
export const MOMENTS: readonly PracticeMoment[] = ["tradingCloses", "proposal", "final", "claimDeadline"];
