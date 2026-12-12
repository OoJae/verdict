import { describe, expect, it } from "vitest";

import type { VerdictClient } from "./client";
import { collectPriceOf, isCollectOrder, liquidityOf, parseFeeBps, parseShareBps } from "./liquidity";
import { demoMarkets } from "./mock/fixtures";
import { phaseOf } from "./phase";
import type { OrderView } from "./types";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const market = demoMarkets(NOW).find((m) => phaseOf(m.datum, NOW).phase === "Trading")!;

const ask = (over: Partial<OrderView> = {}): OrderView => ({
  ref: { txHash: "ab".repeat(32), outputIndex: 0 },
  marketId: market.datum.marketId,
  side: "Yes",
  kind: "ask",
  collateral: market.datum.collateral,
  price: collectPriceOf(market.datum.unit),
  size: 5n,
  minFill: 1n,
  validUntil: market.datum.claimDeadline,
  owner: { type: "VerificationKey", hash: "cd".repeat(28) },
  offered: 5n,
  proceeds: 0n,
  lovelace: 2_000_000n,
  mine: true,
  ...over,
});

describe("collect orders", () => {
  it("price at the unit less 1%", () => {
    const p = collectPriceOf(2_000_000n);
    expect((p.num * 1_000_000n) / p.den / 1_000_000n).toBe(1_980_000n);
  });

  it("are asks at exactly that price, valid past the cutoff", () => {
    expect(isCollectOrder(ask(), market)).toBe(true);
    // The same price as a reduced fraction is the same order.
    const p = collectPriceOf(market.datum.unit);
    expect(isCollectOrder(ask({ price: { num: p.num * 3n, den: p.den * 3n } }), market)).toBe(true);
  });

  it("are not an ordinary ask: one that expires by the cutoff, one at another price, a bid, another market's", () => {
    expect(isCollectOrder(ask({ validUntil: market.datum.cutoff }), market)).toBe(false);
    expect(isCollectOrder(ask({ validUntil: null }), market)).toBe(false);
    expect(isCollectOrder(ask({ price: { num: market.datum.unit, den: 1n } }), market)).toBe(false);
    expect(isCollectOrder(ask({ kind: "bid" }), market)).toBe(false);
    expect(isCollectOrder(ask({ marketId: "ff".repeat(32) }), market)).toBe(false);
    expect(isCollectOrder(ask({ price: null }), market)).toBe(false);
  });
});

describe("the open-curve form's inputs", () => {
  it("read YES's starting price as basis points strictly inside (0, 1)", () => {
    expect(parseShareBps("0.62")).toBe(6_200);
    expect(parseShareBps(".5")).toBe(5_000);
    expect(parseShareBps("0.0001")).toBe(1);
    expect(parseShareBps("0.9999")).toBe(9_999);
    for (const bad of ["0", "1", "0.0", "0.00001", "1.5", "-0.5", "abc", ""]) expect(parseShareBps(bad)).toBeNull();
  });

  it("read the fee as a percentage up to CV5's 10%", () => {
    expect(parseFeeBps("0.3")).toBe(30);
    expect(parseFeeBps("0")).toBe(0);
    expect(parseFeeBps("10")).toBe(1_000);
    for (const bad of ["10.01", "11", "0.001", "-1", "abc", ""]) expect(parseFeeBps(bad)).toBeNull();
  });
});

describe("liquidityOf", () => {
  it("finds the curve and collect-order actions only on a client that has them all", () => {
    const fn = async () => "";
    expect(liquidityOf({} as VerdictClient)).toBeNull();
    expect(liquidityOf({ curvesOf: fn, openCurve: fn, closeCurve: fn } as unknown as VerdictClient)).toBeNull();
    const all = { curvesOf: fn, openCurve: fn, closeCurve: fn, placeCollectOrder: fn } as unknown as VerdictClient;
    expect(liquidityOf(all)).toBe(all);
  });
});
