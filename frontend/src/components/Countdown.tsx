import { formatDateTime, formatRelative } from "../lib/format";

/**
 * "Trading closes in 17d 9h": the words in the body face, the duration in the
 * ledger face. "in" and "ago" are words, so they go with the label.
 */
export function Countdown({ at, now, label }: { at: number; now: number; label?: string }) {
  const rel = formatRelative(at, now);
  const future = rel.startsWith("in ");
  const past = rel.endsWith(" ago");
  const span = future ? rel.slice(3) : past ? rel.slice(0, -4) : rel;
  const lead = `${label ? `${label} ` : ""}${future ? "in " : ""}`;
  return (
    <span className="countdown" title={formatDateTime(at)}>
      {lead && <span className="muted">{lead}</span>}
      <span className="mono">{span}</span>
      {past && <span className="muted"> ago</span>}
    </span>
  );
}
