// The curve arithmetic and the vault selection, without a ledger: every quote
// is one CV5 accepts and the least (or most) it allows, the opening reserves
// price YES as asked, and an unwrap leaves either nothing or the minimum.

import { describe, expect, it } from "vitest";

import { curveAccepts, curveBuy, curvePrice, curveSell, type CurveUtxo, openingReserves } from "./curve.js";
import { selectVault, type VaultUtxo } from "./wrap.js";

const curve = (yes: bigint, no: bigint, feeBps = 30): CurveUtxo =>
  ({ utxo: null as never, datum: { owner: { kind: "key", hash: "00".repeat(28) }, marketId: "11".repeat(32), feeBps, prevInput: null }, yes, no, lovelace: 2_000_000n }) as CurveUtxo;

describe("curve arithmetic", () => {
  it("CV5 as the validator states it: the boundary numbers of the Aiken tests", () => {
    expect(curveAccepts(100n, 100n, 80n, 125n, 0)).toBe(true);
    expect(curveAccepts(100n, 100n, 79n, 125n, 0)).toBe(false);
    expect(curveAccepts(1_000_000n, 1_000_000n, 909_339n, 1_100_000n, 30)).toBe(true);
    expect(curveAccepts(1_000_000n, 1_000_000n, 909_338n, 1_100_000n, 30)).toBe(false);
    expect(curveAccepts(1_000_000n, 1_000_000n, 909_091n, 1_100_000n, 0)).toBe(true);
    expect(curveAccepts(1_000_000n, 1_000_000n, 909_091n, 1_100_000n, 30)).toBe(false);
    for (const bad of [-1, 1001, 2.5]) expect(curveAccepts(10n, 10n, 10n, 10n, bad)).toBe(false);
    expect(curveAccepts(10n, 10n, 0n, 1000n, 0)).toBe(false);
  });

  it("a buy mints the fewest sets CV5 allows, and the trader ends with exactly the quantity", () => {
    for (const [x, y, fee] of [[100n, 100n, 0], [67n, 100n, 30], [5_000n, 1_200n, 100], [1_000_000n, 999_999n, 1000]] as const) {
      const c = curve(x, y, fee);
      for (const side of ["Yes", "No"] as const) {
        for (const qty of [1n, 2n, 7n, 50n]) {
          const q = curveBuy(c, side, qty);
          if (!q) continue;
          expect(q.sets + q.got).toBe(qty);
          const after = (k: bigint) => (side === "Yes" ? [x - (qty - k), y + k] : [x + k, y - (qty - k)]) as [bigint, bigint];
          expect(curveAccepts(x, y, ...after(q.sets), fee)).toBe(true);
          if (q.sets > 1n) expect(curveAccepts(x, y, ...after(q.sets - 1n), fee)).toBe(false);
        }
      }
    }
  });

  it("a sell gives the curve the fewest tokens CV5 allows, and burns the rest of the quantity as sets", () => {
    const c = curve(400n, 600n, 30);
    for (const qty of [2n, 10n, 99n]) {
      const q = curveSell(c, "Yes", qty)!;
      expect(q.give + q.sets).toBe(qty);
      expect(curveAccepts(400n, 600n, 400n + q.give, 600n - q.sets, 30)).toBe(true);
      expect(curveAccepts(400n, 600n, 400n + q.give - 1n, 600n - q.sets - 1n, 30)).toBe(false);
    }
    expect(curveSell(c, "Yes", 1n)).toBeNull();
  });

  it("a curve that cannot cover a trade quotes nothing rather than emptying a reserve", () => {
    const c = curve(3n, 3n, 0);
    expect(curveBuy(c, "Yes", 1n)).toBeNull();
    const q = curveBuy(c, "Yes", 100n)!;
    expect(c.yes - q.got).toBeGreaterThan(0n);
  });

  it("the opening reserves price YES as asked, and the two prices add up to the unit", () => {
    for (const bps of [1, 2_500, 5_000, 6_000, 9_999]) {
      const r = openingReserves(10_000n, bps);
      const p = curvePrice({ yes: r.yes, no: r.no }, "Yes");
      const n = curvePrice({ yes: r.yes, no: r.no }, "No");
      expect(p.num + n.num).toBe(p.den);
      expect(Math.abs(Number((p.num * 10_000n) / p.den) - bps)).toBeLessThanOrEqual(1);
      expect(r.yes <= 10_000n && r.no <= 10_000n).toBe(true);
    }
    expect(() => openingReserves(10n, 0)).toThrow(/between 0 and 1/);
    expect(() => openingReserves(0n, 5_000)).toThrow(/at least one set/);
  });
});

describe("vault selection", () => {
  const v = (lovelace: bigint): VaultUtxo => ({ utxo: { input: { txHash: String(lovelace), outputIndex: 0 } } as never, lovelace });

  it("spends from the largest output down and keeps either nothing or the minimum", () => {
    expect(selectVault([v(5_000_000n), v(20_000_000n)], 10_000_000n, 1_000_000n)).toMatchObject({ remainder: 10_000_000n });
    expect(selectVault([v(5_000_000n), v(20_000_000n)], 25_000_000n, 1_000_000n)).toMatchObject({ remainder: 0n });
    // 20 alone would leave 0.5 behind: it takes the 5 as well.
    expect(selectVault([v(5_000_000n), v(20_000_000n)], 19_500_000n, 1_000_000n)).toMatchObject({ remainder: 5_500_000n });
    // Everything would leave 0.4 behind, below the minimum: refused, with what to do.
    expect(() => selectVault([v(3_000_000n), v(3_400_000n)], 6_000_000n, 1_000_000n)).toThrow(/unwrap a different amount/);
    expect(() => selectVault([v(5_000_000n)], 6_000_000n, 1_000_000n)).toThrow(/short of/);
  });
});
