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

/**
 * Runs `fn` when `deps` change and then every `intervalMs` (reads are polled
 * no more often than every 20 s). Keeps the last data while refetching.
 */
export function useQuery<T>(fn: () => Promise<T>, deps: unknown[], intervalMs = 20_000): QueryState<T> {
  const [state, setState] = useState<QueryState<T>>({ data: undefined, error: null, loading: true });
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    let live = true;
    const run = async () => {
      setState((s) => ({ ...s, loading: true }));
      try {
        const data = await fnRef.current();
        if (live) setState({ data, error: null, loading: false });
      } catch (e) {
        if (live) setState((s) => ({ data: s.data, error: e instanceof Error ? e.message : String(e), loading: false }));
      }
    };
    run();
    const id = intervalMs > 0 ? setInterval(run, intervalMs) : undefined;
    return () => {
      live = false;
      if (id) clearInterval(id);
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
