import { describe, expect, it } from "vitest";
import { href, pageTitle, parseRoute, routeKey } from "./router";

describe("routes", () => {
  it("parses every page, the faucet section included", () => {
    expect(parseRoute("")).toEqual({ page: "markets" });
    expect(parseRoute("#/protocol")).toEqual({ page: "protocol" });
    expect(parseRoute("#/protocol/faucet")).toEqual({ page: "protocol", section: "faucet" });
    expect(parseRoute("#/market/ABCD")).toEqual({ page: "market", id: "abcd" });
    expect(parseRoute("#/nope")).toEqual({ page: "notfound" });
  });

  it("opens the market list on one phase, as the Portfolio's empty state links to the trading markets", () => {
    expect(parseRoute(href.marketsIn("Trading"))).toEqual({ page: "markets", phase: "Trading" });
    expect(parseRoute("#/markets/timedout")).toEqual({ page: "markets", phase: "TimedOut" });
    expect(parseRoute("#/markets/nope")).toEqual({ page: "notfound" });
    expect(routeKey(parseRoute("#/markets/trading"))).toBe("markets:Trading");
    expect(routeKey(parseRoute("#/markets"))).toBe("markets");
    expect(pageTitle({ page: "markets", phase: "Trading" })).toBe("Markets · Verdict");
  });

  it("keys and titles each page", () => {
    expect(routeKey(parseRoute("#/market/ab"))).toBe("market:ab");
    expect(routeKey(parseRoute("#/protocol/faucet"))).not.toBe(routeKey(parseRoute("#/protocol")));
    expect(pageTitle({ page: "portfolio" })).toBe("Portfolio · Verdict");
    expect(pageTitle({ page: "create" })).toBe("Create a market · Verdict");
    expect(pageTitle({ page: "market", id: "ab" })).toBe("Market · Verdict");
    expect(pageTitle({ page: "market", id: "ab" }, "Will it rain?")).toBe("Will it rain? · Verdict");
  });

  it("opens price cover, from a market when one is named", () => {
    expect(parseRoute(href.cover)).toEqual({ page: "cover" });
    expect(parseRoute(href.coverFor("ABCD"))).toEqual({ page: "cover", market: "abcd" });
    expect(parseRoute("#/cover/xyz")).toEqual({ page: "notfound" });
    expect(routeKey(parseRoute("#/cover/ab"))).toBe("cover:ab");
    expect(pageTitle({ page: "cover" })).toBe("Price cover · Verdict");
  });
});
