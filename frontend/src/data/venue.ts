// Pure helpers for the L1 order venue: prices, quote descriptions and book
// depth. No SDK and no I/O, so the mock and the chain client share them and
// they are unit-tested on their own.
//
// Prices are collateral base units per token. tUSD has 6 decimals, so a
// price of 620000 is 0.62 tUSD per token; with a 1 tUSD unit that is the
// probability.

import { collateralSymbol, formatAda, formatBps, formatCollateral, formatUnits, shortAddress } from "../lib/format";
import type {
  AssetClass,
  BookSide,
  OrderView,
  Price,
  RouteOption,
  RouteQuote,
  Side,
  TradeAction,
  TradeQuote,
  TradeRoute,
} from "./types";

export const PRICE_DECIMALS = 6;

/** A positive decimal price ("0.62") as collateral base units per token, or null. */
export function parsePrice(input: string): bigint | null {
  const m = /^(\d*)(?:\.(\d*))?$/.exec(input.trim());
  if (!m || (m[1] === "" && (m[2] ?? "") === "")) return null;
  const frac = m[2] ?? "";
  if (frac.length > PRICE_DECIMALS) return null;
  const v = BigInt(m[1] || "0") * 10n ** BigInt(PRICE_DECIMALS) + BigInt(frac.padEnd(PRICE_DECIMALS, "0") || "0");
  return v > 0n ? v : null;
}

/** A price (base units, or an exact ratio of them) as a decimal, rounded to 6 places, at least 2 shown. */
export function formatPrice(v: bigint | Price, minFraction = 2): string {
  const r = typeof v === "bigint" ? { num: v, den: 1n } : v;
  if (r.den === 0n) return "—";
  const neg = r.num < 0n !== r.den < 0n;
  const n = r.num < 0n ? -r.num : r.num;
  const d = r.den < 0n ? -r.den : r.den;
  const q = (n + d / 2n) / d;
  return (neg && q !== 0n ? "-" : "") + formatUnits(q, PRICE_DECIMALS, minFraction);
}

/** The average price of `collateral` over `qty` tokens. */
export function perToken(collateral: bigint, qty: bigint): Price {
  return { num: collateral, den: qty > 0n ? qty : 1n };
}

/** Whether `a <= b` for prices with positive denominators. */
export function priceAtMost(a: Price, b: Price): boolean {
  return a.num * b.den <= b.num * a.den;
}

export const otherSide = (s: Side): Side => (s === "Yes" ? "No" : "Yes");

export const sideLabel = (s: Side): string => (s === "Yes" ? "YES" : "NO");

/** Short label of a route for a trade. */
export function routeLabel(route: TradeRoute, action: TradeAction, side: Side, qty?: bigint): string {
  const n = qty !== undefined ? `${qty} ` : "";
  const other = sideLabel(otherSide(side));
  switch (route) {
    case "book":
      return action === "buy" ? `Order book: buy from ${sideLabel(side)} asks` : `Order book: sell into ${sideLabel(side)} bids`;
    case "mint":
      return `Mint ${n}set${qty === 1n ? "" : "s"}, sell ${n}${other}`;
    case "burn":
      return `Buy ${n}${other}, burn ${n}set${qty === 1n ? "" : "s"}`;
    case "curve":
      return action === "buy" ? `Curve: mint sets, sell the ${other} to a maker's curve` : `Curve: sell to a maker's curve, burn sets`;
  }
}

const SDK_SIDE = /\b(Yes|No)\b/g;
const upper = (s: string) => s.replace(SDK_SIDE, (x) => (x === "Yes" ? "YES" : "NO"));

/**
 * Why a route cannot fill a trade, in words a holder can act on. The SDK's
 * reasons are developer-facing ("the No bids buy 0 of 10"); unknown ones are
 * passed through.
 */
export function humanRouteError(route: TradeRoute, error: string, asset?: AssetClass): string {
  const e = error.trim();
  let m = /^the (Yes|No) (asks|bids) (sell|buy) (\d+) of (\d+)$/.exec(e);
  if (m) {
    const side = upper(m[1]!);
    const kind = m[2]!;
    const got = BigInt(m[4]!);
    if (got === 0n) return `there are no ${side} ${kind} to ${kind === "asks" ? "buy from" : "sell into"}`;
    return `the ${side} ${kind} ${kind === "asks" ? "offer" : "take"} only ${got} of ${m[5]}`;
  }
  m = /^the (Yes|No) asks cost (\d+), at least the (\d+) the sets pay$/.exec(e);
  if (m) {
    return `buying ${upper(m[1]!)} costs ${formatCollateral(BigInt(m[2]!), asset)}, at least the ${formatCollateral(BigInt(m[3]!), asset)} the sets pay back`;
  }
  m = /^Pools hold (\d+), short of the (\d+) owed$/.exec(e);
  if (m) return `the pools hold ${formatCollateral(BigInt(m[1]!), asset)}, short of the ${formatCollateral(BigInt(m[2]!), asset)} owed`;
  if (/^Window closed/.test(e)) {
    if (route === "curve") return "curves stop trading at the cutoff";
    return route === "mint" ? "minting closed at the cutoff" : route === "burn" ? "the claim deadline has passed" : "the orders have expired";
  }
  m = /^the curve cannot (supply any of|take) (\d+) (Yes|No)$/.exec(e);
  if (m) return `no curve is deep enough to ${m[1] === "take" ? "take" : "supply"} ${m[2]} ${upper(m[3]!)}`;
  if (/^Refusing curve:/.test(e)) return "a listed curve is not a curve of this market, so it was not used";
  if (/^no curve$/.test(e)) return "this market has no curve";
  if (/^no S_M settings UTxO given$/.test(e)) return "the market settings (S_M) could not be read";
  if (/^the protocol is paused$/.test(e)) return "new positions are paused by governance";
  if (/^Minting is closed/.test(e)) return "minting is closed: the market is no longer open";
  m = /^outside the price limit \((\d+)\)$/.exec(e);
  if (m) return `${formatCollateral(BigInt(m[1]!), asset)}, worse than the price limit`;
  return upper(e.replace(/\.$/, ""));
}

/**
 * The routes of an SDK "No route …" error ("No route buys 10 Yes: book: …;
 * mint: …"), or null when the message is not one.
 */
export function optionsFromError(message: string): { route: TradeRoute; error: string }[] | null {
  const m = /^No route (?:buys|sells) \d+ (?:Yes|No)(?: at or (?:below|above) \S+ per token)?: ([\s\S]*)$/.exec(message.trim());
  if (!m) return null;
  const parts = m[1]!.split(/; (?=(?:book|mint|burn|curve): )/);
  const out: { route: TradeRoute; error: string }[] = [];
  for (const p of parts) {
    const r = /^(book|mint|burn|curve): ([\s\S]*)$/.exec(p);
    if (!r) return null;
    out.push({ route: r[1] as TradeRoute, error: r[2]! });
  }
  return out.length ? out : null;
}

export const isQuote = (o: RouteOption): o is RouteQuote => !("error" in o);

export interface QuoteRow {
  label: string;
  value: string;
  strong?: boolean;
}

export interface QuoteSummary {
  /** Rows of the chosen route; empty when nothing fills the trade. */
  rows: QuoteRow[];
  /** Each other route: its cost, or why it is unavailable. */
  alternatives: string[];
  /** Why the trade cannot be filled, when it cannot. */
  error: string | null;
  /** Price protection for executing exactly this quote (its average price). */
  limit: Price | null;
}

// A trade can add ADA to the outputs it leaves at the market (the minimum ADA of
// a new pool or order). It is named only when there is some.
const ADA_ADDED = "ADA added to the market's outputs";

function costText(q: RouteQuote, qty: bigint, asset?: AssetClass): string {
  const lovelace = q.lovelace > 0n ? `, plus ${formatAda(q.lovelace)} added to the market's outputs` : "";
  return `${formatCollateral(q.collateral, asset)} (${formatPrice(perToken(q.collateral, qty))} per token${lovelace})`;
}

/** What a quote shows: the chosen route's totals, and every alternative's cost or why it is unavailable. `asset` is the market's collateral. */
export function describeQuote(q: TradeQuote, asset?: AssetClass): QuoteSummary {
  const label = (r: TradeRoute) => routeLabel(r, q.action, q.side, q.qty);
  const others = q.options.filter((o) => !q.chosen || o.route !== q.chosen.route);
  const alternatives = others.map((o) => {
    if (!isQuote(o)) return `${label(o.route)}: unavailable, ${humanRouteError(o.route, o.error, asset)}`;
    let delta = "";
    if (q.chosen) {
      const d = q.action === "buy" ? o.collateral - q.chosen.collateral : q.chosen.collateral - o.collateral;
      if (d > 0n) delta = `; ${formatCollateral(d, asset)} ${q.action === "buy" ? "more" : "less"}`;
      else if (d === 0n) delta = "; the same";
    }
    return `${label(o.route)}: ${costText(o, q.qty, asset)}${delta}`;
  });
  if (!q.chosen) {
    const why = q.options.filter((o) => !isQuote(o)).map((o) => humanRouteError(o.route, (o as { error: string }).error, asset));
    return {
      rows: [],
      alternatives,
      error: q.error ?? (why.length ? why.join("; ") : "No route can fill this trade."),
      limit: null,
    };
  }
  const c = q.chosen;
  const rows: QuoteRow[] = [
    { label: "Route", value: label(c.route) },
    // The curve a curve route trades with: whose it is and what it charges.
    ...(c.curve ? [{ label: "Curve", value: `maker ${shortAddress(c.curve.owner)}, ${formatBps(c.curve.feeBps)} fee` }] : []),
    { label: q.action === "buy" ? "You pay" : "You receive", value: formatCollateral(c.collateral, asset), strong: true },
    { label: "Per token", value: `${formatPrice(perToken(c.collateral, q.qty))} ${collateralSymbol(asset)}` },
    ...(c.lovelace > 0n ? [{ label: ADA_ADDED, value: formatAda(c.lovelace) }] : []),
    { label: "Orders filled", value: String(c.fills.length) },
  ];
  return { rows, alternatives, error: null, limit: perToken(c.collateral, q.qty) };
}

// ------------------------------------------------------------------ book depth

export interface DepthRow {
  order: OrderView;
  price: Price;
  size: bigint;
  /** Tokens up to and including this level, from the best price. */
  cumulative: bigint;
}

/** Depth ladders of one side: asks and bids from the best price down, with cumulative size. */
export function depthOf(side: BookSide): { asks: DepthRow[]; bids: DepthRow[] } {
  const ladder = (xs: OrderView[]) => {
    let cum = 0n;
    return xs
      .filter((o) => o.price !== null)
      .map((o) => {
        cum += o.size;
        return { order: o, price: o.price!, size: o.size, cumulative: cum };
      });
  };
  return { asks: ladder(side.asks), bids: ladder(side.bids) };
}

/** Best ask minus best bid, when both exist. */
export function spreadOf(side: BookSide): Price | null {
  if (!side.ask?.price || !side.bid?.price) return null;
  const a = side.ask.price;
  const b = side.bid.price;
  return { num: a.num * b.den - b.num * a.den, den: a.den * b.den };
}

/** Tokens the orders at price `p` offer together: several orders can rest at the best price. */
export function sizeAt(orders: OrderView[], p: Price): bigint {
  return orders.filter((o) => o.price && o.price.num * p.den === p.num * o.price.den).reduce((s, o) => s + o.size, 0n);
}

/** Fewest tokens the best bid and the best ask must each offer for the book to imply a probability. */
export const MIN_IMPLIED_SIZE = 10n;

/**
 * The YES mid price as a probability of `unit`, from a two-sided book only:
 * a best bid and a best ask, each offering at least `minSize` tokens at its
 * price. A lone ask (anyone can rest one at 0.95) implies nothing.
 */
export function impliedYesOf(yes: BookSide, unit: bigint, minSize: bigint = MIN_IMPLIED_SIZE): number | null {
  const bid = yes.bid?.price;
  const ask = yes.ask?.price;
  if (!bid || !ask || unit <= 0n) return null;
  if (sizeAt(yes.bids, bid) < minSize || sizeAt(yes.asks, ask) < minSize) return null;
  const v = (p: Price) => Number(p.num) / Number(p.den);
  const mid = (v(bid) + v(ask)) / 2;
  return Math.min(1, Math.max(0, mid / Number(unit)));
}
