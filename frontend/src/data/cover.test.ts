// Price cover in the data layer (spec §13), on the demo client: finding the
// market, quoting from its book, buying through trade(), and writing cover
// in one step. The SDK's suite runs the same steps on the TxEmulator.

import { adaUsdQuestion, adaUsdTerms } from "verdict-off-chain";
import { describe, expect, it } from "vitest";

import { VerdictError } from "./client";
import { coverMatches, coverQtyOf, coverQuoteOf } from "./cover";
import { demoMarketId, TUSD } from "./mock/fixtures";
import { DEMO_OWNER } from "./mock/orders";
import { MockClient } from "./mock/MockClient";
import type { Market, TradeQuote } from "./types";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const DAY = 86_400_000;
const ADA = 1_000_000n;
const ctx = { address: "addr_test1_cover_buyer", wallet: null };

const client = () => new MockClient({ now: () => NOW, latencyMs: 0 });

/** The demo's trading market asks "at or above 0.6500" a day after its cutoff. */
async function openMarket(c: MockClient): Promise<{ m: Market; observeAt: number }> {
  const m = (await c.getMarket(demoMarketId("open")))!;
  return { m, observeAt: adaUsdTerms(m.question!)!.observeAt };
}

describe("finding cover", () => {
  it("offers the trading market for a worry at its threshold on its date, and nothing else", async () => {
    const c = client();
    const { observeAt } = await openMarket(c);
    const found = await c.findCover({ holding: 1_000n * ADA, worry: "0.65", date: observeAt });
    expect(found).toEqual([
      {
        marketId: demoMarketId("open"),
        threshold: "0.6500",
        observeAt,
        exact: true,
        thresholdGapBps: 0,
        dateGapMs: 0,
        collateral: TUSD,
        unit: 1_000_000n,
        cutoff: observeAt - DAY,
      },
    ]);
    // Two days off and 5% lower is still offered, as a near match.
    const near = await c.findCover({ holding: 1_000n * ADA, worry: "0.62", date: observeAt + 2 * DAY });
    expect(near.map((x) => [x.exact, x.thresholdGapBps])).toEqual([[false, 483]]);
  });

  it("says so when no market covers the worry", async () => {
    const c = client();
    const { observeAt } = await openMarket(c);
    expect(await c.findCover({ holding: 1_000n * ADA, worry: "0.30", date: observeAt })).toEqual([]);
    expect(await c.findCover({ holding: 1_000n * ADA, worry: "0.65", date: observeAt + 30 * DAY })).toEqual([]);
    // The closed and resolved demo markets ask about 0.55 to 1.00, but nobody can buy them any more.
    expect(await c.findCover({ holding: 1_000n * ADA, worry: "0.60", date: NOW })).toEqual([]);
  });

  it("refuses a request it cannot read, in words", async () => {
    const c = client();
    await expect(c.findCover({ holding: 0n, worry: "0.65", date: NOW })).rejects.toThrow("Enter the ADA you hold.");
    await expect(c.findCover({ holding: ADA, worry: "sixty cents", date: NOW })).rejects.toThrow(/USD per ADA/);
    await expect(c.findCover({ holding: ADA, worry: "0.65", date: NOW, payout: 0n })).rejects.toThrow(/above zero/);
  });

  it("leaves out a market with a serious warning, an unverified question, or a collateral not in US dollars", async () => {
    const { m, observeAt } = await openMarket(client());
    const req = { holding: 1_000n * ADA, worry: "0.65", date: observeAt };
    expect(coverMatches([m], req, [TUSD], NOW)).toHaveLength(1);
    const serious = { ...m, warnings: [{ level: "serious" as const, code: "resolver-unknown" as const, tag: "Unknown resolver", text: "" }] };
    expect(coverMatches([serious], req, [TUSD], NOW)).toEqual([]);
    const caution = { ...m, warnings: [{ level: "caution" as const, code: "question-unread" as const, tag: "Question not read", text: "" }] };
    expect(coverMatches([caution], req, [TUSD], NOW)).toHaveLength(1);
    expect(coverMatches([{ ...m, questionVerified: false }], req, [TUSD], NOW)).toEqual([]);
    expect(coverMatches([m], req, [{ policy: "cc".repeat(28), name: TUSD.name }], NOW)).toEqual([]);
    const reworded = { ...m, question: { ...adaUsdQuestion("0.6500", observeAt), voidRule: "Never void." } };
    expect(coverMatches([reworded], req, [TUSD], NOW)).toEqual([]);
  });
});

describe("quoting and buying cover", () => {
  it("quotes the default cover from the book, with its payoff table, and buys it with trade()", async () => {
    const c = client();
    const { observeAt } = await openMarket(c);
    const req = { holding: 1_000n * ADA, worry: "0.65", date: observeAt };
    const q = await c.quoteCover(demoMarketId("open"), req);
    // 1,000 ADA at 0.65 is 650 USD; a further 10% fall takes 65: 65 NO.
    expect(q).toMatchObject({ qty: 65n, payout: 65_000_000n, error: null });
    const trade = await c.quoteTrade({ marketId: demoMarketId("open"), action: "buy", side: "No", qty: 65n });
    expect(q.premium).toBe(trade.chosen!.collateral);
    expect(q.premiumBps).toBe(Number((q.premium! * 10_000n) / q.payout));
    expect(q.buy).toEqual({ marketId: demoMarketId("open"), action: "buy", side: "No", qty: 65n, limit: { num: q.premium, den: 65n } });
    const row = (c: string) => q.payoff.find((r) => r.case === c)!;
    expect(row("0.6500")).toEqual({ case: "0.6500", holding: 650_000_000n, coverPays: 0n, withCover: 650_000_000n - q.premium! });
    expect(row("0.5850")).toEqual({ case: "0.5850", holding: 585_000_000n, coverPays: 65_000_000n, withCover: 650_000_000n - q.premium! });
    expect(row("void")).toMatchObject({ coverPays: 32_500_000n, holding: null });

    const before = (await c.balancesOf(ctx.address)).collateral;
    await c.trade(ctx, q.buy!);
    expect(before - (await c.balancesOf(ctx.address)).collateral).toBe(q.premium);
    expect((await c.positionsOf(ctx.address)).find((p) => p.marketId === demoMarketId("open"))?.no).toBeGreaterThanOrEqual(65n);
  });

  it("an explicit payout is rounded up to whole tokens", async () => {
    const c = client();
    const { observeAt } = await openMarket(c);
    const q = await c.quoteCover(demoMarketId("open"), { holding: ADA, worry: "0.65", date: observeAt, payout: 2_500_000n });
    expect([q.qty, q.payout]).toEqual([3n, 3_000_000n]);
    // Minting 3 sets (3.015 with the fee) and selling the YES into the 0.60 bid beats the 0.41 NO ask (1.23).
    expect(q.quote.chosen?.route).toBe("mint");
    expect(q.premium).toBe(3_015_000n - 3n * 600_000n);
  });

  it("says why when the book cannot fill the cover", () => {
    const m = { datum: { marketId: "ab".repeat(32), unit: ADA }, question: adaUsdQuestion("0.50", NOW + DAY), questionVerified: true } as unknown as Market;
    const none: TradeQuote = { action: "buy", side: "No", qty: 5n, chosen: null, options: [{ route: "book", error: "the No asks sell 2 of 5" }], error: null };
    const q = coverQuoteOf(m, { holding: ADA, worry: "0.50", date: NOW + DAY }, 5n, none);
    expect(q).toMatchObject({ premium: null, premiumBps: null, buy: null, error: "book: the No asks sell 2 of 5" });
    expect(q.payoff.find((r) => r.case === "0.4500")!.withCover).toBe(450_000n + 5n * ADA);
    expect(() => coverQtyOf(m, { holding: 1n, worry: "0.50", date: NOW })).toThrow(/too small/);
  });

  it("refuses to quote cover on a market that does not ask about ADA/USD", () => {
    const m = { datum: { marketId: "cd".repeat(32), unit: ADA }, question: { title: "Will it rain?", description: "", sources: [], voidRule: "" }, questionVerified: true } as unknown as Market;
    const q: TradeQuote = { action: "buy", side: "No", qty: 1n, chosen: null, options: [], error: null };
    expect(() => coverQuoteOf(m, { holding: ADA, worry: "0.50", date: NOW }, 1n, q)).toThrow(VerdictError);
  });
});

describe("writing cover", () => {
  it("previews, then mints and rests the NO ask in one step, keeping the YES", async () => {
    const c = client();
    const w = { address: DEMO_OWNER, wallet: null };
    const req = { marketId: demoMarketId("open"), sets: 10n, premium: 380_000n };
    const preview = await c.previewWriteCover(req);
    expect(preview).toMatchObject({ deposit: 10_050_000n, keepsYes: 10n });
    expect(preview.payoff).toEqual([
      { case: "above", writerNet: 3_800_000n - 50_000n },
      { case: "below", writerNet: 3_800_000n - 10_050_000n },
      { case: "void", writerNet: 3_800_000n + 5_000_000n - 10_050_000n },
      { case: "timeout", writerNet: 3_800_000n + 5_000_000n - 10_050_000n },
      { case: "unfilled", writerNet: -50_000n },
    ]);
    const held = (await c.positionsOf(w.address)).find((p) => p.marketId === req.marketId) ?? { yes: 0n, no: 0n };
    await c.writeCover(w, req);
    const now = (await c.positionsOf(w.address)).find((p) => p.marketId === req.marketId)!;
    expect([now.yes - held.yes, now.no - held.no]).toEqual([10n, 0n]);
    const book = await c.orderBook(req.marketId, w.address);
    const mine = book.no.asks.filter((o) => o.mine);
    expect(mine.map((o) => [o.size, o.price])).toContainEqual([10n, { num: 380_000n, den: 1n }]);
    // It is now the best NO ask: cover bought next fills from it.
    const q = await c.quoteCover(req.marketId, { holding: ADA, worry: "0.65", date: NOW, payout: 4n * ADA });
    expect(q.premium).toBe(4n * 380_000n);
  });

  it("refuses a premium of a unit or more, or nothing, and a market that no longer trades", async () => {
    const c = client();
    const w = { address: DEMO_OWNER, wallet: null };
    for (const premium of [1_000_000n, 2_000_000n, 0n]) {
      await expect(c.previewWriteCover({ marketId: demoMarketId("open"), sets: 1n, premium })).rejects.toThrow(/below the unit/);
      await expect(c.writeCover(w, { marketId: demoMarketId("open"), sets: 1n, premium })).rejects.toThrow(/below the unit/);
    }
    await expect(c.writeCover(w, { marketId: demoMarketId("closed"), sets: 1n, premium: 300_000n })).rejects.toThrow(/while the market trades/);
    await expect(c.writeCover(w, { marketId: demoMarketId("open"), sets: 0n, premium: 300_000n })).rejects.toThrow(/positive number of sets/);
  });

  it("leaves nothing behind when the writer cannot pay for the sets", async () => {
    const c = client();
    const poor = { address: "addr_test1_cover_poor", wallet: null };
    const book = (await c.orderBook(demoMarketId("open"))).no.asks.length;
    await expect(c.writeCover(poor, { marketId: demoMarketId("open"), sets: 1_000n, premium: 300_000n })).rejects.toThrow(/Not enough tUSD/);
    expect((await c.orderBook(demoMarketId("open"))).no.asks.length).toBe(book);
  });
});
