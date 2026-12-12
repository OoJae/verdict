// Curves as the market page and the quote show them: mapped from the SDK's
// CurveUtxo with the SDK's own arithmetic, so the page never shows a cost the
// curve would refuse.

import {
  curveAccepts,
  curveBuy,
  type CurveUtxo,
  type MarketDatum as SdkMarketDatum,
  plutusAddressFromBech32,
  quoteMint,
} from "verdict-off-chain";
import { describe, expect, it } from "vitest";

import { describeQuote } from "../venue";
import type { TradeQuote } from "../types";
import { byYesPrice, curveOwnerAddress, curveViewOf, routeCurveOf } from "./liquidity";

const h28 = (c: string) => c.repeat(56);
const h32 = (c: string) => c.repeat(64);
const T0 = 1_800_000_000_000;

const MD: SdkMarketDatum = {
  marketId: h32("a"),
  questionHash: h32("b"),
  collateral: { policy: h28("c"), name: "74555344" },
  unit: 1_000_000n,
  cutoff: T0,
  resolveAfter: T0,
  resolutionTimeout: T0 + 600_000,
  challengeWindow: 60_000,
  claimDeadline: T0 + 1_000_000,
  resolver: { kind: "single", credential: { kind: "key", hash: h28("1") } },
  guardian: { kind: "script", hash: h28("4") },
  mintFeeBps: 50,
  creatorShareBps: 3000,
  feeAddress: { payment: { kind: "key", hash: h28("5") }, stake: null },
  creator: { payment: { kind: "key", hash: h28("7") }, stake: null },
  status: { kind: "Open" },
};

const OWNER = { kind: "key" as const, hash: h28("9") };

const curve = (yes: bigint, no: bigint, feeBps = 30, i = 1): CurveUtxo => ({
  utxo: {
    input: { txHash: i.toString(16).padStart(64, "0"), outputIndex: 0 },
    output: { address: "addr_test1", amount: [{ unit: "lovelace", quantity: "2000000" }] },
  },
  datum: { owner: OWNER, marketId: MD.marketId, feeBps, prevInput: null },
  yes,
  no,
  lovelace: 2_000_000n,
});

describe("a curve as the market page lists it", () => {
  it("prices YES at no / (yes + no) of the unit and names the owner's key address on the network", () => {
    const v = curveViewOf(curve(400n, 600n), MD, 0, null);
    expect(v.yesPrice.num / v.yesPrice.den).toBe(600_000n); // 0.6 of a 1 tUSD unit
    expect(v.owner.startsWith("addr_test1")).toBe(true);
    expect(plutusAddressFromBech32(v.owner)).toEqual({ payment: OWNER, stake: null });
    expect(curveOwnerAddress(OWNER, 1).startsWith("addr1")).toBe(true);
    expect(v.mine).toBe(false);
    expect(curveViewOf(curve(400n, 600n), MD, 0, OWNER).mine).toBe(true);
    expect(curveViewOf(curve(400n, 600n), MD, 0, { kind: "key", hash: h28("8") }).mine).toBe(false);
  });

  it("costs a buy of YES at the sets it mints, fee included, and every cost is one the curve accepts", () => {
    const c = curve(1_000n, 1_000n);
    const v = curveViewOf(c, MD, 0, null, [10n, 100n]);
    for (const k of v.costs) {
      const q = curveBuy(c, "Yes", k.qty)!;
      expect(k.collateral).toBe(quoteMint(MD, q.sets).deposit);
      // The curve gives `got` YES and takes `sets` NO: CV5 holds for exactly that move...
      expect(curveAccepts(c.yes, c.no, c.yes - q.got, c.no + q.sets, c.datum.feeBps)).toBe(true);
      // ...and fails with one set fewer, so the cost is the least the chain allows.
      expect(curveAccepts(c.yes, c.no, c.yes - (q.got + 1n), c.no + (q.sets - 1n), c.datum.feeBps)).toBe(false);
    }
  });

  it("says a size the curve cannot supply has no cost, rather than inventing one", () => {
    // A curve keeps at least one YES, so one holding a single YES can give none.
    const v = curveViewOf(curve(1n, 5n), MD, 0, null, [100n]);
    expect(v.costs).toEqual([{ qty: 100n, collateral: null }]);
  });

  it("orders curves from the cheapest YES down, the deeper one ahead on a tie", () => {
    const a = curveViewOf(curve(600n, 400n, 30, 1), MD, 0, null);
    const b = curveViewOf(curve(400n, 600n, 30, 2), MD, 0, null);
    const c = curveViewOf(curve(1_200n, 800n, 30, 3), MD, 0, null);
    expect([b, a, c].sort(byYesPrice).map((v) => v.ref.txHash.slice(-1))).toEqual(["3", "1", "2"]);
  });
});

describe("a curve route in the quote", () => {
  it("names the curve's maker and fee beside the route", () => {
    const c = curve(1_000n, 1_000n, 25);
    const rc = routeCurveOf({ curve: c, sets: 6n, paid: 6n, got: 4n }, 0);
    const q: TradeQuote = {
      action: "buy",
      side: "Yes",
      qty: 10n,
      chosen: { route: "curve", collateral: 6_030_000n, lovelace: 0n, fills: [], curve: rc },
      options: [{ route: "curve", collateral: 6_030_000n, lovelace: 0n, fills: [], curve: rc }],
      error: null,
    };
    const rows = describeQuote(q).rows;
    expect(rows.map((r) => r.label)).toContain("Curve");
    expect(rows.find((r) => r.label === "Curve")!.value).toMatch(/^maker addr_test1.+, 0\.25% fee$/);
    expect(rows.find((r) => r.label === "Route")!.value).toBe("Curve: mint sets, sell the NO to a maker's curve");
  });

  it("adds no curve row to a route that uses none", () => {
    const q: TradeQuote = {
      action: "buy",
      side: "Yes",
      qty: 10n,
      chosen: { route: "mint", collateral: 6_030_000n, lovelace: 0n, fills: [] },
      options: [],
      error: null,
    };
    expect(describeQuote(q).rows.map((r) => r.label)).not.toContain("Curve");
  });
});
