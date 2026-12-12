// What this app's checks found wrong with a market's terms (../data/checks.ts):
// tags on its row in the market list, and a card on its page.

import { isUnverified } from "../data/checks";
import type { Market } from "../data/types";

/** One tag per kind of problem, serious ones in red. */
export function WarningTags({ m }: { m: Market }) {
  const seen = new Set<string>();
  const tags = (m.warnings ?? []).filter((w) => !seen.has(w.tag) && seen.add(w.tag));
  if (tags.length === 0) return null;
  return (
    <>
      {tags.map((w) => (
        <span key={w.tag} className={w.level === "serious" ? "badge err" : "tag"} title={w.text}>
          {w.tag}
        </span>
      ))}
    </>
  );
}

/** The checks a market failed, at the top of its page. */
export function MarketWarningsCard({ m }: { m: Market }) {
  const warnings = m.warnings ?? [];
  if (warnings.length === 0) return null;
  const serious = isUnverified(m);
  return (
    <div className="card stack tight market-warnings" role="note">
      <div className={`verdict ${serious ? "err" : "warn"}`}>
        {serious
          ? "This market fails checks this app makes on its terms, so it is left out of the market list unless unverified markets are shown."
          : "Read this before trading."}
      </div>
      <ul className="small">
        {warnings.map((w) => (
          <li key={w.code} className={w.level === "serious" ? "err" : undefined}>
            {w.text}
          </li>
        ))}
      </ul>
      <p className="muted small">
        Anyone can open a market on Verdict. These checks are made in this browser against the market's own terms.
      </p>
    </div>
  );
}
