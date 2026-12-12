import { describe, expect, it } from "vitest";

import { APEX_LOW, MARK_APEX, MARK_HALF_ANGLE, SEAM_MAX, SEAM_MIN, seamFor, seamPaths, seamPoints, wedgeArea } from "./seam";

describe("the seam", () => {
  it("holds exactly the price in its wedge, from the least to the most it draws", () => {
    for (let p = SEAM_MIN; p <= SEAM_MAX + 1e-9; p += 0.01) {
      expect(wedgeArea(seamFor(p), 4096)).toBeCloseTo(p, 4);
    }
  });

  it("is the mark at the mark's own share", () => {
    const share = wedgeArea({ apex: MARK_APEX, halfAngle: MARK_HALF_ANGLE }, 4096);
    expect(share).toBeGreaterThan(0.38);
    expect(share).toBeLessThan(0.39);
    const s = seamFor(share);
    expect(s.halfAngle).toBeCloseTo(MARK_HALF_ANGLE, 6);
    expect(s.apex).toBeCloseTo(MARK_APEX, 3);
    // The arms meet the rim where the mark's wedge does: (13.26, 11.19) on the 64-unit square, radius 28.
    const { left, right } = seamPoints(s);
    expect(32 + left[0] * 28).toBeCloseTo(13.26, 1);
    expect(32 - left[1] * 28).toBeCloseTo(11.19, 1);
    expect(32 + right[0] * 28).toBeCloseTo(50.74, 1);
  });

  it("lowers the apex first, then opens the arms", () => {
    let last = seamFor(SEAM_MIN);
    for (let p = SEAM_MIN + 0.01; p <= SEAM_MAX; p += 0.01) {
      const s = seamFor(p);
      expect(s.apex).toBeLessThanOrEqual(last.apex + 1e-9);
      expect(s.halfAngle).toBeGreaterThanOrEqual(last.halfAngle - 1e-9);
      expect(s.apex === APEX_LOW || s.halfAngle === MARK_HALF_ANGLE).toBe(true);
      last = s;
    }
  });

  it("clamps prices it cannot draw, and reads a missing one as even", () => {
    expect(seamFor(0)).toEqual(seamFor(SEAM_MIN));
    expect(seamFor(1)).toEqual(seamFor(SEAM_MAX));
    expect(seamFor(Number.NaN)).toEqual(seamFor(0.5));
  });

  it("puts its rim points on the rim", () => {
    for (const p of [0.05, 0.3, 0.5, 0.7, 0.95]) {
      const { left, right } = seamPoints(seamFor(p));
      expect(Math.hypot(...left)).toBeCloseTo(1, 9);
      expect(Math.hypot(...right)).toBeCloseTo(1, 9);
      expect(left[0]).toBeCloseTo(-right[0], 12);
    }
  });

  it("draws two SVG pieces that take the larger arc on the side that needs it", () => {
    const low = seamPaths(0.2, 32, 32, 28);
    expect(low.yes).toMatch(/^M32 [\d.]+L[\d.]+ [\d.]+A28 28 0 0 1 [\d.]+ [\d.]+Z$/);
    expect(low.no).toMatch(/A28 28 0 1 1 /);
    const high = seamPaths(0.9, 32, 32, 28);
    expect(high.yes).toMatch(/A28 28 0 1 1 /);
    expect(high.no).toMatch(/A28 28 0 0 1 /);
  });
});
