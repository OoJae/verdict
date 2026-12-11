import { describe, expect, it } from "vitest";

import { MAX_BACKOFF_MS, nextDelay } from "./hooks";

describe("refresh schedule", () => {
  it("waits the interval, doubles it per failure in a row, and stops at MAX_BACKOFF_MS", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 40].map((f) => nextDelay(20_000, f))).toEqual([
      20_000, 40_000, 80_000, 160_000, MAX_BACKOFF_MS, MAX_BACKOFF_MS, MAX_BACKOFF_MS, MAX_BACKOFF_MS,
    ]);
    expect(nextDelay(60_000, 0)).toBe(60_000);
    expect(nextDelay(10 * 60_000, 3)).toBe(10 * 60_000); // an interval longer than the cap is kept
  });
});
