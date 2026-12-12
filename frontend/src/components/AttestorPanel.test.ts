import { describe, expect, it } from "vitest";

import { demoMarkets } from "../data/mock/fixtures";
import type { DisputeInfo, Market } from "../data/types";
import { statusText } from "./AttestorPanel";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const HOUR = 3_600_000;
const base = demoMarkets(NOW)[0]!;

const info: DisputeInfo = {
  bond: 50_000_000n,
  hash: "ef".repeat(28),
  address: "addr_test1",
  arbiter: { type: "Script", hash: "09".repeat(28) },
  arbiterLabel: "2-of-3 guardian multisig",
  registerTx: null,
  source: "test",
};
const dispute = { info, bond: null, standFrom: null };
const withStatus = (status: Market["datum"]["status"], open: boolean): Market => ({
  ...base,
  datum: { ...base.datum, status },
  dispute: open ? dispute : null,
});

describe("attestor panel status", () => {
  it("says a proposal can be disputed on a market with open disputes, and vetoed on one with a guardian veto", () => {
    const proposed = { type: "Proposed", outcome: "Yes", finalizeAfter: NOW + HOUR } as const;
    expect(statusText(withStatus(proposed, true), NOW)).toContain("unless someone disputes it.");
    expect(statusText(withStatus(proposed, false), NOW)).toContain("unless the guardian vetoes.");
    const disputed = { type: "Disputed", proposed: "Yes", decideBy: NOW + HOUR } as const;
    expect(statusText(withStatus(disputed, true), NOW)).toBe("The group proposed Yes. It was disputed; the arbiter decides.");
    expect(statusText(withStatus(disputed, false), NOW)).toContain("The guardian vetoed it");
    const decided = { type: "Decided", outcome: "No" } as const;
    expect(statusText(withStatus(decided, true), NOW)).not.toContain("veto");
  });
});
