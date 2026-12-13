// Curves, wADA and collect orders as markup (react-dom/server, no DOM). The
// wallet, the client and the runner are stood in for; a client without the
// liquidity actions (the demo's) must render nothing.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { wadaClass } from "verdict-off-chain";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ client: {} as Record<string, unknown> }));

vi.mock("../../wallet/useActor", () => ({
  useActor: () => ({ ctx: { address: "addr_test1me", wallet: null }, blocked: null, note: null, isDemoAccount: false }),
}));
vi.mock("../../data/ClientContext", () => ({ useClient: () => ({ client: state.client, version: 0, invalidate: () => {} }) }));
vi.mock("../useRunner", () => ({ useRunner: () => ({ run: () => {}, busy: false }) }));

import { collectPriceOf } from "../../data/liquidity";
import { demoMarkets } from "../../data/mock/fixtures";
import { phaseOf } from "../../data/phase";
import type { CurveView, Market, OrderView } from "../../data/types";
import { ActionPanel } from "../ActionPanel";
import { CollectOrderList, CollectOrderSection } from "./CollectOrders";
import { CurveList, CurvesCard, OpenCurveForm } from "./Curves";
import { WadaNote } from "./Wada";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const trading = demoMarkets(NOW).find((m) => phaseOf(m.datum, NOW).phase === "Trading")!;
const wadaMarket: Market = { ...trading, datum: { ...trading.datum, collateral: wadaClass() } };
const unit = trading.datum.unit;

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
const render = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

const fn = async () => "ab".repeat(32);
const liquidClient = {
  curvesOf: async () => [],
  openCurve: fn,
  closeCurve: fn,
  placeCollectOrder: fn,
  ordersOf: async () => [],
  cancelOrders: fn,
  venueStatus: () => ({ deployed: true }),
};

const curveView = (i: number, over: Partial<CurveView> = {}): CurveView => ({
  ref: { txHash: i.toString(16).padStart(64, "0"), outputIndex: 0 },
  marketId: trading.datum.marketId,
  owner: "addr_test1vzmakermakermakermakermakermakermakermakermakerqqqqq7",
  yes: 400n,
  no: 600n,
  feeBps: 30,
  yesPrice: { num: unit * 600n, den: 1_000n },
  costs: [
    { qty: 10n, collateral: 6_050_000n },
    { qty: 100n, collateral: null },
  ],
  lovelace: 2_000_000n,
  mine: false,
  ...over,
});

describe("the market's curves", () => {
  it("list each curve's maker, reserves, YES price, fee and the cost of YES through it", () => {
    const t = text(render(createElement(CurveList, { curves: [curveView(1)], market: trading })));
    expect(t).toContain("Maker");
    expect(t).toContain("400 YES · 600 NO");
    expect(t).toMatch(/YES price now \S+ tUSD \(60%\)/);
    expect(t).toContain("Fee on what a trade pays in 0.30%");
    expect(t).toContain("10 YES through this curve 6.05 tUSD");
    // A size the curve cannot supply says so, rather than showing a price.
    expect(t).toContain("100 YES through this curve more than it holds");
    expect(t).not.toContain("Close curve");
  });

  it("offer Close only on the viewer's own curve", () => {
    const html = render(createElement(CurveList, { curves: [curveView(1), curveView(2, { mine: true })], market: trading, onClose: () => {} }));
    expect(html.match(/Close curve/g)?.length).toBe(1);
    expect(text(html)).toContain("Yours");
  });

  it("render nothing for a market with no curve", () => {
    expect(render(createElement(CurveList, { curves: [], market: trading }))).toBe("");
  });

  it("render no card for the demo's client, nor where there is no curve and no sets to open one", () => {
    state.client = {};
    const position = { marketId: trading.datum.marketId, yes: 10n, no: 10n };
    expect(render(createElement(CurvesCard, { market: trading, info: phaseOf(trading.datum, NOW), position }))).toBe("");
    state.client = liquidClient;
    expect(render(createElement(CurvesCard, { market: trading, info: phaseOf(trading.datum, NOW), position: null }))).toBe("");
    // Past the cutoff nobody can open one.
    const later = trading.datum.cutoff + 1;
    expect(render(createElement(CurvesCard, { market: trading, info: phaseOf(trading.datum, later), position }))).toBe("");
  });

  it("let a holder of complete sets open one, with the reserves the curve will hold", () => {
    state.client = liquidClient;
    const position = { marketId: trading.datum.marketId, yes: 12n, no: 10n };
    const t = text(render(createElement(CurvesCard, { market: trading, info: phaseOf(trading.datum, NOW), position })));
    expect(t).toContain("Curves");
    expect(t).toContain("Open a curve from your sets");
    expect(t).toContain("Sets (of 10)");
    // At 0.5 the curve holds every token of the 10 sets.
    expect(t).toContain("The curve holds 10 YES · 10 NO");
    expect(t).toContain("You keep 0 YES · 0 NO");
    expect(t).toContain("Curves need no deployment: each curve transaction carries the script whole. Not audited.");
  });

  it("refuse more sets than the wallet holds", () => {
    const html = render(createElement(OpenCurveForm, { market: trading, sets: 0n, onOpen: () => {} }));
    expect(text(html)).toContain("Enter a whole number of sets.");
    expect(/<button[^>]*>Open curve<\/button>/.exec(html)?.[0]).toMatch(/disabled=""/);
  });
});

describe("wADA", () => {
  it("is explained only on a wADA market", () => {
    expect(render(createElement(WadaNote, { asset: trading.datum.collateral }))).toBe("");
    const t = text(render(createElement(WadaNote, { asset: wadaClass() })));
    expect(t).toContain("wADA is ADA wrapped one for one by the wrapped_ada script, and redeemable for ADA at any time.");
  });

  it("is not a token merely named wADA", () => {
    expect(render(createElement(WadaNote, { asset: { policy: "ab".repeat(28), name: wadaClass().name } }))).toBe("");
  });

  it("says what a trade wraps or unwraps", () => {
    expect(text(render(createElement(WadaNote, { asset: wadaClass(), for: "bid" })))).toContain("This bid locks wADA: the app wraps that much ADA");
    expect(text(render(createElement(WadaNote, { asset: wadaClass(), for: "buy" })))).toContain("You pay in ADA");
    expect(text(render(createElement(WadaNote, { asset: wadaClass(), for: "sell" })))).toContain("unwrapped to ADA");
  });

  it("names the ADA balance in the position panel, wherever the collateral is named", () => {
    state.client = {};
    const t = text(
      render(
        createElement(ActionPanel, {
          market: wadaMarket,
          info: phaseOf(wadaMarket.datum, NOW),
          position: { marketId: trading.datum.marketId, yes: 0n, no: 0n },
          collateralBalance: 5_000_000n,
        }),
      ),
    );
    expect(t).toContain("Wallet: 5.00 ADA, wrapped to wADA as you pay");
    expect(t).toContain("This market is priced in wADA.");
    expect(t).toContain("Your ADA balance is lower than this.");
  });
});

describe("collect orders", () => {
  const position = { marketId: trading.datum.marketId, yes: 7n, no: 0n };

  it("are offered from the position panel, with the 1% and the cancel that pays out", () => {
    state.client = liquidClient;
    const t = text(render(createElement(CollectOrderSection, { market: trading, info: phaseOf(trading.datum, NOW), position })));
    expect(t).toContain("Leave a collect order");
    expect(t).toContain("keeping 1.00% of the unit");
    expect(t).toContain("The proceeds stay in the order: cancel it once, from your portfolio, to receive them");
    expect(t).toContain("On a Void market it is never filled");
    expect(t).toContain("YES to leave (of 7)");
  });

  it("are not offered by the demo's client, without tokens, or once the result is final", () => {
    state.client = {};
    expect(render(createElement(CollectOrderSection, { market: trading, info: phaseOf(trading.datum, NOW), position }))).toBe("");
    state.client = liquidClient;
    const none = { marketId: trading.datum.marketId, yes: 0n, no: 0n };
    expect(render(createElement(CollectOrderSection, { market: trading, info: phaseOf(trading.datum, NOW), position: none }))).toBe("");
    const final = { ...trading.datum, status: { type: "Decided" as const, outcome: "Yes" as const } };
    expect(render(createElement(CollectOrderSection, { market: { ...trading, datum: final }, info: phaseOf(final, NOW), position }))).toBe("");
  });

  const order = (over: Partial<OrderView> = {}): OrderView => ({
    ref: { txHash: "cd".repeat(32), outputIndex: 1 },
    marketId: trading.datum.marketId,
    side: "Yes",
    kind: "ask",
    collateral: trading.datum.collateral,
    price: collectPriceOf(unit),
    size: 0n,
    minFill: 1n,
    validUntil: trading.datum.claimDeadline,
    owner: { type: "VerificationKey", hash: "ee".repeat(28) },
    offered: 0n,
    proceeds: 7n * 990_000n,
    lovelace: 2_000_000n,
    mine: true,
    ...over,
  });
  const markets = new Map([[trading.datum.marketId, trading]]);

  it("are listed in the portfolio, with what a keeper collected and the cancel that pays it out", () => {
    const t = text(render(createElement(CollectOrderList, { orders: [order()], markets, now: NOW, onCancel: () => {} })));
    expect(t).toContain("Collect orders");
    expect(t).toContain("Collected: cancel to receive the proceeds");
    expect(t).toContain("Receive the proceeds");
  });

  it("list nothing when the holder has none: an ordinary ask is not one", () => {
    expect(render(createElement(CollectOrderList, { orders: [], markets, now: NOW, onCancel: () => {} }))).toBe("");
    const ordinary = order({ validUntil: trading.datum.cutoff, price: { num: unit / 2n, den: 1n } });
    expect(render(createElement(CollectOrderList, { orders: [ordinary], markets, now: NOW, onCancel: () => {} }))).toBe("");
  });
});
