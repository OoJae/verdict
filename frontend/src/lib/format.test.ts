import { describe, expect, it } from "vitest";
import { collateralSymbol, formatBps, formatCollateral, formatDuration, formatUnits, isFaucetAsset, parseCount, parseUnits } from "./format";

describe("format", () => {
  it("formatUnits", () => {
    expect(formatUnits(1_000_000n)).toBe("1.00");
    expect(formatUnits(1_234_567_890n)).toBe("1,234.56789");
    expect(formatUnits(5_000n)).toBe("0.005");
    expect(formatUnits(-2_500_000n)).toBe("-2.50");
  });

  it("names a market's collateral after its asset", () => {
    const usdcx = { policy: "31dde3db98ad05feb688d4dbb146b3b6054e1246cbcef98c79b0bf66", name: "5553444378" };
    expect(collateralSymbol(usdcx)).toBe("USDCx");
    expect(formatCollateral(1_500_000n, usdcx)).toBe("1.50 USDCx");
    expect(formatCollateral(1_500_000n)).toBe("1.50 tUSD");
    expect([isFaucetAsset(usdcx), isFaucetAsset({ policy: "ab".repeat(28), name: "74555344" })]).toEqual([false, true]);
    expect(collateralSymbol({ policy: "ab".repeat(28), name: "00ff" })).toBe("token abababab");
    expect(collateralSymbol({ policy: "ab".repeat(28), name: "" })).toBe("token abababab");
  });

  it("parseUnits round-trips and rejects junk", () => {
    expect(parseUnits("1")).toBe(1_000_000n);
    expect(parseUnits("1.5")).toBe(1_500_000n);
    expect(parseUnits(".25")).toBe(250_000n);
    expect(parseUnits("1,000")).toBe(1_000_000_000n);
    expect(parseUnits("1.0000001")).toBeNull();
    expect(parseUnits("-1")).toBeNull();
    expect(parseUnits("abc")).toBeNull();
  });

  it("parseCount accepts whole numbers only", () => {
    expect(parseCount("12")).toBe(12n);
    expect(parseCount("1.5")).toBeNull();
    expect(parseCount("")).toBeNull();
  });

  it("formatDuration and formatBps", () => {
    expect(formatDuration(3 * 86_400_000 + 4 * 3_600_000)).toBe("3d 4h");
    expect(formatDuration(2 * 3_600_000 + 5 * 60_000)).toBe("2h 05m");
    expect(formatDuration(-5)).toBe("0s");
    expect(formatBps(50)).toBe("0.50%");
  });
});
