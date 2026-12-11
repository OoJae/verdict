import { useEffect, useRef, useState } from "react";

/** Current time, refreshed every `ms`. */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

export interface QueryState<T> {
  data: T | undefined;
  error: string | null;
  loading: boolean;
}

/** Longest wait between refreshes after repeated failures. */
export const MAX_BACKOFF_MS = 5 * 60_000;

/** Wait before the next refresh: `intervalMs`, doubled for each failure in a row, at most MAX_BACKOFF_MS. */
export function nextDelay(intervalMs: number, failures: number): number {
  return Math.min(intervalMs * 2 ** Math.min(failures, 16), Math.max(intervalMs, MAX_BACKOFF_MS));
}

const hidden = () => typeof document !== "undefined" && document.hidden;

/**
 * Runs `fn` when `deps` change and then `intervalMs` after each run ends
 * (reads are refreshed no more often than every 20 s). Keeps the last data
 * while refetching. While the tab is hidden nothing is read; a refresh that
 * fell due meanwhile runs when it is shown again. After a failure (a rate
 * limit, say) the wait doubles, up to MAX_BACKOFF_MS, until a read succeeds.
 */
export function useQuery<T>(fn: () => Promise<T>, deps: unknown[], intervalMs = 20_000): QueryState<T> {
  const [state, setState] = useState<QueryState<T>>({ data: undefined, error: null, loading: true });
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let due = false;
    const run = async () => {
      due = false;
      setState((s) => ({ ...s, loading: true }));
      try {
        const data = await fnRef.current();
        failures = 0;
        if (live) setState({ data, error: null, loading: false });
      } catch (e) {
        failures += 1;
        if (live) setState((s) => ({ data: s.data, error: e instanceof Error ? e.message : String(e), loading: false }));
      }
      if (live && intervalMs > 0) timer = setTimeout(tick, nextDelay(intervalMs, failures));
    };
    const tick = () => {
      if (hidden()) due = true;
      else void run();
    };
    const onVisibility = () => {
      if (due && !hidden()) void run();
    };
    if (intervalMs > 0 && typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    void run();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return state;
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
