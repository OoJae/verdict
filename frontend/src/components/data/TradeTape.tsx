// The market page's trade tape (spec §12): a small chart of the YES price the
// fills imply, then every event as a ledger, newest first: fills, sets minted
// and burnt, redemptions, and each step of the resolution, finality reached
// by time included. Read from the chain's transactions, page by page; older
// pages only when asked ("Show older"). The chart is drawn by hand in SVG.

import { useEffect, useState } from "react";

import { useClient } from "../../data/ClientContext";
import type { Market, TapeCursor, TapeRow } from "../../data/types";
import { formatCollateral, formatCount, formatDateTime } from "../../lib/format";
import { useQuery } from "../../lib/hooks";
import { explorerTx } from "../../lib/explorer";
import { CHART_H, CHART_W, chartSummary, formatPct, formatShortTime, mergeRows, tapeChart, tapeSide, tapeWhat, timeParts } from "./tape-view";

/** How often the first page is read again. Lists are kept 20 s and transactions for the session (data/chain/tape.ts). */
export const TAPE_REFRESH_MS = 60_000;

/** Shown in practice mode, whose ledger has no transaction history to read. */
export const TAPE_PRACTICE_NOTE =
  "The tape reads the chain's transaction history, which practice mode does not keep. Trades made here show in the book and your portfolio.";

export const NO_FILLS_NOTE = "No fills yet: nobody has traded on this market's book.";
/** The same, while older transactions are still to be read. */
export const NO_FILLS_LOADED_NOTE = "No fills in the transactions read so far. Show older events to read further back.";

function Chart({ m, rows, now, more }: { m: Market; rows: TapeRow[]; now: number; more: boolean }) {
  const c = tapeChart(rows, { now, cutoff: m.datum.cutoff });
  if (!c) return <p className="tape-none">{more ? NO_FILLS_LOADED_NOTE : NO_FILLS_NOTE}</p>;
  const trading = now < m.datum.cutoff && c.end >= now - 1000;
  return (
    <figure className="tape-chart">
      <figcaption className="tape-chart-head">
        <span className="label">Implied YES price</span>
        <span className="mono small">
          last {formatPct(c.last)} · {c.fills} fill{c.fills === 1 ? "" : "s"}
          {more ? " loaded" : ""}
        </span>
      </figcaption>
      <div className="tape-plot">
        <div className="tape-y mono" aria-hidden="true">
          <span>100%</span>
          <span>50%</span>
          <span>0%</span>
        </div>
        <svg viewBox={`0 0 ${CHART_W} ${CHART_H}`} preserveAspectRatio="none" role="img" aria-label={chartSummary(c)}>
          <line className="tape-grid" x1={0} y1={0} x2={CHART_W} y2={0} />
          <line className="tape-grid" x1={0} y1={CHART_H / 2} x2={CHART_W} y2={CHART_H / 2} />
          <line className="tape-grid" x1={0} y1={CHART_H} x2={CHART_W} y2={CHART_H} />
          {c.tail && <path className="tape-tail" d={c.tail} />}
          <path className="tape-line" d={c.line} />
          {c.dots.map((d, i) => (
            <path key={i} className="tape-dot" d={`M${d.x} ${d.y}h0`}>
              <title>{d.label}</title>
            </path>
          ))}
        </svg>
      </div>
      <div className="tape-x mono" aria-hidden="true">
        <span>{formatShortTime(c.start)}</span>
        <span>{trading ? "now" : formatShortTime(c.end)}</span>
      </div>
    </figure>
  );
}

function TxCell({ r }: { r: TapeRow }) {
  if (!r.txHash) return <span className="muted">by time</span>;
  const url = explorerTx(r.txHash);
  // Eight characters; four on a phone (styles.css).
  const short = (
    <>
      {r.txHash.slice(0, 4)}
      <span className="tape-tx-more">{r.txHash.slice(4, 8)}</span>…
    </>
  );
  return url ? (
    <a href={url} target="_blank" rel="noreferrer" title={r.txHash} aria-label={`Transaction ${r.txHash.slice(0, 8)}`}>
      {short}
    </a>
  ) : (
    <span title={r.txHash}>{short}</span>
  );
}

function SideTag({ side }: { side: string }) {
  return <span className={`tag tape-tag${side === "YES" ? " yes" : ""}`}>{side}</span>;
}

/** The size column: tokens for fills and redemptions, sets for mints and burns. */
function sizeOf(r: TapeRow): string {
  if (r.qty === undefined) return "";
  return r.kind === "mint" || r.kind === "burn" ? `${formatCount(r.qty)} set${r.qty === 1n ? "" : "s"}` : formatCount(r.qty);
}

export function TapeLedger({ m, rows }: { m: Market; rows: TapeRow[] }) {
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label="Trade tape">
      <table className="table tape-table">
        <thead>
          <tr>
            <th>Time</th>
            <th>What happened</th>
            <th className="tape-side-col">Side</th>
            <th className="num">Size</th>
            <th className="num">Price</th>
            <th className="num">Tx</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const side = tapeSide(r);
            const price =
              r.kind === "fill" && r.pct !== undefined
                ? `${formatPct(r.pct)}${r.price !== undefined ? ` · ${formatCollateral(r.price, m.datum.collateral)} per token` : ""}${r.side === "No" && r.yesPct !== undefined ? ` · YES ${formatPct(r.yesPct)}` : ""}`
                : undefined;
            return (
              <tr key={`${i}:${r.kind}:${r.txHash ?? r.time}`} className={r.kind === "fill" ? "tape-fill" : undefined}>
                <td className="mono tape-time" title={formatDateTime(r.time)}>
                  <span className="tape-day">{timeParts(r.time).day}</span> {timeParts(r.time).time}
                </td>
                <td className="tape-what">
                  {tapeWhat(r)}
                  {side && (
                    <span className="tape-side-inline">
                      {" "}
                      <SideTag side={side} />
                    </span>
                  )}
                </td>
                <td className="tape-side-col">{side && <SideTag side={side} />}</td>
                <td className="num mono">{sizeOf(r)}</td>
                <td className="num mono" title={price}>
                  {r.kind === "fill" && r.pct !== undefined ? formatPct(r.pct) : ""}
                </td>
                <td className="num mono">
                  <TxCell r={r} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The card, from what has been read: pure, so tests render it as markup. */
export function TapeView({
  m,
  rows,
  now,
  more,
  loading,
  error,
  onOlder,
  olderBusy,
  olderError,
  onRetry,
}: {
  m: Market;
  /** Every row read so far, newest first; undefined while the first page is read. */
  rows: TapeRow[] | undefined;
  now: number;
  /** There are older events to read. */
  more: boolean;
  loading: boolean;
  error: string | null;
  onOlder?: () => void;
  olderBusy?: boolean;
  olderError?: string | null;
  onRetry?: () => void;
}) {
  return (
    <div className="card tape">
      <h2>Trade tape</h2>
      <p className="muted small">
        Fills on the book, sets minted and burnt, redemptions and each step of the resolution, read from the chain's
        transactions. Newest first. A fill's price is the order's own price as a share of one unit.
      </p>
      {rows === undefined ? (
        error ? (
          <div className="stack tight">
            <p className="err small">The tape could not be read ({error}).</p>
            {onRetry && (
              <div>
                <button type="button" className="btn small" onClick={onRetry}>
                  Try again
                </button>
              </div>
            )}
          </div>
        ) : (
          <p className="muted small" role="status">
            {loading ? "Reading the market's transactions…" : ""}
          </p>
        )
      ) : (
        <>
          {error && <p className="warn small">Could not refresh the tape ({error}); showing the last read.</p>}
          <Chart m={m} rows={rows} now={now} more={more} />
          {rows.length > 0 ? (
            <TapeLedger m={m} rows={rows} />
          ) : (
            <p className="muted small">{more ? "Nothing in the newest transactions read: older ones may hold events." : "Nothing on the tape yet."}</p>
          )}
          {olderError && <p className="err small">Older events could not be read ({olderError}).</p>}
          {more && onOlder && (
            <div className="tape-more">
              <button type="button" className="btn small" onClick={onOlder} disabled={olderBusy}>
                {olderBusy ? "Reading…" : "Show older"}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** The tape of market `m`, read through the client; older pages on request. */
export function TradeTape({ m, now }: { m: Market; now: number }) {
  const { client, version } = useClient();
  const id = m.datum.marketId;
  const practice = client.mode === "practice";
  const q = useQuery(() => (practice ? Promise.resolve(null) : client.tape(id)), [client, id, version, practice], TAPE_REFRESH_MS);
  // Older pages, each as read; the first page's cursor starts them and the last one's continues.
  const [older, setOlder] = useState<{ rows: TapeRow[]; cursor: TapeCursor | null }[]>([]);
  const [busy, setBusy] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  useEffect(() => {
    setOlder([]);
    setOlderError(null);
  }, [client, id]);

  if (practice) {
    return (
      <div className="card tape">
        <h2>Trade tape</h2>
        <p className="muted small">{TAPE_PRACTICE_NOTE}</p>
      </div>
    );
  }
  const first = q.data ?? undefined;
  const cursor = older.length > 0 ? older[older.length - 1].cursor : (first?.cursor ?? null);
  const rows = first ? mergeRows([first.rows, ...older.map((p) => p.rows)]) : undefined;
  const readOlder = async () => {
    if (!cursor) return;
    setBusy(true);
    setOlderError(null);
    try {
      const page = await client.tape(id, cursor);
      setOlder((o) => [...o, { rows: page.rows, cursor: page.cursor }]);
    } catch (e) {
      setOlderError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <TapeView
      m={m}
      rows={rows}
      now={now}
      more={cursor !== null}
      loading={q.loading}
      error={q.error}
      onOlder={() => void readOlder()}
      olderBusy={busy}
      olderError={olderError}
      onRetry={q.retry}
    />
  );
}
