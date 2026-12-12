// What a page shows while its opening read is in flight: a short note, then a
// word that the chain provider is slow once the read has waited SLOW_MS
// (../lib/hooks.ts). A read that fails, a request timeout included, shows
// its error and a way to read again at once.

import type { Query } from "../lib/hooks";

export const SLOW_NOTE = "The chain provider is slow to answer; still waiting.";

export function LoadState({
  q,
  label,
  inline = false,
}: {
  q: Pick<Query<unknown>, "error" | "slow" | "retry">;
  /** What is being read, as a short note: "Loading market…". */
  label: string;
  /** A line inside a card rather than a card of its own. */
  inline?: boolean;
}) {
  if (q.error) {
    return (
      <div className={inline ? "stack tight" : "card err stack tight"}>
        <p className={inline ? "err small" : undefined}>{q.error}</p>
        <div>
          <button type="button" className="btn small" onClick={q.retry}>
            Try again
          </button>
        </div>
      </div>
    );
  }
  const text = q.slow ? `${label} ${SLOW_NOTE}` : label;
  return inline ? (
    <p className="muted small" role="status">
      {text}
    </p>
  ) : (
    <div className="card muted" role="status">
      {text}
    </div>
  );
}
