// The price cover page (spec §13): reading the holder's form, how a market's
// match is described, the quote's payoff lines, and the quote and the matches
// as markup (react-dom/server, no DOM), on the demo client.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { adaUsdTerms } from "verdict-off-chain";
import { describe, expect, it } from "vitest";

import { demoMarketId } from "../../data/mock/fixtures";
import { MockClient } from "../../data/mock/MockClient";
import type { CoverMatch } from "../../data/types";
import { CoverMatches, CoverQuoteView } from "../../pages/Cover";
import { BuildApiSection } from "./BuildApiSection";
import { CoverLink, CoverSection } from "./CoverLink";
import { coverOutcomes, coverRequestOf, coverTermsOf, dayOf, matchNote, parseDay, signedCollateral, writableMarkets, writerCase } from "./cover-view";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const DAY = 86_400_000;
const client = () => new MockClient({ now: () => NOW, latencyMs: 0 });

const match = (over: Partial<CoverMatch> = {}): CoverMatch => ({
  marketId: "aa".repeat(32),
  threshold: "0.6500",
  observeAt: Date.UTC(2026, 11, 20, 19, 21),
  exact: true,
  thresholdGapBps: 0,
  dateGapMs: 0,
  collateral: { policy: "bb".repeat(28), name: "74555344" },
  unit: 1_000_000n,
  cutoff: Date.UTC(2026, 11, 19, 19, 21),
  ...over,
});

describe("the holder's form", () => {
  it("reads a holding, a price and a day, with the payout optional", () => {
    expect(coverRequestOf({ holding: "1,000", worry: "0.30", date: "2026-12-20", payout: "" })).toEqual({
      req: { holding: 1_000_000_000n, worry: "0.30", date: Date.UTC(2026, 11, 20, 12), payout: undefined },
    });
    expect(coverRequestOf({ holding: "1000", worry: "0.30", date: "2026-12-20", payout: "25" })).toMatchObject({ req: { payout: 25_000_000n } });
    // Not filled in yet: nothing to say.
    expect(coverRequestOf({ holding: "1000", worry: "", date: "", payout: "" })).toEqual({ error: null });
  });

  it("refuses what it cannot read, in words", () => {
    const base = { holding: "1000", worry: "0.30", date: "2026-12-20", payout: "" };
    expect(coverRequestOf({ ...base, holding: "0" })).toEqual({ error: "Enter the ADA you hold, like 1000." });
    expect(coverRequestOf({ ...base, holding: "1.0000001" })).toEqual({ error: "Enter the ADA you hold, like 1000." });
    expect(coverRequestOf({ ...base, worry: "-0.3" })).toEqual({ error: "Enter a price in USD per ADA, like 0.30." });
    expect(coverRequestOf({ ...base, worry: "0" })).toEqual({ error: "Enter a price in USD per ADA, like 0.30." });
    expect(coverRequestOf({ ...base, date: "2026-02-30" })).toEqual({ error: "Choose a date." });
    expect(coverRequestOf({ ...base, payout: "0" })).toEqual({ error: "Enter what the cover should pay, above zero, or leave it empty." });
    expect(parseDay("20/12/2026")).toBeNull();
    expect(dayOf(Date.UTC(2026, 11, 20, 23, 59))).toBe("2026-12-20");
  });
});

describe("how a match is described", () => {
  it("says whether it is the price and day asked, and how far off it is", () => {
    expect(matchNote(match())).toBe("your price, on your day");
    expect(matchNote(match({ exact: false, thresholdGapBps: 483, dateGapMs: 2 * DAY }))).toBe("4.83% above your price, 2 days after your date");
    expect(matchNote(match({ exact: false, thresholdGapBps: -1000, dateGapMs: -DAY }))).toBe("10% below your price, 1 day before your date");
    expect(matchNote(match({ exact: false, thresholdGapBps: 0, dateGapMs: 3 * 3_600_000 }))).toBe("your price, same day");
  });

  it("signs a writer's net and names its cases", () => {
    expect(signedCollateral(1_200_000n)).toBe("+1.20 tUSD");
    expect(signedCollateral(-800_000n)).toBe("−0.80 tUSD");
    expect(signedCollateral(0n)).toBe("0.00 tUSD");
    expect(writerCase("unfilled")).toBe("Nobody buys: cancel, burn the sets back");
    expect(writerCase("timeout")).toBe("Nobody proposes by the timeout");
  });
});

describe("the quote on the demo's trading market", () => {
  it("lists what the cover pays back below, above, on Void and with no proposal, and the ladder", async () => {
    const c = client();
    const m = (await c.getMarket(demoMarketId("open")))!;
    const terms = coverTermsOf(m)!;
    expect(terms).toEqual(adaUsdTerms(m.question!));
    const req = { holding: 1_000_000_000n, worry: terms.threshold, date: terms.observeAt };
    const [found] = await c.findCover(req);
    const q = await c.quoteCover(found.marketId, req);
    expect(coverOutcomes(q, found.threshold, found.observeAt)).toEqual([
      [`ADA/USD below 0.6500 at ${new Date(found.observeAt).toISOString().slice(0, 16).replace("T", " ")} UTC`, "65.00 tUSD"],
      ["At or above 0.6500", "nothing"],
      ["The market resolves Void", "32.50 tUSD"],
      ["Nobody proposes a result by the timeout", "32.50 tUSD"],
    ]);
    const html = renderToStaticMarkup(createElement(CoverQuoteView, { quote: q, match: found, onBuy: () => {}, blocked: null }));
    expect(html).toContain("65 NO on this market");
    expect(html).toContain("What it pays you back");
    expect(html).toContain("No proposal");
    expect(html).toContain(`Buy cover: 65 NO for ${(Number(q.premium) / 1e6).toString()}`);
    expect(html).toContain("tUSD is a test asset with no value");
  });

  it("offers only verified ADA/USD markets still trading to a writer", async () => {
    const c = client();
    const all = await c.listMarkets();
    const w = writableMarkets(all, NOW);
    expect(w.map((x) => x.m.datum.marketId)).toEqual([demoMarketId("open")]);
    expect(writableMarkets(all, w[0].m.datum.cutoff)).toEqual([]);
  });

  it("lists the matches as one choice each, with the market's page", () => {
    const html = renderToStaticMarkup(createElement(CoverMatches, { found: [match(), match({ marketId: "cc".repeat(32), exact: false, thresholdGapBps: 200, dateGapMs: DAY })], selected: "aa".repeat(32), onSelect: () => {} }));
    expect(html).toContain("Markets that cover it");
    expect(html).toContain("ADA/USD at or above 0.6500 at 2026-12-20 19:21 UTC");
    expect(html).toContain("2% above your price, 1 day after your date");
    expect(html.match(/type="radio"/g)).toHaveLength(2);
    expect(html).toContain(`href="#/market/${"cc".repeat(32)}"`);
  });
});

describe("the pointers to cover and to the build API", () => {
  it("shows on an ADA/USD market's page while it trades, and not after", async () => {
    const c = client();
    const open = (await c.getMarket(demoMarketId("open")))!;
    const html = renderToStaticMarkup(createElement(CoverLink, { m: open, now: NOW }));
    expect(html).toContain(`href="#/cover/${demoMarketId("open")}"`);
    expect(html).toContain("Each NO here pays 1.00 tUSD if ADA/USD is below");
    expect(renderToStaticMarkup(createElement(CoverLink, { m: open, now: open.datum.cutoff }))).toBe("");
    const closed = (await c.getMarket(demoMarketId("closed")))!;
    expect(renderToStaticMarkup(createElement(CoverLink, { m: closed, now: NOW }))).toBe("");
    expect(renderToStaticMarkup(createElement(CoverSection))).toContain('href="#/cover"');
  });

  it("names the endpoint and links the API reference", () => {
    const html = renderToStaticMarkup(createElement(BuildApiSection));
    expect(html).toContain("POST /api/build");
    expect(html).toContain('href="https://github.com/OoJae/verdict/blob/main/docs/api.md"');
    expect(html).toContain("4096 bytes a request; 10 builds a minute per caller");
  });
});
