// Maps the SDK's L1 venue reads and quotes (verdict-off-chain readers.ts and
// parts.ts) to the UI types in ../types.ts. Pure: no I/O, unit-tested with
// orders encoded by the SDK's codecs.

import {
  bestBidAsk,
  type BookLevel,
  type Credential as SdkCredential,
  inMarket,
  type OrderUtxo,
  plutusAddressFromBech32,
  sameCredential,
  type SideBook,
  type TradeOption,
  type TradeQuote as SdkTradeQuote,
} from "verdict-off-chain";

import type { TradeRequest } from "../client";
import { VerdictError } from "../client";
import type { BookSide, OrderBook, OrderView, PosixMs, RouteOption, RouteQuote, TradeQuote } from "../types";
import { optionsFromError } from "../venue";
import { routeCurveOf } from "./liquidity";
import { credentialOf, outRefOf } from "./map";

/** The payment credential orders of `address` are owned by (a key; script owners are not supported here). */
export function ownerOf(address: string): SdkCredential {
  let payment: SdkCredential;
  try {
    payment = plutusAddressFromBech32(address).payment;
  } catch {
    throw new VerdictError("The wallet's address could not be read.");
  }
  if (payment.kind !== "key") {
    throw new VerdictError("Orders are owned by a payment key; this wallet's address is a script address.");
  }
  return payment;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

export interface OrderViewOptions {
  /** Full ids of the markets an order may trade (to name its market). */
  marketIds?: readonly string[];
  /** The viewer's credential, to mark the orders they own. */
  viewer?: SdkCredential | null;
}

export function orderViewOf(o: OrderUtxo, opts: OrderViewOptions = {}): OrderView {
  const d = o.datum;
  const b = o.book;
  // min_fill counts offer units: tokens for an ask, collateral for a bid.
  const minFill = b?.kind === "bid" ? ceilDiv(d.minFill * d.priceNum, d.priceDen) : d.minFill;
  return {
    ref: outRefOf(o.utxo),
    marketId: b ? ((opts.marketIds ?? []).find((id) => inMarket(b, id)) ?? null) : null,
    side: b?.side ?? null,
    kind: b?.kind ?? null,
    collateral: b ? { policy: b.collateral.policy, name: b.collateral.name } : null,
    price: b ? { num: b.price.num, den: b.price.den } : null,
    size: b?.size ?? 0n,
    minFill,
    validUntil: d.validUntil,
    owner: credentialOf(d.owner),
    offered: o.offered,
    proceeds: o.proceeds,
    lovelace: o.lovelace,
    mine: !!opts.viewer && sameCredential(d.owner, opts.viewer),
  };
}

/** Whether an order can still be filled at `now` (its valid_until has not passed). */
export function isLive(o: OrderUtxo, now: PosixMs): boolean {
  return o.datum.validUntil === null || o.datum.validUntil > now;
}

/**
 * A market's YES and NO books from its orders (`listOrders` with the market
 * filter): live orders only, ranked by the SDK's `bestBidAsk`.
 */
export function bookOf(orders: OrderUtxo[], marketId: string, now: PosixMs, viewer?: SdkCredential | null): OrderBook {
  const live = orders.filter((o) => isLive(o, now));
  const top = bestBidAsk(live, marketId);
  const opts = { marketIds: [marketId.toLowerCase()], viewer };
  const side = (s: SideBook): BookSide => {
    const view = (l: BookLevel | null) => (l ? orderViewOf(l.order, opts) : null);
    return { bid: view(s.bid), ask: view(s.ask), bids: s.bids.map((l) => view(l)!), asks: s.asks.map((l) => view(l)!) };
  };
  return { marketId: marketId.toLowerCase(), yes: side(top.yes), no: side(top.no), expired: orders.length - live.length };
}

function routeOf(o: TradeOption, networkId: number): RouteOption {
  if ("error" in o) return { route: o.route, error: o.error };
  return routeQuoteOf(o, networkId);
}

function routeQuoteOf(q: SdkTradeQuote, networkId: number): RouteQuote {
  return {
    route: q.route,
    collateral: q.collateral,
    lovelace: q.lovelace,
    fills: q.fills.map((f) => ({ ref: outRefOf(f.order.utxo), take: f.take, give: f.give })),
    ...(q.curveTrade ? { curve: routeCurveOf(q.curveTrade, networkId) } : {}),
  };
}

/** A quote from `buyParts` / `sellParts`; `networkId` spells a curve owner's address. */
export function quoteOf(q: SdkTradeQuote & { options: TradeOption[] }, req: TradeRequest, networkId = 0): TradeQuote {
  return {
    action: req.action,
    side: req.side,
    qty: req.qty,
    chosen: routeQuoteOf(q, networkId),
    options: q.options.map((o) => routeOf(o, networkId)),
    error: null,
  };
}

/** A quote for a trade no route can fill, from the SDK's "No route …" error. */
export function quoteFromError(e: unknown, req: TradeRequest): TradeQuote {
  const message = e instanceof Error ? e.message : String(e);
  const options = optionsFromError(message);
  return {
    action: req.action,
    side: req.side,
    qty: req.qty,
    chosen: null,
    options: options ?? [],
    error: options ? null : message,
  };
}
