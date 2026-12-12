import { describe, expect, it } from "vitest";
import { PENDING_MS, forgetPending, pendingMarket, prunePending, rememberPending } from "./pending";

const ID = "ab".repeat(32);
const TX = "cd".repeat(32);

describe("markets created here that may not be in a block yet", () => {
  it("is waited for after creating it, until found or PENDING_MS later", () => {
    const t0 = 1_800_000_000_000;
    expect(pendingMarket(ID, t0)).toBeNull();
    rememberPending(ID.toUpperCase(), TX, t0);
    expect(pendingMarket(ID, t0 + 30_000)).toEqual({ txHash: TX, at: t0 });
    expect(pendingMarket(ID, t0 + PENDING_MS - 1)).not.toBeNull();
    expect(pendingMarket(ID, t0 + PENDING_MS)).toBeNull();
    rememberPending(ID, TX, t0);
    forgetPending(ID, t0 + 1_000);
    expect(pendingMarket(ID, t0 + 2_000)).toBeNull();
  });

  it("drops old, future and malformed entries", () => {
    const now = 1_800_000_000_000;
    const kept = prunePending(
      {
        fresh: { txHash: TX, at: now - 1_000 },
        old: { txHash: TX, at: now - PENDING_MS - 1 },
        future: { txHash: TX, at: now + 3_600_000 },
        bad: { txHash: 7, at: now } as unknown as { txHash: string; at: number },
      },
      now,
    );
    expect(Object.keys(kept)).toEqual(["fresh"]);
  });
});
