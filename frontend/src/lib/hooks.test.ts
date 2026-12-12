import { afterEach, describe, expect, it, vi } from "vitest";

import { MAX_BACKOFF_MS, nextDelay, type QueryState, SLOW_MS, startQuery } from "./hooks";

describe("refresh schedule", () => {
  it("waits the interval, doubles it per failure in a row, and stops at MAX_BACKOFF_MS", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 40].map((f) => nextDelay(20_000, f))).toEqual([
      20_000, 40_000, 80_000, 160_000, MAX_BACKOFF_MS, MAX_BACKOFF_MS, MAX_BACKOFF_MS, MAX_BACKOFF_MS,
    ]);
    expect(nextDelay(60_000, 0)).toBe(60_000);
    expect(nextDelay(10 * 60_000, 3)).toBe(10 * 60_000); // an interval longer than the cap is kept
  });
});

describe("a read that takes long", () => {
  afterEach(() => vi.useRealTimers());

  /** The loop's state after each update, starting from a fresh query. */
  function watch<T>(fn: () => Promise<T>, intervalMs = 20_000) {
    let state: QueryState<T> = { data: undefined, error: null, loading: true, slow: false };
    const q = startQuery(fn, intervalMs, (u) => (state = u(state)), () => false);
    return { q, get: () => state };
  }

  it("says it is slow after SLOW_MS, and stops saying so once the answer comes", async () => {
    vi.useFakeTimers();
    let answer: (v: string) => void = () => {};
    const { q, get } = watch(() => new Promise<string>((r) => (answer = r)));
    expect(get()).toMatchObject({ loading: true, slow: false });
    await vi.advanceTimersByTimeAsync(SLOW_MS - 1);
    expect(get().slow).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(get()).toMatchObject({ loading: true, slow: true });
    answer("market");
    await vi.advanceTimersByTimeAsync(0);
    expect(get()).toEqual({ data: "market", error: null, loading: false, slow: false });
    q.stop();
  });

  it("shows the error of a read that timed out, and reads again at once on retry", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const { q, get } = watch(async () => {
      calls++;
      if (calls === 1) throw new Error("The chain provider did not answer within 30 s.");
      return "market";
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(get()).toMatchObject({ error: "The chain provider did not answer within 30 s.", loading: false, slow: false });
    q.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(2);
    expect(get()).toEqual({ data: "market", error: null, loading: false, slow: false });
    q.stop();
  });

  it("drops an answer that a retry overtook", async () => {
    vi.useFakeTimers();
    const answers: ((v: string) => void)[] = [];
    const { q, get } = watch(() => new Promise<string>((r) => answers.push(r)));
    q.retry();
    answers[1]!("new");
    await vi.advanceTimersByTimeAsync(0);
    answers[0]!("old");
    await vi.advanceTimersByTimeAsync(0);
    expect(get().data).toBe("new");
    q.stop();
  });
});
