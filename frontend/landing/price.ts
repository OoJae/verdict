// The hero's price: YES and NO in hundredths of a unit, so they always add
// up to exactly 1.00. A complete set (one YES and one NO) always burns back
// for one unit, which is why the two prices sum to the unit.

export const P_MIN = 0.05;
export const P_MAX = 0.95;
export const P_DEFAULT = 0.35;

export const clampPrice = (p: number): number => Math.min(P_MAX, Math.max(P_MIN, Number.isFinite(p) ? p : P_DEFAULT));

export interface Readout {
  yesCents: number;
  noCents: number;
  yes: string;
  no: string;
  together: string;
  /** For the range input's aria-valuetext. */
  valuetext: string;
}

export function readout(p: number): Readout {
  const yesCents = Math.round(clampPrice(p) * 100);
  const noCents = 100 - yesCents;
  return {
    yesCents,
    noCents,
    yes: (yesCents / 100).toFixed(2),
    no: (noCents / 100).toFixed(2),
    together: ((yesCents + noCents) / 100).toFixed(2),
    valuetext: `YES ${yesCents} percent, NO ${noCents} percent`,
  };
}

/** Hundredths of a unit for any share in [0, 1] (the settle scene's labels). */
export function pairCents(p: number): { yes: string; no: string } {
  const y = Math.round(Math.min(1, Math.max(0, p)) * 100);
  return { yes: (y / 100).toFixed(2), no: ((100 - y) / 100).toFixed(2) };
}
