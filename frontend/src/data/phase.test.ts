import { describe, expect, it } from "vitest";
import {
  allowedActions,
  claimableOf,
  effective,
  feeOf,
  mintCostOf,
  nextDeadline,
  noName,
  payoutOf,
  phaseOf,
  yesName,
} from "./phase";
import type { Effective, MarketDatum, Status } from "./types";

// Fixed timeline (ms). cutoff < resolve_after < rt < D, cw = 100.
const CUTOFF = 1_000;
const RA = 1_500;
const RT = 2_000;
const D = 5_000;
const U = 1_000_000n;

function market(status: Status): MarketDatum {
  return {
    marketId: "ab".repeat(32),
    questionHash: "cd".repeat(32),
    collateral: { policy: "ee".repeat(28), name: "74555344" },
    unit: U,
    cutoff: CUTOFF,
    resolveAfter: RA,
    resolutionTimeout: RT,
    challengeWindow: 100,
    claimDeadline: D,
    resolver: { type: "Single", credential: { type: "VerificationKey", hash: "11".repeat(28) } },
    guardian: { type: "Script", hash: "22".repeat(28) },
    mintFeeBps: 50,
    creatorShareBps: 2000,
    feeAddress: "addr_test1fee",
    creator: "addr_test1creator",
    status,
  };
}

const OPEN: Status = { type: "Open" };
const final = (o: "Yes" | "No" | "Void"): Effective => ({ type: "Final", outcome: o });
const PENDING: Effective = { type: "Pending" };
const TIMED_OUT: Effective = { type: "TimedOut" };

describe("effective (status before time)", () => {
  it("Open is Pending up to and including the timeout, TimedOut strictly after", () => {
    expect(effective(OPEN, RT, RT - 1)).toEqual(PENDING);
    expect(effective(OPEN, RT, RT)).toEqual(PENDING);
    expect(effective(OPEN, RT, RT + 1)).toEqual(TIMED_OUT);
  });

  it("Proposed becomes Final at finalize_after (inclusive)", () => {
    const s: Status = { type: "Proposed", outcome: "Yes", finalizeAfter: 1_800 };
    expect(effective(s, RT, 1_799)).toEqual(PENDING);
    expect(effective(s, RT, 1_800)).toEqual(final("Yes"));
  });

  it("Proposed past the resolution timeout is still governed by its proposal", () => {
    const s: Status = { type: "Proposed", outcome: "No", finalizeAfter: RT + 50 };
    expect(effective(s, RT, RT + 10)).toEqual(PENDING);
    expect(effective(s, RT, RT + 50)).toEqual(final("No"));
    expect(effective(s, RT, RT + 10)).not.toEqual(TIMED_OUT);
  });

  it("Disputed past decide_by is Void, whatever was proposed", () => {
    const s: Status = { type: "Disputed", proposed: "Yes", decideBy: 1_900 };
    expect(effective(s, RT, 1_899)).toEqual(PENDING);
    expect(effective(s, RT, 1_900)).toEqual(final("Void"));
    expect(effective(s, RT, RT + 1_000)).toEqual(final("Void"));
  });

  it("Decided is Final at any time", () => {
    const s: Status = { type: "Decided", outcome: "No" };
    expect(effective(s, RT, 0)).toEqual(final("No"));
    expect(effective(s, RT, RT + 1)).toEqual(final("No"));
  });
});

describe("phaseOf", () => {
  it("Open: Trading through cutoff (inclusive), Closed until rt (inclusive), then TimedOut", () => {
    const m = market(OPEN);
    expect(phaseOf(m, 0).phase).toBe("Trading");
    expect(phaseOf(m, CUTOFF).phase).toBe("Trading");
    expect(phaseOf(m, CUTOFF + 1).phase).toBe("Closed");
    expect(phaseOf(m, RT).phase).toBe("Closed");
    expect(phaseOf(m, RT + 1)).toEqual({ phase: "TimedOut", effective: TIMED_OUT });
  });

  it("Proposed: Challenge before f, Final from f, even past rt", () => {
    const m = market({ type: "Proposed", outcome: "Yes", finalizeAfter: RT + 50 });
    expect(phaseOf(m, RT + 1).phase).toBe("Challenge");
    expect(phaseOf(m, RT + 49).phase).toBe("Challenge");
    expect(phaseOf(m, RT + 50)).toEqual({ phase: "Final", effective: final("Yes") });
  });

  it("Disputed: Dispute before d, Final(Void) from d", () => {
    const m = market({ type: "Disputed", proposed: "No", decideBy: 1_950 });
    expect(phaseOf(m, 1_949)).toEqual({ phase: "Dispute", effective: PENDING });
    expect(phaseOf(m, 1_950)).toEqual({ phase: "Final", effective: final("Void") });
  });

  it("Decided is Final", () => {
    expect(phaseOf(market({ type: "Decided", outcome: "Yes" }), RA).phase).toBe("Final");
  });

  it("any status is Expired strictly after the claim deadline", () => {
    const statuses: Status[] = [
      OPEN,
      { type: "Proposed", outcome: "Yes", finalizeAfter: 1_800 },
      { type: "Disputed", proposed: "Yes", decideBy: 1_900 },
      { type: "Decided", outcome: "No" },
    ];
    for (const s of statuses) {
      expect(phaseOf(market(s), D).phase).not.toBe("Expired");
      expect(phaseOf(market(s), D + 1).phase).toBe("Expired");
    }
  });

  it("Expired keeps the effective resolution for display", () => {
    expect(phaseOf(market({ type: "Decided", outcome: "Yes" }), D + 1).effective).toEqual(
      final("Yes"),
    );
  });
});

describe("feeOf / mintCostOf", () => {
  it("rounds up: ceil(k * unit * bps / 10000)", () => {
    expect(feeOf(1n, 1_000_000n, 50)).toBe(5_000n);
    expect(feeOf(1n, 2n, 1)).toBe(1n); // 0.0002 rounds up to 1
    expect(feeOf(3n, 1_000_000n, 0)).toBe(0n);
    expect(feeOf(7n, 1_000_002n, 33)).toBe((7n * 1_000_002n * 33n + 9_999n) / 10_000n);
    expect(feeOf(0n, 1_000_000n, 200)).toBe(0n);
  });

  it("mint cost is k * unit plus the fee", () => {
    expect(mintCostOf(10n, 1_000_000n, 50)).toBe(10_050_000n);
  });
});

describe("payoutOf", () => {
  it("complete sets always pay unit each, under every resolution", () => {
    for (const e of [PENDING, TIMED_OUT, final("Yes"), final("No"), final("Void")]) {
      expect(payoutOf(e, U, 4n, 4n)).toBe(4n * U);
      expect(payoutOf(e, U, 0n, 0n)).toBe(0n);
    }
  });

  it("winner pays unit, loser 0", () => {
    expect(payoutOf(final("Yes"), U, 3n, 1n)).toBe(3n * U);
    expect(payoutOf(final("Yes"), U, 0n, 5n)).toBe(0n);
    expect(payoutOf(final("No"), U, 3n, 1n)).toBe(1n * U);
    expect(payoutOf(final("No"), U, 0n, 5n)).toBe(5n * U);
  });

  it("Void and TimedOut pay unit/2 per token", () => {
    expect(payoutOf(final("Void"), U, 3n, 0n)).toBe(1_500_000n);
    expect(payoutOf(final("Void"), U, 3n, 2n)).toBe(2_500_000n);
    expect(payoutOf(TIMED_OUT, U, 0n, 1n)).toBe(500_000n);
    expect(payoutOf(TIMED_OUT, 2n, 1n, 0n)).toBe(1n); // unit is always even
  });

  it("an unpaired burn while Pending is not claimable", () => {
    expect(payoutOf(PENDING, U, 1n, 0n)).toBeNull();
    expect(payoutOf(PENDING, U, 2n, 3n)).toBeNull();
  });
});

describe("claimableOf", () => {
  it("pending: only the complete sets are claimable", () => {
    const c = claimableOf({ phase: "Closed", effective: PENDING }, U, 5n, 2n);
    expect(c).toEqual({ now: 2n * U, sets: 2n, unpairedYes: 3n, unpairedNo: 0n, allClaimable: false });
  });

  it("final: the whole position is claimable", () => {
    const c = claimableOf({ phase: "Final", effective: final("Yes") }, U, 5n, 2n);
    expect(c.now).toBe(5n * U);
    expect(c.allClaimable).toBe(true);
  });

  it("burning sets then singles equals one combined burn", () => {
    for (const e of [TIMED_OUT, final("Yes"), final("No"), final("Void")]) {
      const combined = payoutOf(e, U, 5n, 2n)!;
      const split = payoutOf(e, U, 2n, 2n)! + payoutOf(e, U, 3n, 0n)!;
      expect(combined).toBe(split);
    }
  });

  it("expired: nothing is payable after the claim deadline", () => {
    const c = claimableOf({ phase: "Expired", effective: final("Yes") }, U, 5n, 2n);
    expect(c.now).toBe(0n);
    expect(c.allClaimable).toBe(false);
  });
});

describe("allowedActions", () => {
  it("mint only while Trading; redeem only once final; nothing after D", () => {
    expect(allowedActions("Trading")).toEqual({ mint: true, burnSet: true, redeem: false, merge: true });
    expect(allowedActions("Challenge").mint).toBe(false);
    expect(allowedActions("Dispute").redeem).toBe(false);
    expect(allowedActions("Final").redeem).toBe(true);
    expect(allowedActions("TimedOut").redeem).toBe(true);
    expect(allowedActions("Expired")).toEqual({ mint: false, burnSet: false, redeem: false, merge: false });
  });
});

describe("nextDeadline", () => {
  it("follows the phase", () => {
    expect(nextDeadline(market(OPEN), 0)).toEqual({ label: "Trading closes", at: CUTOFF });
    expect(nextDeadline(market(OPEN), CUTOFF + 1)?.at).toBe(RA);
    expect(nextDeadline(market(OPEN), RA)?.at).toBe(RT);
    expect(nextDeadline(market(OPEN), RT + 1)?.at).toBe(D);
    expect(nextDeadline(market(OPEN), D + 1)).toBeNull();
  });
});

describe("token names", () => {
  it("tag byte then the first 31 bytes of the market id", () => {
    const m = "0123456789abcdef".repeat(4);
    expect(yesName(m)).toBe("01" + m.slice(0, 62));
    expect(noName(m)).toBe("00" + m.slice(0, 62));
    expect(yesName(m)).toHaveLength(64);
  });
});
