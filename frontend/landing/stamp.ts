// The phase stamp a featured market shows, from its record and the clock.
// Shared by the build (the HTML's initial text) and the page (which corrects
// it to the visitor's clock). The app shows the live phase.

export type Result = "Yes" | "No" | "Void" | "TimedOut";
export type Tone = "trading" | "final" | "quiet";

export interface StampInput {
  cutoff: number;
  claimDeadline: number | null;
  result: Result | null;
}

export function stampAt(m: StampInput, now: number): { text: string; tone: Tone } {
  if (m.claimDeadline !== null && now > m.claimDeadline) return { text: "Expired", tone: "quiet" };
  if (m.result === "TimedOut") return { text: "Timed out", tone: "quiet" };
  if (m.result) return { text: `Final · ${m.result}`, tone: "final" };
  if (now <= m.cutoff) return { text: "Trading", tone: "trading" };
  return { text: "Closed", tone: "quiet" };
}
