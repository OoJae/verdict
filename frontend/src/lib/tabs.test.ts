import { describe, expect, it } from "vitest";
import { arrowTarget } from "./tabs";

describe("arrow keys in tabs and radio groups", () => {
  it("moves and wraps around", () => {
    expect(arrowTarget("ArrowRight", 0, 4)).toBe(1);
    expect(arrowTarget("ArrowRight", 3, 4)).toBe(0);
    expect(arrowTarget("ArrowLeft", 0, 4)).toBe(3);
    expect(arrowTarget("ArrowDown", 1, 4)).toBe(2);
    expect(arrowTarget("ArrowUp", 1, 4)).toBe(0);
    expect(arrowTarget("Home", 2, 4)).toBe(0);
    expect(arrowTarget("End", 0, 4)).toBe(3);
    expect(arrowTarget("Enter", 0, 4)).toBeNull();
    expect(arrowTarget("ArrowRight", 0, 0)).toBeNull();
  });
});
