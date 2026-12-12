import { useMemo, useState } from "react";
import { Countdown } from "../components/Countdown";
import { TryDemoLink } from "../components/DemoMode";
import { LoadState } from "../components/LoadState";
import { WarningTags } from "../components/MarketWarnings";
import { PhaseBadge } from "../components/PhaseBadge";
import { isUnverified, sortMarkets } from "../data/checks";
import { useClient } from "../data/ClientContext";
import { nextDeadline, phaseOf } from "../data/phase";
import { PHASES, type Market, type Phase } from "../data/types";
import { MIN_IMPLIED_SIZE } from "../data/venue";
import { formatCollateral, formatCount, formatPercent } from "../lib/format";
import { useNow, useQuery } from "../lib/hooks";
import { href } from "../lib/router";

function poolTotal(m: Market): bigint {
  return m.pools.reduce((s, p) => s + p.collateral, 0n);
}

/**
 * One market in the list. The whole card is the link; it is named by the
 * question alone and described by the phase line, so a screen reader does not
 * read every figure on the card as the link's name.
 */
export function MarketRow({ m, info, now }: { m: Market; info: ReturnType<typeof phaseOf>; now: number }) {
  const nd = nextDeadline(m.datum, now);
  const title = `market-title-${m.datum.marketId}`;
  const status = `market-status-${m.datum.marketId}`;
  return (
    <a className="card market-row" href={href.market(m.datum.marketId)} aria-labelledby={title} aria-describedby={status}>
      <div className="market-main">
        <div className="row gap wrap" id={status}>
          <PhaseBadge phase={info.phase} effective={info.effective} />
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
          <WarningTags m={m} />
          {nd ? <Countdown at={nd.at} now={now} label={nd.label} /> : <span className="muted small">Closed for claims</span>}
        </div>
        <h2 className="market-title" id={title}>{m.question?.title ?? `Market ${m.datum.marketId.slice(0, 12)}…`}</h2>
      </div>
      <div className="market-stats">
        <div>
          <div className="muted small">Implied YES</div>
          {m.impliedYes !== null && (info.phase === "Trading" || info.phase === "Closed") ? (
            <div className="prob">
              <div className="prob-bar">
                <span style={{ width: `${m.impliedYes * 100}%` }} />
              </div>
              <span className="mono">{formatPercent(m.impliedYes)}</span>
            </div>
          ) : (
            <div className="muted" title="Needs a bid and an ask in the YES book">—</div>
          )}
        </div>
        <div>
          <div className="muted small">Open sets</div>
          {m.supply ? (
            <div className="mono">{formatCount(m.supply.yes < m.supply.no ? m.supply.yes : m.supply.no)}</div>
          ) : (
            <div className="muted" title="The supply could not be read">unknown</div>
          )}
        </div>
        <div>
          <div className="muted small">Collateral</div>
          <div className="mono">{formatCollateral(poolTotal(m), m.datum.collateral)}</div>
        </div>
      </div>
    </a>
  );
}

export function MarketsPage({ phase }: { phase?: Phase }) {
  const { client, version } = useClient();
  const now = useNow(1000);
  const q = useQuery(() => client.listMarkets(), [client, version]);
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
          <h1>Markets</h1>
          <p className="muted">
            Binary markets settled as conditional tokens. Lock one unit of collateral to mint 1 YES + 1 NO; a complete set
            always burns back for one unit until the claim deadline.
          </p>
        </div>
        <div className="row gap wrap">
          <a className="btn primary" href={href.create}>
            Create a market
          </a>
          <TryDemoLink place="page" />
        </div>
      </div>

      <div className="chips" role="group" aria-label="Show markets by phase">
        <button
          type="button"
          aria-pressed={filter === "All"}
          className={`chip ${filter === "All" ? "active" : ""}`}
          onClick={() => setFilter("All")}
        >
          All <span className="count">{rows.length}</span>
        </button>
        {PHASES.map((p) => (
          <button
            key={p}
            type="button"
            aria-pressed={filter === p}
            className={`chip ${filter === p ? "active" : ""}`}
            onClick={() => setFilter(p)}
            disabled={!counts.get(p)}
          >
            {p === "TimedOut" ? "Timed out" : p} <span className="count">{counts.get(p) ?? 0}</span>
          </button>
        ))}
      </div>
      {unverified > 0 && (
        <label className="row gap small muted" style={{ marginBottom: "1rem" }}>
          <input type="checkbox" checked={showUnverified} onChange={(e) => setShowUnverified(e.target.checked)} />
          Show unverified markets ({unverified}): markets whose terms fail this app's checks
        </label>
      )}

      {q.data === undefined ? (
        <LoadState q={q} label="Loading markets…" />
      ) : (
        q.error && <div className="card err">Could not refresh the markets ({q.error}); showing the last read.</div>
      )}
      {q.data && shown.length === 0 && <div className="card muted">No markets in this phase.</div>}

      <div className="market-list">
        {shown.map(({ m, info }) => (
          <MarketRow key={m.datum.marketId} m={m} info={info} now={now} />
        ))}
      </div>
      <p className="muted small">
        Implied YES is indicative: the middle of the best YES bid and ask in Verdict's own order book, divided by the
        market's unit. It shows only when that book has both a bid and an ask of at least {MIN_IMPLIED_SIZE.toString()}{" "}
        tokens; Verdict itself sets no prices.
      </p>
    </section>
  );
}
