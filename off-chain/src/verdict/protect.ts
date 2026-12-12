// Price cover for ADA holders (spec §13): a holder worried that ADA falls
// below a price by a date buys NO on a market that asks "Will ADA/USD be at
// or above X at <date>?". Each NO pays one unit of collateral if ADA ends
// below X, nothing otherwise; the price paid for it now is the premium. This
// is price cover, not a promise from anyone: the payout is the market's
// collateral, locked when the tokens were minted.
//
// The buyer side is the one-signature buy (buyParts, side NO), quoted from
// the live book. The writer side mints complete sets and rests NO asks at a
// premium in one transaction, keeping the YES (writeCoverParts).
// Browser-safe.

import type { UTxO } from "@meshsdk/core";

import {
  type Action,
  buyParts,
  mintSetParts,
  placeOrderParts,
  type TradeQuote,
  type VerdictContext,
  type Window,
} from "./parts.js";
import { collateralUnit, fee, type MarketUtxo, type OrderUtxo, type PoolUtxo } from "./readers.js";
import { type AdaUsdTerms, adaUsdTerms } from "./resolution.js";
import type { QuestionDoc } from "./question.js";
import { noName, type VerdictScripts } from "./scripts.js";
import type { AssetClass, Credential, OrderDatum } from "./types.js";

/** USD prices are compared at the question's own precision: 12 decimals. */
const SCALE = 10n ** 12n;

/** A decimal USD price ("0.2950") at 10^-12; null when it is not one. */
export function usdPrice(s: string): bigint | null {
  const m = /^([0-9]{1,6})(?:\.([0-9]{1,12}))?$/.exec(s.trim());
  if (!m) return null;
  return BigInt(m[1]!) * SCALE + BigInt((m[2] ?? "").padEnd(12, "0"));
}

const usdText = (v: bigint, places = 4) => {
  const q = 10n ** BigInt(12 - places);
  const r = (v + q / 2n) / q;
  const s = r.toString().padStart(places + 1, "0");
  return `${s.slice(0, -places)}.${s.slice(-places)}`;
};

// ------------------------------------------------------------------ finding a market

/** What the finder needs to know of a market. */
export type CoverCandidate = {
  marketId: string;
  /** The question document, and whether it hashes to the market's question hash. */
  question: QuestionDoc | null;
  questionVerified: boolean;
  /** Open, and before its cutoff: new positions can still be bought. */
  tradable: boolean;
  collateral: AssetClass;
  /** Set when the app's checks found a trap in the market's terms (an unknown resolver, an observation outside its windows, ...). */
  warnings?: readonly string[];
};

export type CoverRequest = {
  /** The holding, in lovelace. */
  holding: bigint;
  /** The price the holder is worried about, in USD ("0.30"). */
  worry: string;
  /** The date the holder cares about (POSIX ms). */
  date: number;
};

export type CoverMatch = {
  marketId: string;
  terms: AdaUsdTerms;
  /** The market's threshold is the worry price, and it observes on the same UTC day. */
  exact: boolean;
  /** (threshold − worry) / worry, in basis points: positive when the cover pays in more cases than asked. */
  thresholdGapBps: number;
  /** observeAt − date (ms). */
  dateGapMs: number;
};

export type FindCoverOptions = {
  /** Collaterals priced in US dollars (the deployment's tUSD, USDCx): only those markets pay a USD amount. */
  usdCollaterals: readonly AssetClass[];
  /** Widest threshold gap offered, in basis points (default 1000: 10%). */
  maxThresholdGapBps?: number;
  /** Widest date gap offered (default 3 days). */
  maxDateGapMs?: number;
};

const DAY = 86_400_000;
const utcDay = (t: number) => Math.floor(t / DAY);

/**
 * Markets that cover "ADA below `worry` on `date`", best at the top: an exact
 * match (same threshold, same UTC day), then the nearest date, then the
 * nearest threshold. Only verified ADA/USD threshold questions, on markets
 * that still trade, in a US dollar collateral, with no warnings. An empty
 * list means no market covers it.
 */
export function findCover(cands: readonly CoverCandidate[], req: CoverRequest, opts: FindCoverOptions): CoverMatch[] {
  const worry = usdPrice(req.worry);
  if (worry === null || worry <= 0n) throw new Error(`Not a USD price: ${req.worry}`);
  const maxBps = opts.maxThresholdGapBps ?? 1000;
  const maxDate = opts.maxDateGapMs ?? 3 * DAY;
  const usd = new Set(opts.usdCollaterals.map(collateralUnit));
  const out: CoverMatch[] = [];
  for (const c of cands) {
    if (!c.tradable || !c.questionVerified || !c.question || (c.warnings?.length ?? 0) > 0) continue;
    if (!usd.has(collateralUnit(c.collateral))) continue;
    const terms = adaUsdTerms(c.question);
    if (!terms) continue;
    const t = usdPrice(terms.threshold);
    if (t === null) continue;
    const gapBps = Number(((t - worry) * 10_000n) / worry);
    const dateGapMs = terms.observeAt - req.date;
    if (Math.abs(gapBps) > maxBps || Math.abs(dateGapMs) > maxDate) continue;
    out.push({ marketId: c.marketId, terms, exact: t === worry && utcDay(terms.observeAt) === utcDay(req.date), thresholdGapBps: gapBps, dateGapMs });
  }
  return out.sort(
    (a, b) =>
      Number(b.exact) - Number(a.exact) ||
      Math.abs(a.dateGapMs) - Math.abs(b.dateGapMs) ||
      Math.abs(a.thresholdGapBps) - Math.abs(b.thresholdGapBps) ||
      (a.marketId < b.marketId ? -1 : 1),
  );
}

/** Tokens that pay `payout` (collateral base units) or more, at one unit each. */
export const coverTokensFor = (payout: bigint, unit: bigint) => (payout <= 0n ? 0n : (payout + unit - 1n) / unit);

/** A payout that tops a holding back up to the worry price after a fall of `dropBps` below it. */
export function suggestedPayout(holding: bigint, worry: string, dropBps = 1000): bigint {
  const w = usdPrice(worry);
  if (w === null) throw new Error(`Not a USD price: ${worry}`);
  // lovelace · USD/ADA = USD · 10^6 base units.
  return (holding * w * BigInt(dropBps)) / 10_000n / SCALE;
}

// ------------------------------------------------------------------ the buyer

export type CoverQuote = TradeQuote & {
  /** NO tokens bought. */
  qty: bigint;
  /** What the cover pays if ADA ends below the threshold (qty · unit). */
  payout: bigint;
  /** What it costs now, collateral base units (the trade's net cost; a mint route includes its fee). */
  premium: bigint;
  /** The premium as a share of the payout, in basis points. */
  premiumBps: number;
};

/**
 * Quote cover for `payout` (rounded up to whole tokens) on a market, from
 * its live book: the one-signature buy of NO (`buyParts`), by whichever route
 * is cheaper. The returned parts buy it; `maxPremium` caps what they may pay.
 */
export function quoteCover(
  ctx: VerdictContext,
  p: {
    market: MarketUtxo;
    payout: bigint;
    orders: OrderUtxo[];
    pools: PoolUtxo[];
    settings?: UTxO;
    now: number;
    maxPremium?: bigint;
  },
): CoverQuote & Action {
  const unit = p.market.datum.unit;
  const qty = coverTokensFor(p.payout, unit);
  if (qty <= 0n) throw new Error("Choose a payout above zero");
  const r = buyParts(ctx, {
    market: p.market,
    side: "No",
    qty,
    orders: p.orders,
    pools: p.pools,
    settings: p.settings,
    now: p.now,
    ...(p.maxPremium !== undefined ? { maxPrice: { num: p.maxPremium, den: qty } } : {}),
  });
  const { options: _o, ...quote } = r;
  const payout = qty * unit;
  return { ...quote, qty, payout, premium: r.collateral, premiumBps: Number((r.collateral * 10_000n) / payout) };
}

export type PayoffRow = {
  /**
   * ADA/USD at the observation, 4 decimals; "void" when the market voids (a
   * dispute nobody decides, a void decision, the void rule), "timeout" when
   * nobody proposes a result before its resolution timeout. In both, each
   * token pays half a unit (K7, K8).
   */
  case: string;
  /** The holding's value then, collateral base units (null for "void" and "timeout": the price is not known). */
  holding: bigint | null;
  /** What the cover pays. */
  coverPays: bigint;
  /** The holding plus the cover, less the premium. */
  withCover: bigint | null;
};

/**
 * The buyer's payoff at a ladder of ADA prices around the threshold (half of
 * it up to a quarter above, the worry price included), if the market voids,
 * and if nobody proposes a result in time. As the redemption pays (K5–K8,
 * readers.payoutOf): below the threshold the market ends No and each token
 * pays one unit; at or above it ends Yes and pays nothing; void and a timeout
 * pay half a unit each.
 */
export function coverPayoff(p: { holding: bigint; threshold: string; worry?: string; qty: bigint; unit: bigint; premium: bigint; prices?: string[] }): PayoffRow[] {
  const t = usdPrice(p.threshold);
  if (t === null) throw new Error(`Not a USD price: ${p.threshold}`);
  const ladder = p.prices?.map((x) => usdPrice(x)) ?? [5000n, 7500n, 9000n, 9900n, 10_000n, 11_000n, 12_500n].map((bps) => (t * bps) / 10_000n);
  const w = p.worry ? usdPrice(p.worry) : null;
  const prices = [...new Set([...ladder.filter((x): x is bigint => x !== null), ...(w !== null ? [w] : [])])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const rows: PayoffRow[] = prices.map((price) => {
    const holding = (p.holding * price) / SCALE;
    const coverPays = price < t ? p.qty * p.unit : 0n;
    return { case: usdText(price), holding, coverPays, withCover: holding + coverPays - p.premium };
  });
  rows.push({ case: "void", holding: null, coverPays: (p.qty * p.unit) / 2n, withCover: null });
  rows.push({ case: "timeout", holding: null, coverPays: (p.qty * p.unit) / 2n, withCover: null });
  return rows;
}

// ------------------------------------------------------------------ the writer

/**
 * One transaction for a cover writer: mint `sets` complete sets and rest an
 * ask for all their NO at `premium` collateral base units each, owned by
 * `owner`. The writer keeps the YES. A premium of a unit or more is refused:
 * the buyer would pay more than the cover can ever pay.
 */
export function writeCoverParts(
  ctx: VerdictContext,
  p: {
    market: MarketUtxo;
    settings: UTxO;
    pools: PoolUtxo[];
    sets: bigint;
    premium: bigint;
    owner: Credential;
    now: number;
    minFill?: bigint;
    validUntil?: number | null;
    ttlMs?: number;
  },
): Action & { deposit: bigint; ask: OrderDatum; lovelace: bigint } {
  const md = p.market.datum;
  if (p.sets <= 0n) throw new Error("Write at least one set");
  if (p.premium <= 0n || p.premium >= md.unit) throw new Error(`The premium must be above 0 and below the unit (${md.unit})`);
  const mint = mintSetParts(ctx, { market: p.market, settings: p.settings, pools: p.pools, k: p.sets, now: p.now, ttlMs: p.ttlMs });
  const no: AssetClass = { policy: ctx.scripts.pool.hash, name: noName(md.marketId) };
  const ask = placeOrderParts(ctx, {
    owner: p.owner,
    offer: no,
    amount: p.sets,
    ask: md.collateral,
    price: { num: p.premium, den: 1n },
    minFill: p.minFill,
    validUntil: p.validUntil,
    market: md,
    now: p.now,
  });
  return {
    parts: [mint.parts, ask.parts],
    window: mergeWindows(mint.window, ask.window),
    deposit: p.sets * md.unit + fee(p.sets, md.unit, md.mintFeeBps),
    ask: ask.datum,
    lovelace: ask.lovelace,
  };
}

function mergeWindows(a: Window, b: Window): Window {
  const from = a.from === undefined ? b.from : b.from === undefined ? a.from : Math.max(a.from, b.from);
  const until = a.until === undefined ? b.until : b.until === undefined ? a.until : Math.min(a.until, b.until);
  return { ...(from !== undefined ? { from } : {}), ...(until !== undefined ? { until } : {}), ...(a.fixedUntil || b.fixedUntil ? { fixedUntil: true } : {}) };
}

export type WriterRow = { case: "above" | "below" | "void" | "timeout" | "unfilled"; writerNet: bigint };

/**
 * The writer's net result per outcome, if every ask fills (and if none
 * does, then cancelled and burnt back): it paid `sets · unit` plus the mint
 * fee, received the premiums, and holds the YES.
 */
export function writerPayoff(p: { sets: bigint; unit: bigint; premium: bigint; mintFeeBps: number }): WriterRow[] {
  const deposit = p.sets * p.unit + fee(p.sets, p.unit, p.mintFeeBps);
  const premiums = p.sets * p.premium;
  return [
    { case: "above", writerNet: premiums + p.sets * p.unit - deposit },
    { case: "below", writerNet: premiums - deposit },
    { case: "void", writerNet: premiums + (p.sets * p.unit) / 2n - deposit },
    { case: "timeout", writerNet: premiums + (p.sets * p.unit) / 2n - deposit },
    { case: "unfilled", writerNet: p.sets * p.unit - deposit },
  ];
}

/** The NO unit of a market, for reading a writer's or buyer's balance. */
export const coverUnit = (scripts: VerdictScripts, marketId: string) => scripts.pool.hash + noName(marketId);
