// Pure helpers for DAO polls (L2) as the UI shows them. `pollPhaseAt` mirrors
// the SDK's `pollPhase` (off-chain/src/verdict/dao.ts) on a `PollView`, so a
// page can move a poll along its windows without reading the chain again.

import type { Outcome, PollPhase, PollView, PosixMs, VoteTotals } from "./types";

/** Poll options, in the order a DAO-resolved market's polls list them. */
export const POLL_OPTIONS: readonly Outcome[] = ["Yes", "No", "Void"];

/** The phase of a poll at `now`, from its datum status and windows (the SDK's `pollPhase`). */
export function pollPhaseAt(p: Pick<PollView, "status" | "times">, now: PosixMs): PollPhase {
  switch (p.status) {
    case "Draft":
      return now < p.times.draftEnd ? "Draft" : "Rejectable";
    case "Voting":
      return now < p.times.votingEnd ? "Voting" : "VotingClosed";
    case "Tally":
      return now < p.times.tallyEnd ? "Tally" : "Ended";
  }
}

/** Short label for a poll phase. */
export const POLL_PHASE_LABEL: Record<PollPhase, string> = {
  Draft: "Draft",
  Rejectable: "Not accepted",
  Voting: "Voting",
  VotingClosed: "Voting closed",
  Tally: "Counting",
  Ended: "Tally over",
};

/** The window a poll is waiting on at `phase`, for countdowns; null when none is open. */
export function pollDeadline(p: Pick<PollView, "times">, phase: PollPhase): { label: string; at: PosixMs } | null {
  switch (phase) {
    case "Draft":
      return { label: "Draft closes", at: p.times.draftEnd };
    case "Voting":
      return { label: "Voting closes", at: p.times.votingEnd };
    case "VotingClosed":
    case "Tally":
      return { label: "Tally closes", at: p.times.tallyEnd };
    case "Rejectable":
    case "Ended":
      return null;
  }
}

export function voteTotal(t: VoteTotals): bigint {
  return t.yes + t.no + t.void;
}

export function votesFor(t: VoteTotals, o: Outcome): bigint {
  return o === "Yes" ? t.yes : o === "No" ? t.no : t.void;
}

/** `[yes, no, void]` as totals; missing entries count as 0. */
export function totalsOf(votes: readonly bigint[]): VoteTotals {
  return { yes: votes[0] ?? 0n, no: votes[1] ?? 0n, void: votes[2] ?? 0n };
}

/**
 * Why a tallied poll has no winner (the SDK's `pollWinner` rule: a unique
 * top option with a positive total of at least `execute`), or null when it
 * has one.
 */
export function noWinnerReason(t: VoteTotals, execute: bigint): "no votes" | "tie" | "below threshold" | null {
  const vs = [t.yes, t.no, t.void];
  const top = vs.reduce((a, b) => (b > a ? b : a), 0n);
  if (top <= 0n) return "no votes";
  if (vs.filter((v) => v === top).length > 1) return "tie";
  if (top < execute) return "below threshold";
  return null;
}

/** An asset name (hex) as text when it is printable ASCII ("56474f56" is "VGOV"), else the hex. */
export function assetLabel(nameHex: string): string {
  if (!/^([0-9a-f]{2})+$/i.test(nameHex)) return nameHex;
  let s = "";
  for (let i = 0; i < nameHex.length; i += 2) {
    const c = parseInt(nameHex.slice(i, i + 2), 16);
    if (c < 0x20 || c > 0x7e) return nameHex;
    s += String.fromCharCode(c);
  }
  return s;
}
