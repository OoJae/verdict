import { describe, expect, it } from "vitest";
import type { BookSide, OrderView, RouteQuote, TradeQuote } from "./types";
import {
  depthOf,
  describeQuote,
  formatPrice,
  humanRouteError,
  impliedYesOf,
  optionsFromError,
  parsePrice,
  perToken,
  priceAtMost,
  routeLabel,
  spreadOf,
} from "./venue";

const ref = (i: number) => ({ txHash: String(i).padStart(64, "0"), outputIndex: i });

describe("prices", () => {
  it("parses decimal tUSD prices into base units per token", () => {
    expect(parsePrice("0.62")).toBe(620_000n);
    expect(parsePrice(".5")).toBe(500_000n);
    expect(parsePrice("1")).toBe(1_000_000n);
    expect(parsePrice("0.123456")).toBe(123_456n);
    expect(parsePrice("0.1234567")).toBeNull(); // more than 6 decimals
    expect(parsePrice("0")).toBeNull();
    expect(parsePrice("-1")).toBeNull();
    expect(parsePrice("abc")).toBeNull();
    expect(parsePrice("")).toBeNull();
  });

  it("formats prices and exact ratios, rounded to 6 places with at least 2 shown", () => {
    expect(formatPrice(620_000n)).toBe("0.62");
    expect(formatPrice(600_000n)).toBe("0.60");
    expect(formatPrice({ num: 6_350_000n, den: 10n })).toBe("0.635");
    expect(formatPrice({ num: 2n, den: 3n })).toBe("0.000001"); // 2/3 of a base unit rounds to one
    expect(formatPrice({ num: 2_000_000n, den: 3n })).toBe("0.666667");
    expect(formatPrice({ num: 1n, den: 0n })).toBe("—");
  });

  it("compares average prices exactly", () => {
    expect(priceAtMost(perToken(6_350_000n, 10n), { num: 635_000n, den: 1n })).toBe(true);
    expect(priceAtMost(perToken(6_350_001n, 10n), { num: 635_000n, den: 1n })).toBe(false);
  });
});

describe("route wording", () => {
  it("labels each route by what it does", () => {
    expect(routeLabel("book", "buy", "Yes")).toBe("Order book: buy from YES asks");
    expect(routeLabel("book", "sell", "No")).toBe("Order book: sell into NO bids");
    expect(routeLabel("mint", "buy", "Yes", 10n)).toBe("Mint 10 sets, sell 10 NO");
    expect(routeLabel("burn", "sell", "No", 1n)).toBe("Buy 1 YES, burn 1 set");
  });

  it("turns the SDK's route errors into reasons a holder can act on", () => {
    expect(humanRouteError("book", "the Yes asks sell 0 of 10")).toBe("there are no YES asks to buy from");
    expect(humanRouteError("mint", "the No bids buy 40 of 60")).toBe("the NO bids take only 40 of 60");
    expect(humanRouteError("mint", "Window closed: the upper bound 2026-12-11T11:49:00.000Z has passed")).toBe(
      "minting closed at the cutoff",
    );
    expect(humanRouteError("burn", "the Yes asks cost 10200000, at least the 10000000 the sets pay")).toBe(
      "buying YES costs 10.20 tUSD, at least the 10.00 tUSD the sets pay back",
    );
    expect(humanRouteError("mint", "the protocol is paused")).toBe("new positions are paused by governance");
    expect(humanRouteError("mint", "something new.")).toBe("something new");
  });

  it("recovers every route's reason from the SDK's no-route error", () => {
    expect(optionsFromError("No route buys 10 Yes: book: the Yes asks sell 0 of 10; mint: the No bids buy 0 of 10")).toEqual([
      { route: "book", error: "the Yes asks sell 0 of 10" },
      { route: "mint", error: "the No bids buy 0 of 10" },
    ]);
    expect(
      optionsFromError("No route sells 5 No at or above 600000/1 per token: book: outside the price limit (2500000); burn: the Yes asks sell 0 of 5"),
    ).toEqual([
      { route: "book", error: "outside the price limit (2500000)" },
      { route: "burn", error: "the Yes asks sell 0 of 5" },
    ]);
    expect(optionsFromError("Refusing order:abc#0: it does not trade market x")).toBeNull();
  });
});

describe("describeQuote", () => {
  const mint: RouteQuote = { route: "mint", collateral: 6_350_000n, lovelace: 0n, fills: [{ ref: ref(1), take: 3_700_000n, give: 10n }] };
  const book: RouteQuote = { route: "book", collateral: 6_400_000n, lovelace: 1_150_000n, fills: [{ ref: ref(2), take: 10n, give: 6_400_000n }] };

  it("shows the chosen route's route, total, per-token price and the alternative's cost, with any ADA it adds to outputs", () => {
    const q: TradeQuote = { action: "buy", side: "Yes", qty: 10n, chosen: mint, options: [book, mint], error: null };
    const s = describeQuote(q);
    // No ADA added, so no row for it.
    expect(s.rows).toEqual([
      { label: "Route", value: "Mint 10 sets, sell 10 NO" },
      { label: "You pay", value: "6.35 tUSD", strong: true },
      { label: "Per token", value: "0.635 tUSD" },
      { label: "Orders filled", value: "1" },
    ]);
    expect(s.alternatives).toEqual([
      "Order book: buy from YES asks: 6.40 tUSD (0.64 per token, plus 1.15 ADA added to the market's outputs); 0.05 tUSD more",
    ]);
    const viaBook = describeQuote({ ...q, chosen: book });
    expect(viaBook.rows).toContainEqual({ label: "ADA added to the market's outputs", value: "1.15 ADA" });
    expect(s.error).toBeNull();
    expect(s.limit).toEqual({ num: 6_350_000n, den: 10n });
  });

  it("says why the alternative is unavailable", () => {
    const sell: RouteQuote = { route: "book", collateral: 6_000_000n, lovelace: 0n, fills: [] };
    const q: TradeQuote = {
      action: "sell",
      side: "Yes",
      qty: 10n,
      chosen: sell,
      options: [sell, { route: "burn", error: "the No asks sell 0 of 10" }],
      error: null,
    };
    const s = describeQuote(q);
    expect(s.rows[1]).toEqual({ label: "You receive", value: "6.00 tUSD", strong: true });
    expect(s.alternatives).toEqual(["Buy 10 NO, burn 10 sets: unavailable, there are no NO asks to buy from"]);
  });

  it("reports a trade nothing can fill, with each route's reason", () => {
    const q: TradeQuote = {
      action: "buy",
      side: "No",
      qty: 500n,
      chosen: null,
      options: [
        { route: "book", error: "the No asks sell 115 of 500" },
        { route: "mint", error: "the Yes bids buy 160 of 500" },
      ],
      error: null,
    };
    const s = describeQuote(q);
    expect(s.rows).toEqual([]);
    expect(s.limit).toBeNull();
    expect(s.error).toBe("the NO asks offer only 115 of 500; the YES bids take only 160 of 500");
    expect(s.alternatives).toHaveLength(2);
  });
});

describe("book depth", () => {
  const view = (i: number, kind: "ask" | "bid", price: bigint, size: bigint): OrderView => ({
    ref: ref(i),
    marketId: null,
    side: "Yes",
    kind,
    price: { num: price, den: 1n },
    size,
    minFill: 1n,
    validUntil: null,
    owner: { type: "VerificationKey", hash: "ab".repeat(28) },
    collateral: null,
    offered: size,
    proceeds: 0n,
    lovelace: 2_000_000n,
    mine: false,
  });
  const side: BookSide = {
    asks: [view(1, "ask", 640_000n, 40n), view(2, "ask", 660_000n, 60n)],
    bids: [view(3, "bid", 600_000n, 50n), view(4, "bid", 580_000n, 80n)],
    ask: null,
    bid: null,
  };
  side.ask = side.asks[0]!;
  side.bid = side.bids[0]!;

  it("accumulates size from the best price outwards", () => {
    const d = depthOf(side);
    expect(d.asks.map((r) => r.cumulative)).toEqual([40n, 100n]);
    expect(d.bids.map((r) => r.cumulative)).toEqual([50n, 130n]);
  });

  it("computes the spread and the implied YES probability", () => {
    expect(formatPrice(spreadOf(side)!)).toBe("0.04");
    expect(impliedYesOf(side, 1_000_000n)).toBeCloseTo(0.62, 10);
    expect(impliedYesOf({ asks: [], bids: [], ask: null, bid: null }, 1_000_000n)).toBeNull();
  });

  it("implies a probability only from a two-sided book of some size", () => {
    // A lone ask at 0.95 (the planted-market case) implies nothing, nor does a lone bid.
    const lone = view(5, "ask", 950_000n, 500n);
    expect(impliedYesOf({ asks: [lone], bids: [], ask: lone, bid: null }, 1_000_000n)).toBeNull();
    expect(impliedYesOf({ ...side, asks: [], ask: null }, 1_000_000n)).toBeNull();
    // A token-sized bid under a large ask is not a market either.
    const dust = view(6, "bid", 940_000n, 1n);
    expect(impliedYesOf({ asks: [lone], bids: [dust], ask: lone, bid: dust }, 1_000_000n)).toBeNull();
    // Orders at the same best price add up to the minimum size.
    const a = view(7, "bid", 940_000n, 6n);
    const b = view(8, "bid", 940_000n, 4n);
    expect(impliedYesOf({ asks: [lone], bids: [a, b], ask: lone, bid: a }, 1_000_000n)).toBeCloseTo(0.945, 10);
    expect(impliedYesOf({ asks: [lone], bids: [a, b], ask: lone, bid: a }, 1_000_000n, 11n)).toBeNull();
  });
});
