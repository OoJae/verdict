// The YES and NO books of a market: best bid and ask, spread, and a depth
// ladder per side (asks above, bids below, best prices at the middle). Bids
// sit on the accent's wash and asks on a neutral one: red means an error here.

import type { AssetClass, BookSide, OrderBook, Side, VenueStatus } from "../data/types";
import { depthOf, formatPrice, sideLabel, sizeAt, spreadOf, type DepthRow } from "../data/venue";
import { formatCount, formatDateTime, isFaucetAsset, shortHex } from "../lib/format";
import { bookPriceNote, formatImplied } from "../lib/price";

function Ladder({ side, s, symbol, unit }: { side: Side; s: BookSide; symbol: string; unit: bigint }) {
  const { asks, bids } = depthOf(s);
  const max = [...asks, ...bids].reduce((m, r) => (r.cumulative > m ? r.cumulative : m), 0n);
  const width = (r: DepthRow) => (max > 0n ? Number((r.cumulative * 1000n) / max) / 10 : 0);
  const spread = spreadOf(s);
  const row = (r: DepthRow, kind: "ask" | "bid") => {
    const o = r.order;
    const title = [
      `${o.ref.txHash}#${o.ref.outputIndex}`,
      o.minFill > 1n ? `min fill ${o.minFill}` : null,
      o.validUntil !== null ? `until ${formatDateTime(o.validUntil)}` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <tr key={`${o.ref.txHash}#${o.ref.outputIndex}`} className={`ladder-${kind}`} title={title}>
        <td className="mono px" style={{ ["--w" as string]: `${width(r)}%` }}>
          {formatPrice(r.price)} <span className="pct">{formatImplied(r.price, unit)}</span>
        </td>
        <td className="num mono">{formatCount(r.size)}</td>
        <td className="num mono muted">{formatCount(r.cumulative)}</td>
        <td className="who">{o.mine ? <span className="tag mine">you</span> : <span className="muted small">{shortHex(o.owner.hash, 4, 2)}</span>}</td>
      </tr>
    );
  };
  return (
    <div className="book-side">
      <div className="row between book-head">
        <strong>{sideLabel(side)}</strong>
        <span className="small muted">
          {spread ? `spread ${formatPrice(spread)}` : asks.length + bids.length === 0 ? "no orders" : "one-sided"}
        </span>
      </div>
      <div className="row gap book-best">
        <div>
          <div className="label">Best bid</div>
          <div className="mono bid">
            {s.bid?.price ? `${formatPrice(s.bid.price)} × ${formatCount(sizeAt(s.bids, s.bid.price))} (${formatImplied(s.bid.price, unit)})` : "—"}
          </div>
        </div>
        <div>
          <div className="label">Best ask</div>
          <div className="mono ask">
            {s.ask?.price ? `${formatPrice(s.ask.price)} × ${formatCount(sizeAt(s.asks, s.ask.price))} (${formatImplied(s.ask.price, unit)})` : "—"}
          </div>
        </div>
      </div>
      <table className="table ladder">
        <thead>
          <tr>
            <th>Price</th>
            <th className="num">Size</th>
            <th className="num">Total</th>
            <th className="num">
              <span className="sr-only">Owner</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {[...asks].reverse().map((r) => row(r, "ask"))}
          <tr className="ladder-mid">
            <td colSpan={4} className="small muted">
              {asks.length === 0 && bids.length === 0 ? "Empty book" : spread ? `Spread ${formatPrice(spread)} ${symbol}` : "—"}
            </td>
          </tr>
          {bids.map((r) => row(r, "bid"))}
        </tbody>
      </table>
    </div>
  );
}

const isEmpty = (b: OrderBook): boolean =>
  b.yes.asks.length + b.yes.bids.length + b.no.asks.length + b.no.bids.length === 0;

/**
 * Why a trading market's book has no orders, and what a visitor can do. On a
 * tUSD market anyone can mint sets and quote; on any other collateral only a
 * wallet that holds it can, and the demo's market maker holds only tUSD.
 */
export function emptyBookNote(symbol: string, collateral?: AssetClass): string {
  if (collateral && !isFaucetAsset(collateral)) {
    return (
      `No orders yet. This market's collateral is ${symbol}, and the demo's market maker holds only tUSD, so ` +
      `nobody has quoted it. A wallet that holds ${symbol} can mint sets in the Trade panel and place orders on both sides.`
    );
  }
  return "No orders yet. Mint sets in the Trade panel, then place an order on either side.";
}

export function OrderBookCard({
  venue,
  book,
  error,
  loading,
  trading,
  symbol,
  unit,
  collateral,
}: {
  venue: VenueStatus;
  book: OrderBook | undefined;
  error: string | null;
  loading: boolean;
  /** Whether the market is still before its cutoff (orders expire there). */
  trading: boolean;
  /** What the market's collateral is called. */
  symbol: string;
  /** What a complete set pays: a price divided by it is the implied probability. */
  unit: bigint;
  collateral?: AssetClass;
}) {
  if (!venue.deployed) {
    return (
      <div className="card">
        <h2>Order book</h2>
        <p className="muted">Order book not deployed on this network.</p>
        <p className="muted small">{venue.reason}</p>
      </div>
    );
  }
  return (
    <div className="card">
      <h2>Order book</h2>
      <p className="small muted book-note">{bookPriceNote(unit, collateral)}</p>
      {error && <p className="err small">{error}</p>}
      {loading && !book && <p className="muted small">Loading the book…</p>}
      {book && (
        <>
          <div className="book-grid">
            <Ladder side="Yes" s={book.yes} symbol={symbol} unit={unit} />
            <Ladder side="No" s={book.no} symbol={symbol} unit={unit} />
          </div>
          {!trading && (
            <p className="muted small">
              Orders on position tokens expire at the market's cutoff, so this book no longer trades. Owners cancel
              expired orders from their portfolio to take back what is left and the proceeds.
            </p>
          )}
          {trading && isEmpty(book) && <p className="muted small book-empty">{emptyBookNote(symbol, collateral)}</p>}
          {book.expired > 0 && trading && (
            <p className="muted small">{book.expired} expired order(s) not shown.</p>
          )}
        </>
      )}
    </div>
  );
}
