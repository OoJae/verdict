// Demo order-book fixtures. A market maker quotes both sides of the trading
// market around YES 0.62 / NO 0.39, another trader rests a few orders, and
// the demo account owns three: an open YES bid, a partly filled YES ask, and
// a filled-out NO ask on the closed market that expired still holding its
// proceeds (so "My orders" shows every state). Prices are tUSD per token.

import type { Hex, OrderKind, Side } from "../types";
import { demoHex, demoMarketId } from "./fixtures";
import { makeOrder, type MockOrder } from "./venue";

/** The demo account of wallet/useActor.ts (no wallet connected, demo data). */
export const DEMO_OWNER = "addr_test1_demo_account";
export const MARKET_MAKER = "addr_test1_demo_market_maker";
export const OTHER_TRADER = "addr_test1_demo_trader";

const HOUR = 3_600_000;
const tusd = (s: string) => BigInt(Math.round(Number(s) * 1_000_000));

export function demoOrders(now: number, cutoffOf: (marketId: Hex) => number): MockOrder[] {
  const open = demoMarketId("open");
  const closed = demoMarketId("closed");
  let n = 0;
  const o = (
    marketId: Hex,
    owner: string,
    side: Side,
    kind: OrderKind,
    qty: bigint,
    price: string,
    extra: { minFill?: bigint; filled?: bigint; validUntil?: number } = {},
  ) =>
    makeOrder({
      ref: { txHash: demoHex(`order:${n++}`, 32), outputIndex: n % 4 },
      marketId,
      owner,
      side,
      kind,
      qty,
      price: tusd(price),
      minFill: extra.minFill,
      filled: extra.filled,
      // Orders on position tokens expire at the cutoff at the latest.
      validUntil: Math.min(extra.validUntil ?? cutoffOf(marketId), cutoffOf(marketId)),
    });

  return [
    // Trading market, YES.
    o(open, MARKET_MAKER, "Yes", "ask", 40n, "0.64"),
    o(open, MARKET_MAKER, "Yes", "ask", 60n, "0.66"),
    o(open, DEMO_OWNER, "Yes", "ask", 10n, "0.68", { filled: 6n }),
    o(open, OTHER_TRADER, "Yes", "ask", 25n, "0.70", { minFill: 5n, validUntil: now + 6 * HOUR }),
    o(open, MARKET_MAKER, "Yes", "bid", 50n, "0.60"),
    o(open, MARKET_MAKER, "Yes", "bid", 80n, "0.58"),
    o(open, DEMO_OWNER, "Yes", "bid", 30n, "0.55"),
    // Trading market, NO.
    o(open, MARKET_MAKER, "No", "ask", 45n, "0.41"),
    o(open, MARKET_MAKER, "No", "ask", 70n, "0.43"),
    o(open, MARKET_MAKER, "No", "bid", 50n, "0.37"),
    o(open, MARKET_MAKER, "No", "bid", 60n, "0.34"),
    o(open, OTHER_TRADER, "No", "bid", 20n, "0.30", { minFill: 5n }),
    // Closed market: expired at the cutoff. The demo account's ask filled
    // out before then and still holds its 2.25 tUSD of proceeds.
    o(closed, DEMO_OWNER, "No", "ask", 5n, "0.45", { filled: 5n }),
    o(closed, MARKET_MAKER, "Yes", "bid", 20n, "0.40"),
  ];
}
