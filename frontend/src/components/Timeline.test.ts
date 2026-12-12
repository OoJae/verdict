// A market's timeline: labels that say what happened once each time has
// passed, the dispute wording on markets with open disputes, and the note
// beside each time (react-dom/server: the tests run in Node without a DOM).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { MarketDatum, Status } from "../data/types";
import { Timeline, timelineSteps } from "./Timeline";

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 11, 12, 0, 0);
const datum = (status: Status): MarketDatum => ({
  marketId: "aa".repeat(32),
  questionHash: "bb".repeat(32),
  collateral: { policy: "cc".repeat(28), name: "74555344" },
  unit: 2_000_000n,
  cutoff: T0,
  resolveAfter: T0,
  resolutionTimeout: T0 + 60 * MIN,
  challengeWindow: 15 * MIN,
  claimDeadline: T0 + 30 * 24 * 60 * MIN,
  resolver: { type: "Single", credential: { type: "VerificationKey", hash: "dd".repeat(28) } },
  guardian: { type: "Script", hash: "ee".repeat(28) },
  mintFeeBps: 50,
  creatorShareBps: 3000,
  feeAddress: "addr_test1",
  creator: "addr_test1",
  status,
});
const labels = (m: MarketDatum, now: number, disputes = false) => timelineSteps(m, now, { createdAt: null, disputes }).map((s) => s.label);

describe("the timeline", () => {
  const proposed = datum({ type: "Proposed", outcome: "Yes", finalizeAfter: T0 + 20 * MIN });

  it("says a proposal is final once its challenge window has ended", () => {
    expect(labels(proposed, T0 + 10 * MIN)).toContain("Proposed Yes; final unless vetoed");
    const after = timelineSteps(proposed, T0 + 21 * MIN, { createdAt: null, disputes: false });
    expect(after.map((s) => s.label)).toEqual(["Trading closed (cutoff)", "Resolution opened", "Final: Yes", "Proposals close", "Claim deadline"]);
    expect(after.find((s) => s.label === "Final: Yes")?.note).toBe("the challenge window ended");
  });

  it("says a market timed out once its timeout has passed, and what that pays", () => {
    const open = datum({ type: "Open" });
    expect(labels(open, T0 - MIN)).toEqual(["Trading closes (cutoff)", "Resolution opens", "Times out if nothing is proposed", "Claim deadline"]);
    const out = timelineSteps(open, T0 + 61 * MIN, { createdAt: null, disputes: false });
    expect(out.find((s) => s.at === open.resolutionTimeout)).toEqual({
      label: "Timed out with no proposal",
      at: open.resolutionTimeout,
      note: "every token pays half a unit",
    });
    expect(labels(open, open.claimDeadline + 1)).toContain("Claims closed");
  });

  it("uses dispute wording, not veto wording, on a market with open disputes", () => {
    expect(labels(proposed, T0 + 10 * MIN, true)).toContain("Proposed Yes; final unless disputed");
    const disputed = datum({ type: "Disputed", proposed: "Yes", decideBy: T0 + 40 * MIN });
    const open = labels(disputed, T0 + 25 * MIN, true);
    expect(open).toContain("Disputed (the proposal was Yes); the arbiter decides");
    expect(open.join(" ")).not.toMatch(/veto|arbitrated/i);
    expect(labels(disputed, T0 + 25 * MIN)).toContain("Vetoed (the proposal was Yes); the guardian decides");
    expect(labels(disputed, T0 + 41 * MIN, true)).toContain("Final: Void");
    expect(labels(datum({ type: "Decided", outcome: "No" }), T0 + 50 * MIN, true)).toContain("Decided: No");
  });

  it("shows each step's note beside its time", () => {
    const html = renderToStaticMarkup(createElement(Timeline, { m: proposed, now: T0 + 10 * MIN, createdAt: null, disputes: true }));
    expect(html).toContain(" · the challenge window ends");
    expect(html).toContain("Proposed Yes; final unless disputed");
  });
});
