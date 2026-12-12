// The seam bar: a market's implied YES in a list row, as a 4 px bar split
// where the price sits, the YES part in the accent and the NO part a
// hairline, with the number beside it. Without a price there is no bar, only
// a dash that says why in its title. The market page shows the price as a
// split seal instead (PriceSeal.tsx).

import type { CSSProperties } from "react";
import { formatPercent } from "../lib/format";

/** Why a market shows no implied YES (the list and the market page say the same). */
export const NO_PRICE_TITLE = "Needs a bid and an ask in the YES book";

export function SeamBar({ yes }: { yes: number | null }) {
  if (yes === null) {
    return (
      <div className="seam seam-none" title={NO_PRICE_TITLE}>
        <span className="seam-num muted">—</span>
      </div>
    );
  }
  const p = Math.min(1, Math.max(0, yes));
  return (
    <div className="seam">
      <span className="seam-bar" aria-hidden="true" style={{ "--p": p } as CSSProperties}>
        <span className="seam-yes" />
      </span>
      <span className="seam-num mono">
        <span className="seam-side">YES</span> {formatPercent(p)}
      </span>
    </div>
  );
}
