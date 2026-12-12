// The demo order book: limit orders held in memory, in the same form as the
// on-chain OrderDatum (offer, ask, price as units of ask per unit of offer,
// min_fill in offer units), and the same fill arithmetic and route choice as
// the SDK's buyParts / sellParts (off-chain/src/verdict/parts.ts), so the
// demo quotes behave like the chain's.

import { mintCostOf } from "../phase";
import type {
  BookSide,
  Credential,
  Hex,
  Market,
  OrderBook,
  OrderKind,
  OrderView,
  OutRef,
  PosixMs,
  RouteOption,
  RouteQuote,
  Side,
  TradeQuote,
  TradeRoute,
} from "../types";
import { otherSide } from "../venue";
import { demoHex } from "./fixtures";

export interface MockOrder {
  ref: OutRef;
  marketId: Hex;
  /** Owner's address (demo accounts are plain strings). */
  owner: string;
  side: Side;
  kind: OrderKind;
  /** Units of the asked asset per unit of the offered one (the datum's price). */
  priceNum: bigint;
  priceDen: bigint;
  /** In offer units. */
  minFill: bigint;
  validUntil: PosixMs | null;
  /** Offer left: tokens (ask) or collateral (bid). */
  offered: bigint;
  /** Ask units collected: collateral (ask) or tokens (bid). */
  proceeds: bigint;
  lovelace: bigint;
}

/** Lovelace a placed order locks (about what the SDK's fullest-continuation minimum comes to). */
export const ORDER_LOVELACE = 2_112_000n;

/** Lovelace a fresh pool output needs when a market has none (the mint route then opens one). */
export const FRESH_POOL_LOVELACE = 1_400_000n;

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** Ask units owed for taking `take` offer units (F3, rounded up). */
export const askFor = (o: MockOrder, take: bigint) => ceilDiv(take * o.priceNum, o.priceDen);

/** Most offer units `give` ask units pay for (rounded down). */
export const offerFor = (o: MockOrder, give: bigint) => (give * o.priceDen) / o.priceNum;

/** An ask of `qty` tokens at `price` base units each, or a bid for `qty` tokens at `price`. */
export function makeOrder(p: {
  ref: OutRef;
  marketId: Hex;
  owner: string;
  side: Side;
  kind: OrderKind;
  qty: bigint;
  price: bigint;
  minFill?: bigint;
  validUntil: PosixMs | null;
  /** Tokens already filled (the order is a continuation). */
  filled?: bigint;
}): MockOrder {
  const filled = p.filled ?? 0n;
  const minTokens = p.minFill ?? 1n;
  if (p.kind === "ask") {
    return {
      ref: p.ref,
      marketId: p.marketId,
      owner: p.owner,
      side: p.side,
      kind: "ask",
      priceNum: p.price,
      priceDen: 1n,
      minFill: minTokens,
      validUntil: p.validUntil,
      offered: p.qty - filled,
      proceeds: filled * p.price,
      lovelace: ORDER_LOVELACE,
    };
  }
  return {
    ref: p.ref,
    marketId: p.marketId,
    owner: p.owner,
    side: p.side,
    kind: "bid",
    priceNum: 1n,
    priceDen: p.price,
    minFill: minTokens * p.price,
    validUntil: p.validUntil,
    offered: (p.qty - filled) * p.price,
    proceeds: filled,
    lovelace: ORDER_LOVELACE,
  };
}

/** Collateral per token (the book price). */
export const bookPrice = (o: MockOrder) =>
  o.kind === "ask" ? { num: o.priceNum, den: o.priceDen } : { num: o.priceDen, den: o.priceNum };

/** Whole tokens the order still sells (ask) or buys (bid). */
export const sizeOf = (o: MockOrder) => (o.kind === "ask" ? o.offered : (o.offered * o.priceNum) / o.priceDen);

export const isLive = (o: MockOrder, now: PosixMs) => o.validUntil === null || o.validUntil > now;

/** A stand-in payment credential for a demo address. */
export const demoCredential = (address: string): Credential => ({ type: "VerificationKey", hash: demoHex("owner:" + address, 28) });

export function viewOf(o: MockOrder, viewer?: string | null): OrderView {
  return {
    ref: o.ref,
    marketId: o.marketId,
    side: o.side,
    kind: o.kind,
    collateral: null,
    price: bookPrice(o),
    size: sizeOf(o),
    minFill: o.kind === "ask" ? o.minFill : ceilDiv(o.minFill * o.priceNum, o.priceDen),
    validUntil: o.validUntil,
    owner: demoCredential(o.owner),
    offered: o.offered,
    proceeds: o.proceeds,
    lovelace: o.lovelace,
    mine: !!viewer && o.owner === viewer,
  };
}

const lessThan = (a: { num: bigint; den: bigint }, b: { num: bigint; den: bigint }) => a.num * b.den < b.num * a.den;

/** Best at the top: asks by lowest price, bids by highest; then by size (as the SDK's rankOrders). */
export function rank(orders: MockOrder[], kind: OrderKind): MockOrder[] {
  return [...orders].sort((a, b) => {
    const pa = bookPrice(a);
    const pb = bookPrice(b);
    if (lessThan(pa, pb)) return kind === "ask" ? -1 : 1;
    if (lessThan(pb, pa)) return kind === "ask" ? 1 : -1;
    const sa = sizeOf(a);
    const sb = sizeOf(b);
    return sa === sb ? 0 : sa > sb ? -1 : 1;
  });
}

type Book = Record<Side, { asks: MockOrder[]; bids: MockOrder[] }>;

/** A market's live book, ranked. */
export function bookOfMarket(orders: MockOrder[], marketId: Hex, now: PosixMs): Book {
  const live = orders.filter((o) => o.marketId === marketId && isLive(o, now) && sizeOf(o) > 0n);
  const side = (s: Side) => ({
    asks: rank(live.filter((o) => o.side === s && o.kind === "ask"), "ask"),
    bids: rank(live.filter((o) => o.side === s && o.kind === "bid"), "bid"),
  });
  return { Yes: side("Yes"), No: side("No") };
}

export function orderBookView(orders: MockOrder[], marketId: Hex, now: PosixMs, viewer?: string | null): OrderBook {
  const b = bookOfMarket(orders, marketId, now);
  const side = (s: Side): BookSide => {
    const bids = b[s].bids.map((o) => viewOf(o, viewer));
    const asks = b[s].asks.map((o) => viewOf(o, viewer));
    return { bid: bids[0] ?? null, ask: asks[0] ?? null, bids, asks };
  };
  const expired = orders.filter((o) => o.marketId === marketId && !isLive(o, now) && sizeOf(o) > 0n).length;
  return { marketId, yes: side("Yes"), no: side("No"), expired };
}

export interface MockFill {
  order: MockOrder;
  take: bigint;
  give: bigint;
}

/**
 * Take `qty` tokens from asks, best price down (the SDK's takeFromAsks). An ask
 * above `unit` per token is skipped: a token pays out at most `unit`, so
 * filling it is never a buy.
 */
export function takeFromAsks(asks: MockOrder[], qty: bigint, unit: bigint): { fills: MockFill[]; got: bigint; paid: bigint } {
  const fills: MockFill[] = [];
  let need = qty;
  let paid = 0n;
  for (const o of asks) {
    if (need === 0n) break;
    const take = need < o.offered ? need : o.offered;
    if (take < o.minFill && take !== o.offered) continue;
    const give = askFor(o, take);
    if (give > take * unit) continue;
    fills.push({ order: o, take, give });
    need -= take;
    paid += give;
  }
  return { fills, got: qty - need, paid };
}

/** Sell `qty` tokens into bids, best price down (the SDK's sellToBids). */
export function sellToBids(bids: MockOrder[], qty: bigint): { fills: MockFill[]; sold: bigint; received: bigint } {
  const fills: MockFill[] = [];
  let left = qty;
  let received = 0n;
  for (const o of bids) {
    if (left === 0n) break;
    const whole = askFor(o, o.offered);
    let give = left < whole ? left : whole;
    let take = offerFor(o, give);
    if (take > o.offered) take = o.offered;
    if (take <= 0n || (take < o.minFill && take !== o.offered)) continue;
    if (take === o.offered) give = askFor(o, take);
    fills.push({ order: o, take, give });
    left -= give;
    received += take;
  }
  return { fills, sold: qty - left, received };
}

/** A route with the fills that execute it. */
export type MockRoute = RouteQuote & { mockFills: MockFill[] };
type Considered = MockRoute | { route: TradeRoute; error: string };

export interface TradeContext {
  market: Market;
  orders: MockOrder[];
  now: PosixMs;
  paused: boolean;
}

/** Collateral base units an ADA counts for when routes are compared (the SDK's DEFAULT_ADA_PRICE). */
const ADA_PRICE = 1_000_000n;

function strip(o: Considered): RouteOption {
  if ("error" in o) return o;
  const { mockFills: _f, ...q } = o;
  return q;
}

/**
 * Every route of a buy or sell and the one taken (lowest cost for a buy,
 * highest proceeds for a sell, the book on a tie), as buyParts / sellParts.
 */
export function routeTrade(
  t: TradeContext,
  action: "buy" | "sell",
  side: Side,
  qty: bigint,
): { quote: TradeQuote; chosen: MockRoute | null } {
  const md = t.market.datum;
  const book = bookOfMarket(t.orders, md.marketId, t.now);
  const other = otherSide(side);
  const options: Considered[] = [];
  const fillsOf = (fs: MockFill[]) => fs.map((f) => ({ ref: f.order.ref, take: f.take, give: f.give }));

  if (action === "buy") {
    const a = takeFromAsks(book[side].asks, qty, md.unit);
    options.push(
      a.got < qty
        ? { route: "book", error: `the ${side} asks sell ${a.got} of ${qty}` }
        : { route: "book", collateral: a.paid, lovelace: 0n, fills: fillsOf(a.fills), mockFills: a.fills },
    );
    let mint: Considered;
    if (t.paused) mint = { route: "mint", error: "the protocol is paused" };
    else if (md.status.type !== "Open") mint = { route: "mint", error: "Minting is closed: the market is not Open" };
    else if (t.now > md.cutoff) mint = { route: "mint", error: `Window closed: the upper bound ${new Date(md.cutoff).toISOString()} has passed` };
    else {
      const b = sellToBids(book[other].bids, qty);
      mint =
        b.sold < qty
          ? { route: "mint", error: `the ${other} bids buy ${b.sold} of ${qty}` }
          : {
              route: "mint",
              collateral: mintCostOf(qty, md.unit, md.mintFeeBps) - b.received,
              lovelace: t.market.pools.length === 0 ? FRESH_POOL_LOVELACE : 0n,
              fills: fillsOf(b.fills),
              mockFills: b.fills,
            };
    }
    options.push(mint);
  } else {
    const b = sellToBids(book[side].bids, qty);
    options.push(
      b.sold < qty
        ? { route: "book", error: `the ${side} bids buy ${b.sold} of ${qty}` }
        : { route: "book", collateral: b.received, lovelace: 0n, fills: fillsOf(b.fills), mockFills: b.fills },
    );
    const a = takeFromAsks(book[other].asks, qty, md.unit);
    const received = qty * md.unit - a.paid;
    const pooled = t.market.pools.reduce((s, p) => s + p.collateral, 0n);
    let burn: Considered;
    if (t.now > md.claimDeadline) burn = { route: "burn", error: `Window closed: the upper bound ${new Date(md.claimDeadline).toISOString()} has passed` };
    else if (a.got < qty) burn = { route: "burn", error: `the ${other} asks sell ${a.got} of ${qty}` };
    else if (received <= 0n) burn = { route: "burn", error: `the ${other} asks cost ${a.paid}, at least the ${qty * md.unit} the sets pay` };
    else if (pooled < qty * md.unit) burn = { route: "burn", error: `Pools hold ${pooled}, short of the ${qty * md.unit} owed` };
    else burn = { route: "burn", collateral: received, lovelace: 0n, fills: fillsOf(a.fills), mockFills: a.fills };
    options.push(burn);
  }

  const viable = options.filter((o): o is MockRoute => !("error" in o));
  const score = (q: MockRoute) =>
    action === "buy" ? -(q.collateral * 1_000_000n + q.lovelace * ADA_PRICE) : q.collateral * 1_000_000n - q.lovelace * ADA_PRICE;
  const chosen = viable.length ? viable.reduce((x, y) => (score(y) > score(x) ? y : x)) : null;
  return {
    quote: {
      action,
      side,
      qty,
      chosen: chosen ? strip(chosen) as RouteQuote : null,
      options: options.map(strip),
      error: null,
    },
    chosen,
  };
}
