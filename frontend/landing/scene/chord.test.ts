import { describe, expect, it } from "vitest";
import { chordFor, polygonArea, segmentFraction, yesFraction, yesPolygon } from "./chord";

const prices = Array.from({ length: 91 }, (_, i) => Number((0.05 + i * 0.01).toFixed(2)));

describe("the seal's chord", () => {
  it("cuts the YES piece to exactly the price, for every price from 0.05 to 0.95", () => {
    for (const p of prices) {
      const c = chordFor(p);
      expect(Math.abs(yesFraction(c) - p)).toBeLessThan(1e-4);
      expect(Math.abs(yesFraction(c) - p)).toBeLessThan(1e-9);
    }
  });

  it("agrees with the area of the piece as a polygon", () => {
    for (const p of prices) {
      const area = polygonArea(yesPolygon(chordFor(p)));
      expect(Math.abs(area / Math.PI - p)).toBeLessThan(1e-4);
    }
  });

  it("puts an even split on the diameter and moves right as YES grows", () => {
    expect(chordFor(0.5)).toBeCloseTo(0, 9);
    for (let i = 1; i < prices.length; i++) expect(chordFor(prices[i]!)).toBeGreaterThan(chordFor(prices[i - 1]!));
    expect(chordFor(0.35)).toBeCloseTo(-chordFor(0.65), 9);
  });

  it("covers the ends of the disc", () => {
    expect(segmentFraction(-1)).toBe(1);
    expect(segmentFraction(1)).toBe(0);
    expect(chordFor(0)).toBe(-1);
    expect(chordFor(1)).toBe(1);
    expect(segmentFraction(5)).toBe(0);
  });
});
