import { describe, expect, it } from "vitest";
import { pageTitle, parseRoute, routeKey } from "./router";

describe("routes", () => {
  it("parses every page, the faucet section included", () => {
    expect(parseRoute("")).toEqual({ page: "markets" });
    expect(parseRoute("#/protocol")).toEqual({ page: "protocol" });
    expect(parseRoute("#/protocol/faucet")).toEqual({ page: "protocol", section: "faucet" });
    expect(parseRoute("#/market/ABCD")).toEqual({ page: "market", id: "abcd" });
    expect(parseRoute("#/nope")).toEqual({ page: "notfound" });
  });

  it("keys and titles each page", () => {
    expect(routeKey(parseRoute("#/market/ab"))).toBe("market:ab");
    expect(routeKey(parseRoute("#/protocol/faucet"))).not.toBe(routeKey(parseRoute("#/protocol")));
    expect(pageTitle({ page: "portfolio" })).toBe("Portfolio · Verdict");
    expect(pageTitle({ page: "create" })).toBe("Create a market · Verdict");
    expect(pageTitle({ page: "market", id: "ab" })).toBe("Market · Verdict");
    expect(pageTitle({ page: "market", id: "ab" }, "Will it rain?")).toBe("Will it rain? · Verdict");
  });
});
