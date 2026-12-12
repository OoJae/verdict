// On an ADA/USD market's page while it trades: a pointer to price cover, which
// sells this market's NO to holders worried about a fall (spec §13).

import type { Market } from "../../data/types";
import { formatCollateral } from "../../lib/format";
import { href } from "../../lib/router";
import { coverTermsOf, utcText } from "./cover-view";

export function CoverLink({ m, now }: { m: Market; now: number }) {
  const t = coverTermsOf(m);
  if (!t || m.datum.status.type !== "Open" || now >= m.datum.cutoff) return null;
  return (
    <div className="card cover-link">
      <h2>Price cover</h2>
      <p className="small">
        Holding ADA? Each NO here pays {formatCollateral(m.datum.unit, m.datum.collateral)} if ADA/USD is below{" "}
        <span className="nowrap">{t.threshold} USD</span> at <span className="nowrap">{utcText(t.observeAt)}</span>: cover
        for a fall, bought from this book.
      </p>
      <a href={href.coverFor(m.datum.marketId)}>Price cover on this market →</a>
    </div>
  );
}

/** The Protocol page's pointer to price cover, which is not in the header's sections. */
export function CoverSection() {
  return (
    <div className="card cover-link">
      <h2>Price cover</h2>
      <p className="small">
        An ADA holder worried about a fall buys NO on a verified ADA/USD market from its live book: each pays one unit if
        ADA ends below the market's threshold. A writer mints sets and offers the NO at a premium, keeping the YES. Both
        are ordinary Verdict transactions, one signature each.
      </p>
      <a href={href.cover}>Open price cover →</a>
    </div>
  );
}
