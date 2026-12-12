import { describe, expect, it } from "vitest";
import { noPoolsNote } from "./market";

const none = { yes: 0n, no: 0n };
const some = { yes: 10n, no: 4n };

describe("a market with no pool", () => {
  it("is new, not swept, while it trades with nothing minted", () => {
    expect(noPoolsNote("Trading", none)).toBe("No sets minted yet. Minting opens a pool.");
    expect(noPoolsNote("Trading", none)).not.toMatch(/swept/);
  });

  it("says swept only after the claim deadline", () => {
    for (const p of ["Trading", "Closed", "Challenge", "Dispute", "Final", "TimedOut"] as const) {
      expect(noPoolsNote(p, none)).not.toMatch(/swept|sweep/);
      expect(noPoolsNote(p, some)).not.toMatch(/swept|sweep/);
    }
    expect(noPoolsNote("Expired", some)).toMatch(/nothing is left to sweep/);
    expect(noPoolsNote("Final", some)).toBe("No pools: every payout has been claimed.");
    expect(noPoolsNote("Closed", none)).toBe("No pools: no sets are outstanding.");
  });

  it("claims nothing about minting when the supply could not be read", () => {
    expect(noPoolsNote("Trading", null)).toBe("No pools hold collateral right now.");
    expect(noPoolsNote("Final", null)).toBe("No pools right now.");
    expect(noPoolsNote("Expired", null)).toMatch(/nothing is left to sweep/);
  });
});
