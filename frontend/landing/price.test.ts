import { describe, expect, it } from "vitest";
import { clampPrice, pairCents, readout } from "./price";

describe("the hero readout", () => {
  it("always reads together 1.00, at any position of the seam", () => {
    for (let i = 0; i <= 10000; i++) {
      const r = readout(i / 10000);
      expect(r.together).toBe("1.00");
      expect(r.yesCents + r.noCents).toBe(100);
      expect(Number(r.yes) + Number(r.no)).toBeCloseTo(1, 10);
    }
  });

  it("keeps the price between 0.05 and 0.95", () => {
    expect(readout(0).yes).toBe("0.05");
    expect(readout(1).no).toBe("0.05");
    expect(clampPrice(Number.NaN)).toBe(0.35);
  });

  it("speaks the price for the range input", () => {
    expect(readout(0.35)).toMatchObject({ yes: "0.35", no: "0.65", valuetext: "YES 35 percent, NO 65 percent" });
    expect(readout(0.284).yes).toBe("0.28");
    expect(readout(0.286).yes).toBe("0.29");
  });

  it("labels the settle scene's pieces in hundredths", () => {
    expect(pairCents(1)).toEqual({ yes: "1.00", no: "0.00" });
    expect(pairCents(0.354)).toEqual({ yes: "0.35", no: "0.65" });
  });
});
