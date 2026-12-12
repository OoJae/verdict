// The seam bar: a market's implied YES as a 4 px bar split where the price
// sits, the YES part in the accent and the NO part a hairline, with the number
// beside it. Without a price the bar is all hairline and says why in its title.

import type { CSSProperties } from "react";
import { formatPercent } from "../lib/format";

/** Why a market shows no implied YES (the list and the market page say the same). */
export const NO_PRICE_TITLE = "Needs a bid and an ask in the YES book";

export function SeamBar({ yes, large }: { yes: number | null; large?: boolean }) {
  const cls = `seam${large ? " seam-lg" : ""}`;
  if (yes === null) {
    return (
      <div className={`${cls} seam-none`} title={NO_PRICE_TITLE}>
        <span className="seam-bar" aria-hidden="true" />
        <span className="seam-num muted">—</span>
      </div>
    );
  }
  const p = Math.min(1, Math.max(0, yes));
  return (
    <div className={cls}>
      <span className="seam-bar" aria-hidden="true" style={{ "--p": p } as CSSProperties}>
        <span className="seam-yes" />
      </span>
      <span className="seam-num mono">
        <span className="seam-side">YES</span> {formatPercent(p)}
      </span>
    </div>
  );
}
