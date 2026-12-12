import { describe, expect, it } from "vitest";
import { bookPriceNote, defaultLimitPrice, formatImplied, impliedShare, priceWithImplied } from "./price";

const TUSD = { policy: "ab".repeat(28), name: "74555344" };

describe("prices as probabilities", () => {
  it("divides a price by the market's unit, whatever the unit", () => {
    expect(formatImplied(620_000n, 1_000_000n)).toBe("62%");
    expect(formatImplied(1_240_000n, 2_000_000n)).toBe("62%");
    expect(formatImplied(500_000n, 2_000_000n)).toBe("25%");
    expect(formatImplied({ num: 3_000_000n, den: 4n }, 2_000_000n)).toBe("38%"); // 0.75 of 2
    expect(priceWithImplied(1_240_000n, 2_000_000n)).toBe("1.24 (62%)");
  });

  it("stays between 0 and 100% and gives up on nonsense", () => {
    expect(impliedShare(3_000_000n, 2_000_000n)).toBe(1);
    expect(impliedShare(0n, 2_000_000n)).toBe(0);
    expect(impliedShare(1n, 0n)).toBeNull();
    expect(impliedShare({ num: 1n, den: 0n }, 2_000_000n)).toBeNull();
    expect(formatImplied(1n, 0n)).toBe("");
  });

  it("starts a limit order at half the unit", () => {
    expect(defaultLimitPrice(1_000_000n)).toBe("0.50");
    expect(defaultLimitPrice(2_000_000n)).toBe("1.00");
    expect(defaultLimitPrice(5_000_000n)).toBe("2.50");
    expect(defaultLimitPrice(1n)).toBe("0.000001");
  });

  it("words the book's note by the market's unit", () => {
    const two = bookPriceNote(2_000_000n, TUSD);
    expect(two).toContain("A complete set pays 2.00 tUSD");
    expect(two).toContain("divided by 2.00 tUSD");
    expect(two).not.toMatch(/1 tUSD unit/);
    expect(bookPriceNote(1_000_000n, TUSD)).toContain("pays 1.00 tUSD");
  });
});
