import { useMemo, useState, type CSSProperties, type MouseEvent } from "react";
import { Countdown } from "../components/Countdown";
import { TryDemoLink } from "../components/DemoMode";
import { LoadState } from "../components/LoadState";
import { WarningTags } from "../components/MarketWarnings";
import { PHASE_LABEL, PhaseBadge } from "../components/PhaseBadge";
import { KeeperTag } from "../components/practice/Keeper";
import { SeamBar } from "../components/SeamBar";
import { isUnverified, sortMarkets } from "../data/checks";
import { useClient } from "../data/ClientContext";
import { nextDeadline, phaseOf } from "../data/phase";
import { PHASES, type Market, type Phase } from "../data/types";
import { MIN_IMPLIED_SIZE } from "../data/venue";
import { NETWORK } from "../env";
import { formatCollateral, formatCount } from "../lib/format";
import { useNow, useQuery } from "../lib/hooks";
import { keepTogether } from "../lib/keep";
import { href, isLastMarket, QUESTION_TRANSITION, rememberMarket } from "../lib/router";

function poolTotal(m: Market): bigint {
  return m.pools.reduce((s, p) => s + p.collateral, 0n);
}

/**
 * The list as last read, per client: shown at once when the page is opened
 * again (so a market's question can travel back to its row) while it is read
 * afresh.
 */
let lastList: { client: unknown; data: Market[] } | null = null;

/** How many rows the seam-opening stagger counts before the rest open together. */
const STAGGER_ROWS = 8;

/**
 * Opening a row: its question becomes the shared element of the page change
 * (the only one on the page with the name), and the market page can show the
 * question at once while the rest of the market is read.
 */
function openRow(e: MouseEvent<HTMLAnchorElement>, id: string, title: string | null) {
  rememberMarket(id, title);
  for (const el of document.querySelectorAll<HTMLElement>(".market-title")) el.style.viewTransitionName = "";
  const own = e.currentTarget.querySelector<HTMLElement>(".market-title");
  if (own) own.style.viewTransitionName = QUESTION_TRANSITION;
}

/**
 * One market in the list. The whole row is the link; it is named by the
 * question alone and described by the phase line, so a screen reader does not
 * read every figure on the row as the link's name. `index` staggers the
 * seam opening of the first rows.
 */
export function MarketRow({ m, info, now, index = 0 }: { m: Market; info: ReturnType<typeof phaseOf>; now: number; index?: number }) {
  const nd = nextDeadline(m.datum, now);
  const id = m.datum.marketId;
  const title = m.question?.title ?? null;
  const titleId = `market-title-${id}`;
  const status = `market-status-${id}`;
  const priced = m.impliedYes !== null && (info.phase === "Trading" || info.phase === "Closed");
  return (
    <a
      className="market-row"
      href={href.market(id)}
      aria-labelledby={titleId}
      aria-describedby={status}
      onClick={(e) => openRow(e, id, title)}
      style={{ "--row": Math.min(index, STAGGER_ROWS) } as CSSProperties}
    >
      <div className="mr-ref" aria-hidden="true">
        <PhaseBadge phase={info.phase} effective={info.effective} />
        <span className="mr-id" title={id}>
          {id.slice(0, 8)}
        </span>
      </div>
      <div className="mr-main">
        <h2
          className="market-title"
          id={titleId}
          style={isLastMarket(id) ? { viewTransitionName: QUESTION_TRANSITION } : undefined}
        >
          {title ? keepTogether(title) : `Market ${id.slice(0, 12)}…`}
        </h2>
        <div className="mr-meta" id={status}>
          <span className="sr-only">{PHASE_LABEL[info.phase]}. </span>
          {m.dao && (
            <span className="tag" title="Resolved by a DAO poll of stakers">
              DAO
            </span>
          )}
          {m.attestor && (
            <span className="tag" title={`Resolved by an attestor group: ${m.attestor.threshold} of ${m.attestor.size}`}>
              Attestors
            </span>
          )}
          <KeeperTag m={m} />
          <WarningTags m={m} />
          {nd ? <Countdown at={nd.at} now={now} label={nd.label} /> : <span className="muted">Closed for claims</span>}
        </div>
      </div>
      <div className="mr-stat mr-yes">
        <span className="label">Implied YES</span>
        <SeamBar yes={priced ? m.impliedYes : null} />
      </div>
      <div className="mr-stat mr-sets">
        <span className="label">Open sets</span>
        {m.supply ? (
          <div className="mono mr-num">{formatCount(m.supply.yes < m.supply.no ? m.supply.yes : m.supply.no)}</div>
        ) : (
          <div className="muted mr-num" title="The supply could not be read">unknown</div>
        )}
      </div>
      <div className="mr-stat mr-coll">
        <span className="label">Collateral</span>
        <div className="mono mr-num">{formatCollateral(poolTotal(m), m.datum.collateral)}</div>
      </div>
    </a>
  );
}

export function MarketsPage({ phase }: { phase?: Phase }) {
  const { client, version } = useClient();
  const now = useNow(1000);
  const fresh = useQuery(() => client.listMarkets(), [client, version]);
  if (fresh.data) lastList = { client, data: fresh.data };
  const q = fresh.data || lastList?.client !== client ? fresh : { ...fresh, data: lastList.data };
  const [filter, setFilter] = useState<Phase | "All">(phase ?? "All");
  const [showUnverified, setShowUnverified] = useState(false);

  // Markets that fail a serious check (../data/checks.ts) are left out unless asked for.
  const unverified = useMemo(() => (q.data ?? []).filter(isUnverified).length, [q.data]);
  const rows = useMemo(
    () =>
      sortMarkets(
        (q.data ?? []).filter((m) => showUnverified || !isUnverified(m)),
        now,
      ).map((m) => ({ m, info: phaseOf(m.datum, now) })),
    [q.data, now, showUnverified],
  );
  const counts = useMemo(() => {
    const c = new Map<Phase, number>();
    for (const r of rows) c.set(r.info.phase, (c.get(r.info.phase) ?? 0) + 1);
    return c;
  }, [rows]);
  const shown = rows.filter((r) => filter === "All" || r.info.phase === filter);

  return (
    <section>
      <div className="page-head">
        <div>
          <span className="eyebrow">
            {NETWORK}
            {q.data ? ` · ${rows.length} market${rows.length === 1 ? "" : "s"}` : ""}
          </span>
          <h1>Markets</h1>
          <p className="lede">
            Binary markets settled as conditional tokens. Lock one unit of collateral to mint 1 YES + 1 NO; a complete set
            always burns back for one unit until the claim deadline.
          </p>
        </div>
        {/* Secondary: Create is also in the header, and the header's Connect wallet is the screen's one primary. */}
        <div className="row gap wrap">
          <a className="btn" href={href.create}>
            Create a market
          </a>
          <a className="btn" href={href.cover}>
            Price cover
          </a>
          <TryDemoLink place="page" />
        </div>
      </div>

      <div className="filters">
        <div className="chips" role="group" aria-label="Show markets by phase">
          <button
            type="button"
            aria-pressed={filter === "All"}
            className={`chip ${filter === "All" ? "active" : ""}`}
            onClick={() => setFilter("All")}
          >
            All <span className="count">{rows.length}</span>
          </button>
          {/* A phase with no markets is disabled; on a phone it is left out (styles.css, data-empty). */}
          {PHASES.map((p) => (
            <button
              key={p}
              type="button"
              aria-pressed={filter === p}
              className={`chip ${filter === p ? "active" : ""}`}
              onClick={() => setFilter(p)}
              disabled={!counts.get(p)}
              data-empty={counts.get(p) ? undefined : ""}
            >
              {PHASE_LABEL[p]} <span className="count">{counts.get(p) ?? 0}</span>
            </button>
          ))}
        </div>
        {unverified > 0 && (
          <label className="check-row small muted">
            <input type="checkbox" checked={showUnverified} onChange={(e) => setShowUnverified(e.target.checked)} />
            Show unverified markets ({unverified}): markets whose terms fail this app's checks
          </label>
        )}
      </div>

      {q.data === undefined ? (
        <LoadState q={q} label="Loading markets…" />
      ) : (
        q.error && <div className="card err">Could not refresh the markets ({q.error}); showing the last read.</div>
      )}
      {q.data && shown.length === 0 && <p className="empty">No markets in this phase.</p>}

      {shown.length > 0 && (
        <>
          <div className="docket-head" aria-hidden="true">
            <span className="label">Phase</span>
            <span className="label">Question</span>
            <span className="label">Implied YES</span>
            <span className="label">Open sets</span>
            <span className="label">Collateral</span>
          </div>
          <ul className="docket market-list">
            {shown.map(({ m, info }, i) => (
              <li key={m.datum.marketId}>
                <MarketRow m={m} info={info} now={now} index={i} />
              </li>
            ))}
          </ul>
        </>
      )}
      {/* The note on the price column waits for the list, so it does not sit
          under the loading line and then jump away. */}
      {q.data && (
        <p className="muted small docket-note">
          Implied YES is indicative: the middle of the best YES bid and ask in Verdict's own order book, divided by the
          market's unit. It shows only when that book has both a bid and an ask of at least{" "}
          {MIN_IMPLIED_SIZE.toString()} tokens; Verdict itself sets no prices.
        </p>
      )}
    </section>
  );
}
