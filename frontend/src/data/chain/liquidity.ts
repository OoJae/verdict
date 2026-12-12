// Maps the SDK's curves (verdict-off-chain curve.ts) to the UI's CurveView,
// and a `curve` route's trade to the quote's RouteCurve. Pure: no I/O,
// unit-tested with curves encoded by the SDK's codecs.

import {
  type Credential as SdkCredential,
  curveBuy,
  curvePrice,
  type CurveTrade,
  type CurveUtxo,
  type MarketDatum,
  plutusAddressToBech32,
  quoteMint,
  sameCredential,
} from "verdict-off-chain";

import { CURVE_SIZES } from "../liquidity";
import type { CurveView, RouteCurve } from "../types";
import { outRefOf } from "./map";

/** The address a curve's owner credential names: the payment part alone, on `networkId`. */
export function curveOwnerAddress(owner: SdkCredential, networkId: number): string {
  return plutusAddressToBech32({ payment: owner, stake: null }, networkId);
}

/**
 * A curve as the market page lists it. `costs` are what a buy of each size
 * of YES through this curve alone pays: the complete sets it mints, mint fee
 * included (the curve takes their NO for the rest of the YES, CV5).
 */
export function curveViewOf(
  c: CurveUtxo,
  md: MarketDatum,
  networkId: number,
  viewer: SdkCredential | null,
  sizes: readonly bigint[] = CURVE_SIZES,
): CurveView {
  const p = curvePrice(c, "Yes");
  return {
    ref: outRefOf(c.utxo),
    marketId: c.datum.marketId,
    owner: curveOwnerAddress(c.datum.owner, networkId),
    yes: c.yes,
    no: c.no,
    feeBps: c.datum.feeBps,
    yesPrice: { num: md.unit * p.num, den: p.den },
    costs: sizes.map((qty) => {
      const q = curveBuy(c, "Yes", qty);
      return { qty, collateral: q ? quoteMint(md, q.sets).deposit : null };
    }),
    lovelace: c.lovelace,
    mine: viewer !== null && sameCredential(c.datum.owner, viewer),
  };
}

/** From the cheapest YES down: the lowest marginal price, then the larger reserve. */
export function byYesPrice(a: CurveView, b: CurveView): number {
  const l = a.yesPrice.num * b.yesPrice.den;
  const r = b.yesPrice.num * a.yesPrice.den;
  if (l !== r) return l < r ? -1 : 1;
  return a.yes === b.yes ? 0 : a.yes > b.yes ? -1 : 1;
}

/** The curve a `curve` route trades with, for the quote. */
export function routeCurveOf(t: CurveTrade, networkId: number): RouteCurve {
  return { ref: outRefOf(t.curve.utxo), owner: curveOwnerAddress(t.curve.datum.owner, networkId), feeBps: t.curve.datum.feeBps, sets: t.sets };
}
