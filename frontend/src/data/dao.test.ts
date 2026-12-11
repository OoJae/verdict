import { describe, expect, it } from "vitest";
import { assetLabel, pollDeadline, totalsOf, voteTotal, votesFor } from "./dao";

describe("DAO poll helpers", () => {
  const times = { start: 0, draftEnd: 10, votingEnd: 20, tallyEnd: 30 };

  it("names the window each phase waits on", () => {
    expect(pollDeadline({ times }, "Draft")).toEqual({ label: "Draft closes", at: 10 });
    expect(pollDeadline({ times }, "Voting")).toEqual({ label: "Voting closes", at: 20 });
    expect(pollDeadline({ times }, "VotingClosed")).toEqual({ label: "Tally closes", at: 30 });
    expect(pollDeadline({ times }, "Tally")).toEqual({ label: "Tally closes", at: 30 });
    expect(pollDeadline({ times }, "Ended")).toBeNull();
    expect(pollDeadline({ times }, "Rejectable")).toBeNull();
  });

  it("reads totals in Yes, No, Void order", () => {
    const t = totalsOf([3n, 2n]);
    expect(t).toEqual({ yes: 3n, no: 2n, void: 0n });
    expect(voteTotal(t)).toBe(5n);
    expect(votesFor(t, "No")).toBe(2n);
  });

  it("shows a printable asset name as text, anything else as hex", () => {
    expect(assetLabel("56474f56")).toBe("VGOV");
    expect(assetLabel("74555344")).toBe("tUSD");
    expect(assetLabel("00ff")).toBe("00ff");
    expect(assetLabel("")).toBe("");
  });
});
