import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Where `useNow` reads the time: the local clock, or while practice mode is on
 * its ledger's clock, which moves only when asked (components/practice).
 */
let clock: () => number = () => Date.now();
const clockReaders = new Set<() => void>();

/** Read the time from `next` (practice mode's clock), or from the local clock again with null. */
export function setClock(next: (() => number) | null): void {
  clock = next ?? (() => Date.now());
  clockMoved();
}

/** The time now, from the same clock `useNow` reads (practice mode's while it is on). */
export function clockNow(): number {
  return clock();
}

/** Tell every `useNow` to read the time now: practice mode's clock jumped. */
export function clockMoved(): void {
  for (const read of clockReaders) read();
}

/** Current time, refreshed every `ms`. */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => clock());
  useEffect(() => {
    const read = () => setNow(clock());
    clockReaders.add(read);
    read();
    const id = setInterval(read, ms);
    return () => {
      clockReaders.delete(read);
      clearInterval(id);
    };
  }, [ms]);
  return now;
}

export interface QueryState<T> {
  data: T | undefined;
  error: string | null;
  loading: boolean;
  /** True while the read in flight has waited longer than SLOW_MS: the page says the provider is slow. */
  slow: boolean;
}

/** A query's state, and a way to read again now (a "Try again" button). */
export type Query<T> = QueryState<T> & { retry: () => void };

/** Longest wait between refreshes after repeated failures. */
export const MAX_BACKOFF_MS = 5 * 60_000;

/**
 * How long a read may take before the page says the chain provider is slow.
 * A read that gets no answer at all fails after the provider's request
 * timeout (REQUEST_TIMEOUT_MS in ../provider/mesh.ts), and the page then
 * shows the error with a way to try again.
 */
export const SLOW_MS = 10_000;

/** Wait before the next refresh: `intervalMs`, doubled for each failure in a row, at most MAX_BACKOFF_MS. */
export function nextDelay(intervalMs: number, failures: number): number {
  return Math.min(intervalMs * 2 ** Math.min(failures, 16), Math.max(intervalMs, MAX_BACKOFF_MS));
}

const hidden = () => typeof document !== "undefined" && document.hidden;

/**
 * The read loop behind `useQuery`, apart from React so it can be tested: runs
 * `fn` now and then `intervalMs` after each run ends, and reports each change
 * of state through `set`. `retry` reads again at once; an answer that a later
 * read overtook is dropped. While `isHidden()` nothing is read; a refresh that
 * fell due meanwhile runs at `shown()`.
 */
export function startQuery<T>(
  fn: () => Promise<T>,
  intervalMs: number,
  set: (update: (s: QueryState<T>) => QueryState<T>) => void,
  isHidden: () => boolean = hidden,
): { stop: () => void; retry: () => void; shown: () => void } {
  let live = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let due = false;
  let seq = 0;
  const run = async () => {
    const id = ++seq;
    due = false;
    if (timer) clearTimeout(timer);
    if (slowTimer) clearTimeout(slowTimer);
    set((s) => ({ ...s, loading: true, slow: false }));
    slowTimer = setTimeout(() => {
      if (live && id === seq) set((s) => ({ ...s, slow: true }));
    }, SLOW_MS);
    let ok = true;
    let data: T | undefined;
    let error = "";
    try {
      data = await fn();
    } catch (e) {
      ok = false;
      error = e instanceof Error ? e.message : String(e);
    }
    if (!live || id !== seq) return;
    clearTimeout(slowTimer);
    if (ok) {
      failures = 0;
      set(() => ({ data, error: null, loading: false, slow: false }));
    } else {
      failures += 1;
      set((s) => ({ data: s.data, error, loading: false, slow: false }));
    }
    if (intervalMs > 0) timer = setTimeout(tick, nextDelay(intervalMs, failures));
  };
  const tick = () => {
    if (isHidden()) due = true;
    else void run();
  };
  void run();
  return {
    stop: () => {
      live = false;
      if (timer) clearTimeout(timer);
      if (slowTimer) clearTimeout(slowTimer);
    },
    retry: () => {
      if (live) void run();
    },
    shown: () => {
      if (live && due && !isHidden()) void run();
    },
  };
}

/**
 * Runs `fn` when `deps` change and then `intervalMs` after each run ends
 * (reads are refreshed no more often than every 20 s). Keeps the last data
 * while refetching. While the tab is hidden nothing is read; a refresh that
 * fell due meanwhile runs when it is shown again. After a failure (a rate
 * limit, say) the wait doubles, up to MAX_BACKOFF_MS, until a read succeeds.
 * A read still waiting after SLOW_MS sets `slow`; `retry` reads again now.
 */
export function useQuery<T>(fn: () => Promise<T>, deps: unknown[], intervalMs = 20_000): Query<T> {
  const [state, setState] = useState<QueryState<T>>({ data: undefined, error: null, loading: true, slow: false });
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const retryRef = useRef(() => {});

  useEffect(() => {
    const q = startQuery(() => fnRef.current(), intervalMs, setState);
    retryRef.current = q.retry;
    const onVisibility = () => q.shown();
    if (intervalMs > 0 && typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    return () => {
      q.stop();
      retryRef.current = () => {};
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  const retry = useCallback(() => retryRef.current(), []);
  return { ...state, retry };
}

/** `value`, once it has stopped changing for `ms` (for quotes fetched while typing). */
export function useDebounced<T>(value: T, ms = 350): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return v;
}
