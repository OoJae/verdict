// Markets resolved by the hosted keeper (docs/keeper.md): a tag for the market
// list, and a card for the market page with what it does and a link to its
// runs. Recognised in ../../data/chain (the resolver is the credential the
// keeper record rebuilds from its key); ../../data/checks.ts still flags one
// whose question the keeper cannot read. In practice mode a market can name
// the practice keeper instead (spec §10, PM8): the same pass, run in the tab
// with a throwaway key, so the tag and the card say so.

import { sourceUrl } from "../../data/attacks";
import { isPracticeKeeper } from "../../data/practice";
import type { KeeperInfo, Market } from "../../data/types";
import { shortHex } from "../../lib/format";
import { Copy } from "../Copy";
import "../../practice.css";

/** How a keeper market's proposal can be challenged: by anyone with a bond on open-dispute markets, else by its guardian. */
function challenge(m: Market): string {
  return m.dispute ? "anyone may dispute it by locking a bond, and the arbiter decides" : "the market's guardian may veto it";
}

/** Whether `k` is this practice session's keeper, not the hosted one. */
const inPractice = (k: KeeperInfo) => isPracticeKeeper(k.keyHash);

/** What the keeper does, in one sentence: the tag's title. */
export function keeperTitle(m: Market): string {
  if (m.keeper && inPractice(m.keeper)) {
    return `Resolved by the practice keeper: when the practice clock moves, or when you run it, it proposes the answer from the market's ADA/USD terms (the Kraken and Coinbase closes, once they serve that minute). Its proposal faces the challenge window like any other: ${challenge(m)}.`;
  }
  return `Resolved by the hosted keeper: on a schedule, it proposes the answer from the market's ADA/USD terms (the Kraken and Coinbase closes). Its proposal faces the challenge window like any other: ${challenge(m)}.`;
}

export function KeeperTag({ m }: { m: Market }) {
  if (!m.keeper) return null;
  return (
    <span className="tag" title={keeperTitle(m)}>
      Keeper
    </span>
  );
}

export function KeeperCard({ m }: { m: Market }) {
  const k = m.keeper;
  if (!k) return null;
  if (inPractice(k)) return <PracticeKeeperCard m={m} k={k} />;
  return (
    <div className="card keeper-card" aria-labelledby={`keeper-${m.datum.marketId}`}>
      <h2 id={`keeper-${m.datum.marketId}`}>The hosted keeper</h2>
      <p>
        A scheduled job proposes this market's result from its ADA/USD terms: Yes or No from the Kraken and Coinbase closes
        the question names, or Void where its void rule says. It is scheduled every 10 minutes, though GitHub starts
        scheduled runs late or skips them when busy, and it signs with its own key, which holds no protocol role.
      </p>
      <p className="muted small">
        Its proposal faces the same challenge window as any other: {challenge(m)}. With no proposal by the timeout, every
        token pays half a unit.
        {k.recorded ? " The operator opened this market for the keeper, so each run serves it ahead of others." : ""}
      </p>
      <dl className="kv">
        <div>
          <dt>Resolver script</dt>
          <dd>
            <Copy value={k.hash} display={shortHex(k.hash)} label="keeper resolver hash" />
          </dd>
        </div>
        <div>
          <dt>Keeper key</dt>
          <dd>
            <Copy value={k.keyHash} display={shortHex(k.keyHash)} label="keeper key hash" />
          </dd>
        </div>
      </dl>
      <p className="small keeper-links">
        {k.runs && (
          <>
            <a href={k.runs} target="_blank" rel="noreferrer">
              The keeper's runs
            </a>
            {" · "}
          </>
        )}
        <a href={sourceUrl("docs/keeper.md")} target="_blank" rel="noreferrer">
          What the keeper can and cannot do
        </a>
      </p>
    </div>
  );
}

/** The card on a market that names the practice keeper: what it is, and that it answers only from closes the sources serve. */
function PracticeKeeperCard({ m, k }: { m: Market; k: KeeperInfo }) {
  return (
    <div className="card keeper-card" aria-labelledby={`keeper-${m.datum.marketId}`}>
      <h2 id={`keeper-${m.datum.marketId}`}>The practice keeper</h2>
      <p>
        The hosted keeper's pass, run in this tab against the practice ledger. It proposes this market's result from its
        ADA/USD terms: Yes or No from the Kraken and Coinbase closes the question names, or Void where its void rule says. It
        runs whenever the practice clock moves and when you run it from the practice bar, and signs with a throwaway practice
        key that holds no protocol role.
      </p>
      <p className="muted small">
        It asks the sources only for a minute they serve now, in real time; until then it proposes nothing, and it never
        invents a price. Its proposal faces the same challenge window as any other: {challenge(m)}. With no proposal by the
        timeout, every token pays half a unit.
      </p>
      <dl className="kv">
        <div>
          <dt>Resolver script</dt>
          <dd>
            <Copy value={k.hash} display={shortHex(k.hash)} label="practice keeper resolver hash" />
          </dd>
        </div>
        <div>
          <dt>Keeper key</dt>
          <dd>
            <Copy value={k.keyHash} display={shortHex(k.keyHash)} label="practice keeper key hash" />
          </dd>
        </div>
      </dl>
      <p className="small keeper-links">
        <a href={sourceUrl("docs/keeper.md")} target="_blank" rel="noreferrer">
          What the keeper can and cannot do
        </a>
      </p>
    </div>
  );
}
