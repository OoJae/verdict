import { describe, expect, it } from "vitest";
import type { TradeQuote } from "../data/types";
import { describeQuote } from "../data/venue";
import { routeNotice } from "./quote";

const unfillable: TradeQuote = {
  action: "buy",
  side: "Yes",
  qty: 10n,
  chosen: null,
  options: [
    { route: "book", error: "the Yes asks sell 0 of 10" },
    { route: "mint", error: "the No bids buy 0 of 10" },
  ],
  error: null,
};

describe("a trade no route can fill", () => {
  it("names each route's reason once", () => {
    const n = routeNotice(describeQuote(unfillable), false)!;
    expect(n.warning).toBe("No route can fill this now.");
    expect(n.reasons).toHaveLength(2);
    const all = [n.warning, ...n.reasons].join("\n");
    for (const reason of ["there are no YES asks to buy from", "there are no NO bids to sell into"]) {
      expect(all.split(reason).length - 1).toBe(1);
    }
  });

  it("puts a reason without routes in the warning", () => {
    const q: TradeQuote = { ...unfillable, options: [], error: "The market is not open." };
    expect(routeNotice(describeQuote(q), false)).toEqual({ warning: "No route can fill this now: The market is not open.", reasons: [] });
  });

  it("says nothing when a route fills it", () => {
    expect(routeNotice(describeQuote(unfillable), true)).toBeNull();
    expect(routeNotice({ rows: [], alternatives: [], error: null, limit: null }, false)).toBeNull();
  });
});
