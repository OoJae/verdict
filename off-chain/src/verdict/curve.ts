// Curves (`curve`): one UTxO of a maker's YES and NO of one market, traded at
// every size along a constant product with a fee (CV5). This module reads
// curves and does their arithmetic; the transaction parts (open, close,
// trade) and the router's curve route are in parts.ts.
//
// The arithmetic mirrors CV5 exactly: `curveAccepts` is the validator's
// inequality, and every quote is found by bisection on it, so the SDK never
// offers a trade the chain would refuse, and rounds in the maker's favour:
// the least a trader can pay in, the most they can take out.
//
// See `curve` in spec/verdict.md §5.

import type { IFetcher, UTxO } from "@meshsdk/core";

import { decodeCurveDatum, sameCredential } from "./codec.js";
import { isUnseen, quantityOf, type Rational, type Side } from "./readers.js";
import { curveScript, hasBundledBlueprint, noName, type ScriptInfo, type VerdictScripts, yesName } from "./scripts.js";
import type { Credential, CurveDatum } from "./types.js";

/** CV5: the highest fee a curve may charge, in basis points of what a trade pays in. */
export const MAX_CURVE_FEE_BPS = 1_000;

const BPS = 10_000n;

export type CurveInfo = ScriptInfo & { address: string };

const instances = new WeakMap<VerdictScripts, CurveInfo>();

/** The deployment's curve script (one instance serves every market), computed once per deployment. */
export function curveOf(scripts: VerdictScripts): CurveInfo {
  let c = instances.get(scripts);
  if (!c) {
    c = curveScript(scripts.outcome.hash, scripts.pool.hash, scripts.params.networkId);
    instances.set(scripts, c);
  }
  return c;
}

/** A curve the SDK will trade with (CR1). */
export type CurveUtxo = {
  utxo: UTxO;
  datum: CurveDatum;
  /** The curve's YES and NO reserves. */
  yes: bigint;
  no: bigint;
  lovelace: bigint;
};

/**
 * CV5, exactly as the validator states it: the reserves move from `x` YES and
 * `y` NO to `x2` and `y2`, all positive, and the product of the new reserves,
 * each less the fee on what came into it, is at least the old product.
 */
export function curveAccepts(x: bigint, y: bigint, x2: bigint, y2: bigint, feeBps: number): boolean {
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > MAX_CURVE_FEE_BPS) return false;
  if (x <= 0n || y <= 0n || x2 <= 0n || y2 <= 0n) return false;
  const f = BigInt(feeBps);
  const inX = x2 > x ? x2 - x : 0n;
  const inY = y2 > y ? y2 - y : 0n;
  return (x2 * BPS - inX * f) * (y2 * BPS - inY * f) >= x * y * BPS * BPS;
}

/**
 * A UTxO as a curve, or null (CR1): at this deployment's curve address, no
 * reference script, a datum that decodes with a fee within CV5's bound, and
 * nothing in it but lovelace and positive amounts of its market's exact YES
 * and NO. `marketId` also requires that market.
 */
export function asCurve(utxo: UTxO, scripts: VerdictScripts, marketId?: string): CurveUtxo | null {
  // The curve's address needs its compiled code: with no blueprint bundled there are no curves to read.
  if (!hasBundledBlueprint()) return null;
  const c = curveOf(scripts);
  if (utxo.output.address !== c.address || !utxo.output.plutusData || utxo.output.scriptRef) return null;
  let datum: CurveDatum;
  try {
    datum = decodeCurveDatum(utxo.output.plutusData);
  } catch {
    return null;
  }
  if (datum.marketId.length !== 64 || datum.feeBps < 0 || datum.feeBps > MAX_CURVE_FEE_BPS) return null;
  if (marketId !== undefined && datum.marketId !== marketId.toLowerCase()) return null;
  const yesUnit = scripts.pool.hash + yesName(datum.marketId);
  const noUnit = scripts.pool.hash + noName(datum.marketId);
  if (!utxo.output.amount.every((a) => a.unit === "lovelace" || a.unit === yesUnit || a.unit === noUnit)) return null;
  const yes = quantityOf(utxo, yesUnit);
  const no = quantityOf(utxo, noUnit);
  if (yes <= 0n || no <= 0n) return null;
  return { utxo, datum, yes, no, lovelace: quantityOf(utxo, "lovelace") };
}

export type CurveFilter = { marketId?: string; owner?: Credential };

/** Every curve at the deployment's curve address that CR1 accepts, optionally one market's or one owner's. */
export async function listCurves(fetcher: IFetcher, scripts: VerdictScripts, filter: CurveFilter = {}): Promise<CurveUtxo[]> {
  if (!hasBundledBlueprint()) return [];
  let utxos: UTxO[];
  try {
    utxos = await fetcher.fetchAddressUTxOs(curveOf(scripts).address);
  } catch (e) {
    if (isUnseen(e)) return [];
    throw e;
  }
  return utxos
    .map((u) => asCurve(u, scripts, filter.marketId))
    .filter((c): c is CurveUtxo => c !== null)
    .filter((c) => filter.owner === undefined || sameCredential(c.datum.owner, filter.owner));
}

/** The curve's reserves of `side` and of the other side. */
function reserves(c: Pick<CurveUtxo, "yes" | "no">, side: Side): { mine: bigint; other: bigint } {
  return side === "Yes" ? { mine: c.yes, other: c.no } : { mine: c.no, other: c.yes };
}

/** CV5 for reserves given by side: `side` moves from `mine` to `mine2`, the other side from `other` to `other2`. */
function acceptsBySide(side: Side, mine: bigint, other: bigint, mine2: bigint, other2: bigint, feeBps: number): boolean {
  return side === "Yes" ? curveAccepts(mine, other, mine2, other2, feeBps) : curveAccepts(other, mine, other2, mine2, feeBps);
}

/** The least `n` in [lo, hi] for which `ok(n)` holds, when `ok` only ever turns true as `n` grows; null when none does. */
function least(lo: bigint, hi: bigint, ok: (n: bigint) => boolean): bigint | null {
  if (lo > hi || !ok(hi)) return null;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (ok(mid)) hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}

/**
 * The marginal price of `side` on the curve, as a share of the unit: YES is
 * `no / (yes + no)` and NO is `yes / (yes + no)`, so the two add up to one.
 */
export function curvePrice(c: Pick<CurveUtxo, "yes" | "no">, side: Side): Rational {
  const { other } = reserves(c, side);
  return { num: other, den: c.yes + c.no };
}

/**
 * Buy `qty` of `side` through the curve: mint `sets` complete sets, give the
 * curve the `sets` tokens of the other side and take `qty - sets` of `side`
 * from it. `sets` is the least that CV5 allows; null when the curve cannot
 * supply any of the `qty` (it would leave its reserve empty).
 */
export function curveBuy(c: CurveUtxo, side: Side, qty: bigint): { sets: bigint; got: bigint } | null {
  if (qty <= 0n) return null;
  const { mine, other } = reserves(c, side);
  // The curve keeps at least one of `side`: qty - sets <= mine - 1.
  const lo = qty - mine + 1n > 1n ? qty - mine + 1n : 1n;
  const sets = least(lo, qty - 1n, (k) => acceptsBySide(side, mine, other, mine - (qty - k), other + k, c.datum.feeBps));
  return sets === null ? null : { sets, got: qty - sets };
}

/**
 * Sell `qty` of `side` through the curve: give it `give` tokens of `side`
 * for `qty - give` of the other side, then burn the `qty - give` complete
 * sets for the unit each. `give` is the least that CV5 allows; null when no
 * split works (the curve would run out of the other side).
 */
export function curveSell(c: CurveUtxo, side: Side, qty: bigint): { give: bigint; sets: bigint } | null {
  if (qty < 2n) return null;
  const { mine, other } = reserves(c, side);
  // The curve keeps at least one of the other side: qty - give <= other - 1.
  const lo = qty - other + 1n > 1n ? qty - other + 1n : 1n;
  const give = least(lo, qty - 1n, (s) => acceptsBySide(side, mine, other, mine + s, other - (qty - s), c.datum.feeBps));
  return give === null ? null : { give, sets: qty - give };
}

/**
 * The reserves that open a curve at `priceBps` (YES's price in basis points
 * of the unit, 1..9999) from `sets` complete sets: the side priced above one
 * half keeps all `sets` of its opposite token, and the other reserve is
 * scaled down so that `no / (yes + no)` is the price. The maker keeps the
 * tokens left over.
 */
export function openingReserves(sets: bigint, priceBps: number): { yes: bigint; no: bigint } {
  if (!Number.isInteger(priceBps) || priceBps <= 0 || priceBps >= 10_000) throw new Error("The price must be between 0 and 1, exclusive");
  if (sets <= 0n) throw new Error("A curve needs at least one set");
  const p = BigInt(priceBps);
  const q = BPS - p;
  const scaled = (n: bigint, num: bigint, den: bigint) => {
    const v = (n * num + den / 2n) / den;
    return v < 1n ? 1n : v;
  };
  // Price p = no / (yes + no): yes : no = (1 - p) : p.
  return p >= q ? { yes: scaled(sets, q, p), no: sets } : { yes: sets, no: scaled(sets, p, q) };
}
