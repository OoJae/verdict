import { useMemo, useState } from "react";
import { Countdown } from "../components/Countdown";
import { PhaseBadge } from "../components/PhaseBadge";
import { useClient } from "../data/ClientContext";
import { nextDeadline, phaseOf } from "../data/phase";
import { PHASES, type Market, type Phase } from "../data/types";
import { formatCollateral, formatCount, formatPercent } from "../lib/format";
import { useNow, useQuery } from "../lib/hooks";
import { href } from "../lib/router";

function poolTotal(m: Market): bigint {
  return m.pools.reduce((s, p) => s + p.collateral, 0n);
}

export function MarketsPage() {
  const { client, version } = useClient();
  const now = useNow(1000);
  const q = useQuery(() => client.listMarkets(), [client, version]);
  const [filter, setFilter] = useState<Phase | "All">("All");

  const rows = useMemo(
    () => (q.data ?? []).map((m) => ({ m, info: phaseOf(m.datum, now) })),
    [q.data, now],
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
        <a className="btn primary" href={href.create}>
          Create a market
        </a>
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

      {q.error && <div className="card err">{q.error}</div>}
      {q.loading && !q.data && <div className="card muted">Loading markets…</div>}
      {q.data && shown.length === 0 && <div className="card muted">No markets in this phase.</div>}

      <div className="market-list">
        {shown.map(({ m, info }) => {
          const nd = nextDeadline(m.datum, now);
          return (
            <a key={m.datum.marketId} className="card market-row" href={href.market(m.datum.marketId)}>
              <div className="market-main">
                <div className="row gap wrap">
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
                  {nd ? <Countdown at={nd.at} now={now} label={nd.label} /> : <span className="muted small">Closed for claims</span>}
                </div>
                <h2 className="market-title">{m.question?.title ?? `Market ${m.datum.marketId.slice(0, 12)}…`}</h2>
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
                    <div className="muted" title="No open YES order in the order book">—</div>
                  )}
                </div>
                <div>
                  <div className="muted small">Open sets</div>
                  <div className="mono">{formatCount(m.supply.yes < m.supply.no ? m.supply.yes : m.supply.no)}</div>
                </div>
                <div>
                  <div className="muted small">Collateral</div>
                  <div className="mono">{formatCollateral(poolTotal(m), m.datum.collateral)}</div>
                </div>
              </div>
            </a>
          );
        })}
      </div>
      <p className="muted small">
        Implied YES is indicative: the middle of the best YES bid and ask in Verdict's own order book, divided by the
        market's unit. It needs at least one open YES order, so it shows while a market trades.
      </p>
    </section>
  );
}
