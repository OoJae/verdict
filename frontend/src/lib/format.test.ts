import { describe, expect, it } from "vitest";
import { formatBps, formatDuration, formatUnits, parseCount, parseUnits } from "./format";

describe("format", () => {
  it("formatUnits", () => {
    expect(formatUnits(1_000_000n)).toBe("1.00");
    expect(formatUnits(1_234_567_890n)).toBe("1,234.56789");
    expect(formatUnits(5_000n)).toBe("0.005");
    expect(formatUnits(-2_500_000n)).toBe("-2.50");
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
