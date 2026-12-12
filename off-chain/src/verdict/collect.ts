// Collect orders: winnings that other people's transactions collect. A holder
// leaves an ask of their YES or NO at just under the unit (0.99 by default),
// valid until the claim deadline (CO1). Once the market is final, a keeper
// fills it and redeems the tokens in the same transaction (CO2), paying the
// order its price out of the payout and keeping the difference.
//
// It uses the order validator as it is. The order keeps a fill's proceeds in
// its own continuation (F1, F2), so the holder still cancels once to receive
// them (CO3); what the keeper changes is that the payout leaves the pools
// before the claim deadline, into an order only the holder controls, which
// has no deadline.
//
// See "Collect orders" under `order` in spec/verdict.md §5.

import { slotStart } from "@contracts-library/meshjs";

import {
  type Action,
  compose,
  DEFAULT_TTL_MS,
  fillOrderParts,
  lowerBound,
  placeOrderParts,
  redeemLowerBound,
  redeemParts,
  type VerdictContext,
} from "./parts.js";
import {
  askFor,
  asOrder,
  effective,
  inMarket,
  type MarketUtxo,
  type OrderUtxo,
  payoutOf,
  type PoolUtxo,
  type Rational,
  type Side,
} from "./readers.js";
import { noName, yesName } from "./scripts.js";
import type { Credential, MarketDatum } from "./types.js";

/** A collect order's default tip to the keeper: 1% of the unit per token. */
export const DEFAULT_COLLECT_TIP_BPS = 100;

/** The highest tip the SDK places: half the unit, past which a holder gives away more than a Void market pays. */
export const MAX_COLLECT_TIP_BPS = 5_000;

/** The price per token of a collect order: `unit · (10000 − tipBps) / 10000`, exactly. */
export function collectPrice(md: Pick<MarketDatum, "unit">, tipBps: number = DEFAULT_COLLECT_TIP_BPS): Rational {
  if (!Number.isInteger(tipBps) || tipBps <= 0 || tipBps > MAX_COLLECT_TIP_BPS) {
    throw new Error(`The tip must be a whole number of basis points within 1..${MAX_COLLECT_TIP_BPS}`);
  }
  return { num: md.unit * BigInt(10_000 - tipBps), den: 10_000n };
}

/**
 * Place a collect order (CO1): an ask of `qty` of `side` for the market's
 * collateral at collectPrice, valid until the claim deadline. The owner rules
 * of placeOrderParts apply.
 */
export function collectOrderParts(
  ctx: VerdictContext,
  p: {
    owner: Credential;
    market: MarketDatum;
    side: Side;
    qty: bigint;
    tipBps?: number;
    now: number;
    label?: string;
    allowScriptOwner?: boolean;
    openScripts?: readonly string[];
  },
): ReturnType<typeof placeOrderParts> {
  const md = p.market;
  if (p.now >= md.claimDeadline) throw new Error("The claim deadline has passed: nothing can be redeemed any more");
  const token = { policy: ctx.scripts.pool.hash, name: p.side === "Yes" ? yesName(md.marketId) : noName(md.marketId) };
  return placeOrderParts(ctx, {
    owner: p.owner,
    offer: token,
    amount: p.qty,
    ask: md.collateral,
    price: collectPrice(md, p.tipBps),
    market: md,
    now: p.now,
    validUntil: md.claimDeadline,
    expiry: "claimDeadline",
    label: p.label ?? `collect-${p.side}`,
    allowScriptOwner: p.allowScriptOwner,
    openScripts: p.openScripts,
  });
}

/** An ask the keeper can fill and redeem at a profit. */
export type Collectable = {
  order: OrderUtxo;
  side: Side;
  /** All of the order's tokens. */
  take: bigint;
  /** What the order is owed for them (F3, rounded up). */
  give: bigint;
  /** What the tokens redeem for. */
  payout: bigint;
  profit: bigint;
};

/** The lower bound a redeem of this market uses at `now`, or null once nothing can be redeemed. */
function redeemFrom(md: MarketDatum, now: number): number | null {
  if (now >= md.claimDeadline) return null;
  const min = redeemLowerBound(md);
  if (min !== null && min > now) return null;
  return lowerBound(now, min ?? undefined);
}

/**
 * The market's asks that redeem for more than they cost, whole, from the
 * most profitable down (CO2): only once the effective resolution is final at the redeem's
 * lower bound, and only orders that can still be filled. Every order must
 * trade this market's exact YES or NO against its exact collateral, as in
 * the router's book; anything else is skipped.
 */
export function collectables(ctx: VerdictContext, md: MarketDatum, orders: OrderUtxo[], now: number): Collectable[] {
  const from = redeemFrom(md, now);
  if (from === null) return [];
  const e = effective(md.status, md.resolutionTimeout, from);
  if (e.kind === "Pending") return [];
  const out: Collectable[] = [];
  for (const o of orders) {
    const fresh = asOrder(o.utxo, ctx.scripts, md.collateral);
    const book = fresh?.book;
    if (!fresh || !book || book.kind !== "ask" || !inMarket(book, md.marketId)) continue;
    const d = fresh.datum;
    if (d.validUntil !== null && slotStart(ctx.clock, d.validUntil) <= now) continue;
    const take = fresh.offered;
    const give = askFor(d, take);
    const payout = payoutOf(e, md.unit, book.side === "Yes" ? take : 0n, book.side === "No" ? take : 0n);
    if (payout === null || payout <= give) continue;
    out.push({ order: fresh, side: book.side, take, give, payout, profit: payout - give });
  }
  return out.sort((a, b) => (a.profit === b.profit ? 0 : a.profit > b.profit ? -1 : 1));
}

/**
 * Fill each collectable whole and redeem all their tokens in one
 * transaction (CO2): the payout pays every order its price, and the keeper
 * keeps `profit` in its change. One market per transaction (the accountant).
 */
export function collectFillParts(
  ctx: VerdictContext,
  p: { market: MarketUtxo; pools: PoolUtxo[]; picks: Collectable[]; now: number; ttlMs?: number },
): Action & { payout: bigint; paid: bigint; profit: bigint } {
  if (p.picks.length === 0) throw new Error("Nothing to collect");
  const md = p.market.datum;
  let yes = 0n;
  let no = 0n;
  let paid = 0n;
  const fills: Action[] = [];
  for (const c of p.picks) {
    if (!c.order.book || !inMarket(c.order.book, md.marketId)) throw new Error("A collect order of another market");
    if (c.side === "Yes") yes += c.take;
    else no += c.take;
    paid += c.give;
    fills.push(fillOrderParts(ctx, { order: c.order, take: c.take, give: c.give, now: p.now, ttlMs: p.ttlMs ?? DEFAULT_TTL_MS }));
  }
  const redeem = redeemParts(ctx, { market: p.market, pools: p.pools, yes, no, now: p.now, ttlMs: p.ttlMs });
  if (redeem.payout <= paid) throw new Error(`The tokens redeem for ${redeem.payout}, no more than the ${paid} the orders ask`);
  // compose writes one validity part; a later compose lifts it out again.
  return { payout: redeem.payout, paid, profit: redeem.payout - paid, window: {}, parts: compose(redeem, ...fills) };
}
