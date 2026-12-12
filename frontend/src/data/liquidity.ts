// Curves, wrapped ADA and collect orders as the app sees them (spec §5,
// `curve`, `wrapped_ada`, and "Collect orders" under `order`). The chain
// client implements LiquidityClient; a client that does not (the demo's mock)
// has no curves and no collect orders, and the screens that need them render
// nothing. Pure helpers only, no I/O; the arithmetic is the SDK's.

import { collectPrice, DEFAULT_COLLECT_TIP_BPS, MAX_CURVE_FEE_BPS } from "verdict-off-chain";

import type { ActionContext, VerdictClient } from "./client";
import type { CurveView, Hex, Market, OrderView, OutRef, Price, Side, TxHash } from "./types";

/** Open a curve from complete sets the wallet holds. */
export interface OpenCurveRequest {
  marketId: Hex;
  sets: bigint;
  /** YES's starting price as a share of the unit, in basis points (1 to 9999). */
  priceBps: number;
  /** Fee on what each trade pays in, in basis points (0 to 1000). */
  feeBps: number;
}

/** Leave a collect order: an ask of all of `qty` at 0.99 of the unit, valid until the claim deadline. */
export interface CollectOrderRequest {
  marketId: Hex;
  side: Side;
  qty: bigint;
}

export interface LiquidityClient {
  /** The market's curves, each checked as the router checks it (CR1), from the best price for YES down. */
  curvesOf(marketId: Hex, viewer?: string | null): Promise<CurveView[]>;
  openCurve(ctx: ActionContext, req: OpenCurveRequest): Promise<TxHash>;
  closeCurve(ctx: ActionContext, ref: OutRef): Promise<TxHash>;
  placeCollectOrder(ctx: ActionContext, req: CollectOrderRequest): Promise<TxHash>;
}

/** The client's curve and collect-order actions, or null when it has none (the demo). */
export function liquidityOf(client: VerdictClient): LiquidityClient | null {
  const c = client as Partial<LiquidityClient>;
  return typeof c.curvesOf === "function" &&
    typeof c.openCurve === "function" &&
    typeof c.closeCurve === "function" &&
    typeof c.placeCollectOrder === "function"
    ? (client as unknown as LiquidityClient)
    : null;
}

/** The sizes a curve's cost is shown for. One YES cannot come through a curve: a buy mints at least one set and takes at least one YES from it. */
export const CURVE_SIZES = [10n, 100n] as const;

export { MAX_CURVE_FEE_BPS };

/** A collect order's tip to the keeper, in basis points of the unit (the SDK's default, 1%). */
export const COLLECT_TIP_BPS = DEFAULT_COLLECT_TIP_BPS;

/** A collect order's price per token: the unit less the tip, exactly (the SDK's `collectPrice`). */
export function collectPriceOf(unit: bigint): Price {
  return collectPrice({ unit }, COLLECT_TIP_BPS);
}

/**
 * Whether one of the holder's orders is a collect order of `market`: an ask
 * of the market's YES or NO at exactly the collect price, valid past the
 * cutoff (an ordinary ask expires at the cutoff at the latest).
 */
export function isCollectOrder(o: OrderView, market: Market): boolean {
  if (o.kind !== "ask" || o.marketId !== market.datum.marketId || !o.price || o.validUntil === null) return false;
  if (o.validUntil <= market.datum.cutoff) return false;
  const c = collectPriceOf(market.datum.unit);
  return o.price.num * c.den === c.num * o.price.den;
}

/** "0.6" or ".6" as basis points of the unit within 1..9999, or null. */
export function parseShareBps(input: string): number | null {
  const m = /^0?\.(\d{1,4})$/.exec(input.trim());
  if (!m) return null;
  const bps = Number(m[1]!.padEnd(4, "0"));
  return bps >= 1 && bps <= 9_999 ? bps : null;
}

/** A fee as a percentage ("0.3") in basis points within 0..1000, or null. */
export function parseFeeBps(input: string): number | null {
  const m = /^(\d{1,2})(?:\.(\d{1,2}))?$/.exec(input.trim());
  if (!m) return null;
  const bps = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0") || "0");
  return bps <= MAX_CURVE_FEE_BPS ? bps : null;
}
