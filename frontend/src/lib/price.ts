// Prices as the book shows them. A price is collateral base units per token;
// a complete set pays one unit, so a price divided by the market's unit is the
// probability the book implies. With a 2 tUSD unit, 1.24 tUSD is 62%.

import type { AssetClass, Price } from "../data/types";
import { formatPrice } from "../data/venue";
import { formatCollateral, formatPercent } from "./format";

/** A price as a share of `unit`, between 0 and 1, or null when it cannot be worked out. */
export function impliedShare(price: bigint | Price, unit: bigint): number | null {
  const r = typeof price === "bigint" ? { num: price, den: 1n } : price;
  if (r.den === 0n || unit <= 0n) return null;
  const share = Number(r.num) / Number(r.den) / Number(unit);
  if (!Number.isFinite(share)) return null;
  return Math.min(1, Math.max(0, share));
}

/** "62%" for a price of 1.24 with a 2 tUSD unit; "" when it cannot be worked out. */
export function formatImplied(price: bigint | Price, unit: bigint): string {
  const s = impliedShare(price, unit);
  return s === null ? "" : formatPercent(s);
}

/** "1.24 (62%)": a price with its implied probability. */
export function priceWithImplied(price: bigint | Price, unit: bigint): string {
  const pct = formatImplied(price, unit);
  return pct ? `${formatPrice(price)} (${pct})` : formatPrice(price);
}

/** The limit price a new order starts from when the book has none: half the unit, an even chance. */
export function defaultLimitPrice(unit: bigint): string {
  return formatPrice(unit > 1n ? unit / 2n : 1n);
}

/** The order book's note on what prices mean, in the market's own unit. */
export function bookPriceNote(unit: bigint, asset?: AssetClass): string {
  const pays = formatCollateral(unit, asset);
  const sym = pays.replace(/^[\d,.]+ /, "");
  return `Prices in ${sym} per token. A complete set pays ${pays}; the percentage beside each price is the price divided by ${pays}, the probability the book implies.`;
}
