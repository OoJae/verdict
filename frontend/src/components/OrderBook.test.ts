// The order book card as markup (react-dom/server, no DOM).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { BookSide, OrderView } from "../data/types";
import { emptyBookNote, OrderBookCard } from "./OrderBook";

const view = (i: number, kind: "ask" | "bid", price: bigint, size: bigint): OrderView => ({
  ref: { txHash: i.toString(16).padStart(64, "0"), outputIndex: 0 },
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

const sideOf = (asks: OrderView[], bids: OrderView[]): BookSide => ({ asks, bids, ask: asks[0] ?? null, bid: bids[0] ?? null });

describe("the order book card", () => {
  it("gives the size of every order at the best price, not of one of them", () => {
    // Two asks of 5 rest at 0.54, as on the market the review read.
    const yes = sideOf([view(1, "ask", 540_000n, 5n), view(2, "ask", 540_000n, 5n), view(3, "ask", 600_000n, 7n)], [view(4, "bid", 500_000n, 3n), view(5, "bid", 500_000n, 4n)]);
    const html = renderToStaticMarkup(
      createElement(OrderBookCard, {
        venue: { deployed: true },
        book: { marketId: "aa".repeat(32), yes, no: sideOf([], []), expired: 0 },
        error: null,
        loading: false,
        trading: true,
        symbol: "tUSD",
        unit: 1_000_000n,
      }),
    );
    expect(html).toContain("0.54 × 10 (");
    expect(html).toContain("0.50 × 7 (");
  });

  it("says why a USDCx market's book is empty, and only while it trades", () => {
    const usdcx = { policy: "ef".repeat(28), name: Buffer.from("USDCx").toString("hex") };
    const render = (trading: boolean) =>
      renderToStaticMarkup(
        createElement(OrderBookCard, {
          venue: { deployed: true },
          book: { marketId: "aa".repeat(32), yes: sideOf([], []), no: sideOf([], []), expired: 0 },
          error: null,
          loading: false,
          trading,
          symbol: "USDCx",
          unit: 1_000_000n,
          collateral: usdcx,
        }),
      );
    expect(render(true)).toContain("market maker holds only tUSD");
    expect(render(false)).not.toContain("No orders yet");
    expect(emptyBookNote("tUSD")).toContain("Mint sets in the Trade panel");
  });
});
