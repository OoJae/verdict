// Values that must not break across lines. A question title set in Bodoni
// carries a date and time, a pair and an amount ("Will ADA/USD be at or above
// 0.1300 USD at 2026-12-31 00:00 UTC?"); the browser would break the date at
// its hyphen ("2026-" / "12-31"), splitting a ledger value over two lines.
// keepTogether wraps each such value in a nowrap span (styles.css, .nowrap).

import type { ReactNode } from "react";

/**
 * A date with an optional time and zone ("2026-12-31", "2026-12-31 00:00 UTC"),
 * a pair ("ADA/USD"), or an amount with its unit ("0.1300 USD", "1.00 tUSD").
 * Earlier alternatives win where two could match at the same place.
 */
const KEEP = /\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?(?: UTC)?|\b[A-Z]{2,6}\/[A-Z]{2,6}\b|\b\d+(?:[.,]\d+)* (?:USD|tUSD|ADA|tADA|USDCx)\b/g;

export type Part = { text: string; keep: boolean };

/** `text` cut into runs, each marked with whether it must stay on one line. The runs join back to `text`. */
export function keepParts(text: string): Part[] {
  const out: Part[] = [];
  let at = 0;
  for (const m of text.matchAll(KEEP)) {
    const i = m.index ?? 0;
    if (i > at) out.push({ text: text.slice(at, i), keep: false });
    out.push({ text: m[0], keep: true });
    at = i + m[0].length;
  }
  if (at < text.length) out.push({ text: text.slice(at), keep: false });
  return out;
}

/** `text` with its dates, pairs and amounts each in a span that does not break. */
export function keepTogether(text: string): ReactNode {
  const parts = keepParts(text);
  if (!parts.some((p) => p.keep)) return text;
  return parts.map((p, i) =>
    p.keep ? (
      <span key={i} className="nowrap">
        {p.text}
      </span>
    ) : (
      p.text
    ),
  );
}
