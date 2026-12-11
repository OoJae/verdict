import { formatDateTime, formatRelative } from "../lib/format";

export function Countdown({ at, now, label }: { at: number; now: number; label?: string }) {
  return (
    <span className="countdown" title={formatDateTime(at)}>
      {label && <span className="muted">{label} </span>}
      <span className="mono">{formatRelative(at, now)}</span>
    </span>
  );
}
