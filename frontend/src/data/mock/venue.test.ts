// The demo book routes as the SDK's buyParts / sellParts do: the same case as
// off-chain/src/verdict/lifecycle.test.ts ("buy never fills an ask above the
// unit per token").

import { describe, expect, it } from "vitest";
import type { Market, RouteOption, RouteQuote, Side } from "../types";
import { demoMarketId } from "./fixtures";
import { MockClient } from "./MockClient";
import { makeOrder, type MockOrder, routeTrade } from "./venue";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);

async function openMarket(): Promise<Market> {
  const m = await new MockClient({ now: () => NOW, latencyMs: 0 }).getMarket(demoMarketId("open"));
  if (!m) throw new Error("no open fixture");
  return m;
}

let n = 0;
const ask = (m: Market, side: Side, price: bigint): MockOrder =>
  makeOrder({
    ref: { txHash: "ab".repeat(32), outputIndex: n++ },
    marketId: m.datum.marketId,
    owner: "addr_test1_maker",
    side,
    kind: "ask",
    qty: 1n,
    price,
    validUntil: null,
  });

const option = (q: { options: RouteOption[] }, route: string) => q.options.find((o) => o.route === route)!;

describe("demo venue", () => {
  it("buy never fills an ask above the unit per token, and the burn route of a sell skips one too", async () => {
    const m = await openMarket();
    expect(m.datum.unit).toBe(1_000_000n);
    // One YES at 900 tUSD on a market whose tokens pay 1 tUSD at most; NO at 0.10 and at 1.50.
    const orders = [ask(m, "Yes", 900_000_000n), ask(m, "No", 100_000n), ask(m, "No", 1_500_000n)];
    const t = { market: m, orders, now: NOW, paused: false };

    const buy = routeTrade(t, "buy", "Yes", 1n).quote;
    expect(option(buy, "book")).toEqual({ route: "book", error: "the Yes asks sell 0 of 1" });

    // Selling 2 YES by buying 2 NO and burning would pay 1.60 for the NO and net 0.40.
    expect(option(routeTrade(t, "sell", "Yes", 2n).quote, "burn")).toEqual({ route: "burn", error: "the No asks sell 1 of 2" });
    const one = option(routeTrade(t, "sell", "Yes", 1n).quote, "burn") as RouteQuote;
    expect(one.fills.map((f) => f.give)).toEqual([100_000n]);
    expect(one.collateral).toBe(900_000n);
  });

  it("still fills an ask at exactly the unit", async () => {
    const m = await openMarket();
    const t = { market: m, orders: [ask(m, "Yes", m.datum.unit)], now: NOW, paused: false };
    expect(option(routeTrade(t, "buy", "Yes", 1n).quote, "book")).toMatchObject({ route: "book", collateral: m.datum.unit });
  });
});
