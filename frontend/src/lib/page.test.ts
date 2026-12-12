import { describe, expect, it } from "vitest";
import { fitsBelow, stickyTop } from "./page";

describe("the sticky side column", () => {
  it("sticks only when it fits below the header", () => {
    expect(fitsBelow(700, 92, 900)).toBe(true);
    expect(fitsBelow(900, 92, 900)).toBe(false);
    expect(fitsBelow(0, 92, 900)).toBe(false);
  });

  it("keeps a tall column's bottom in view instead of scrolling it in a box", () => {
    expect(stickyTop(700, 900, 76)).toBe(76);
    expect(stickyTop(1229, 900, 76)).toBe(900 - 1229 - 16);
    expect(stickyTop(1229, 700, 76, 10)).toBe(700 - 1229 - 10);
  });
});
