// Times as practice mode shows them: always UTC, the way questions and the
// clock's moments are written.

/** "2026-12-12 10:34 UTC". */
export const utcMinute = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** "2026-12-12 10:34:15 UTC". */
export const utcSecond = (ms: number) => `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} UTC`;

/** The value of a datetime-local input for a time, read as UTC: "2026-12-12T10:34". */
export const inputValue = (ms: number) => new Date(ms).toISOString().slice(0, 16);

/** A datetime-local input's value read as UTC (ms), or null when it is not a time. */
export function fromInput(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) return null;
  const t = Date.parse(`${value}Z`);
  return Number.isFinite(t) ? t : null;
}
