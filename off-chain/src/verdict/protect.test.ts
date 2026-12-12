// Price cover (spec §13): finding the market that covers a fall in ADA,
// quoting the cover from the live book, the payoff tables, and the writer's
// one transaction, on the TxEmulator from the writer's ask to the buyer's
// redemption. Markets that only look like cover are never offered (PC1, PC2)
// and a writer cannot ask more than the cover pays (PC4).

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type Failure, recordRejection, writeAttackReport } from "./attacks.testkit.js";
import { type Key, setupWorld, type World } from "./emulator.testkit.js";
import { cancelOrderParts, placeOrderParts, proposeResolutionParts, redeemParts } from "./parts.js";
import {
  type CoverCandidate,
  coverPayoff,
  coverTokensFor,
  findCover,
  quoteCover,
  suggestedPayout,
  usdPrice,
  writeCoverParts,
  writerPayoff,
} from "./protect.js";
import { effective, listOrders, payoutOf } from "./readers.js";
import { adaUsdQuestion } from "./resolution.js";
import { createMarket, faucet, keyCred, market, orders, pools, positions, sides, tusdOf, TTL } from "./scenario.testkit.js";

const ONE = 1_000_000n;
const DAY = 86_400_000;
const T0 = Date.parse("2027-01-15T12:00:00Z");

const TUSD = { policy: "aa".repeat(28), name: "74555344" };
const USDCX = { policy: "bb".repeat(28), name: "5553444378" };

const cand = (id: string, threshold: string, at: number, over: Partial<CoverCandidate> = {}): CoverCandidate => ({
  marketId: id.padEnd(64, "0"),
  question: adaUsdQuestion(threshold, at),
  questionVerified: true,
  tradable: true,
  collateral: TUSD,
  ...over,
});

const opts = { usdCollaterals: [TUSD, USDCX] };
const req = { holding: 1_000n * ONE, worry: "0.30", date: T0 };

const CHECK: Failure = { tag: "CHECK", index: 0, label: "priceCover", part: "priceCover", logs: [] };

afterAll(() => writeAttackReport("protect", "off-chain/src/verdict/protect.test.ts"));

describe("finding a market that covers a fall", () => {
  it("puts the exact market ahead, then the nearest date, then the nearest threshold", () => {
    const ms = [
      cand("c1", "0.32", T0),
      cand("c2", "0.30", T0 + DAY),
      cand("c3", "0.30", T0 + 60 * 60_000),
      cand("c4", "0.31", T0 - 2 * 60 * 60_000),
      cand("c5", "0.40", T0),
      cand("c6", "0.30", T0 + 5 * DAY),
    ];
    const found = findCover(ms, req, opts);
    expect(found.map((m) => m.marketId.slice(0, 2))).toEqual(["c3", "c1", "c4", "c2"]);
    expect(found[0]).toMatchObject({ exact: true, thresholdGapBps: 0, dateGapMs: 60 * 60_000, terms: { threshold: "0.30" } });
    expect(found[1]).toMatchObject({ exact: false, thresholdGapBps: 666, dateGapMs: 0 });
    expect(found[2]).toMatchObject({ exact: false, thresholdGapBps: 333, dateGapMs: -2 * 60 * 60_000 });
    // 0.40 is a third above the worry price and c6 is five days late: neither is offered.
  });

  it("says so when no market covers the date or the price", () => {
    expect(findCover([cand("c1", "0.30", T0 + 10 * DAY), cand("c2", "0.50", T0)], req, opts)).toEqual([]);
    expect(findCover([], req, opts)).toEqual([]);
    expect(() => findCover([], { ...req, worry: "thirty cents" }, opts)).toThrow(/Not a USD price/);
    expect(() => findCover([], { ...req, worry: "0" }, opts)).toThrow(/Not a USD price/);
  });

  it("leaves out markets that no longer trade", () => {
    expect(findCover([cand("c1", "0.30", T0, { tradable: false })], req, opts)).toEqual([]);
  });

  it("A138 (PC1): a market whose question only looks like the ADA/USD question is not offered", () => {
    const real = adaUsdQuestion("0.30", T0);
    const lookAlikes: [string, CoverCandidate][] = [
      ["a void rule that pays YES when a source is missing", cand("d1", "0.30", T0, { question: { ...real, voidRule: "Resolves Yes if either source has no such candle." } })],
      ["one source instead of two", cand("d2", "0.30", T0, { question: { ...real, sources: real.sources.slice(0, 1) } })],
      ["a reworded description", cand("d3", "0.30", T0, { question: { ...real, description: real.description.replace("at or above", "above") } })],
      ["a document that does not hash to the market's question hash", cand("d4", "0.30", T0, { questionVerified: false })],
      ["no question document at all", cand("d5", "0.30", T0, { question: null })],
      ["terms the app warns about", cand("d6", "0.30", T0, { warnings: ["The resolver is not one the app knows"] })],
    ];
    for (const [note, c] of lookAlikes) {
      expect(findCover([c], req, opts), note).toEqual([]);
      recordRejection([CHECK], `PC1: ${note}`);
    }
    expect(findCover([cand("d0", "0.30", T0)], req, opts)).toHaveLength(1);
  });

  it("A139 (PC2): a market paying in a token that is not a US dollar is not offered", () => {
    const fake = { policy: "cc".repeat(28), name: TUSD.name };
    expect(findCover([cand("e1", "0.30", T0, { collateral: fake })], req, opts)).toEqual([]);
    recordRejection([CHECK], "PC2: a token named tUSD under another policy");
    expect(findCover([cand("e2", "0.30", T0, { collateral: { policy: "", name: "" } })], req, opts)).toEqual([]);
    recordRejection([CHECK], "PC2: a market that pays in ADA");
    expect(findCover([cand("e3", "0.30", T0, { collateral: USDCX })], req, opts)).toHaveLength(1);
  });
});

describe("the payoff tables", () => {
  it("reads USD prices at twelve decimals, and sizes a payout", () => {
    expect(usdPrice("0.30")).toBe(300_000_000_000n);
    expect(usdPrice("1")).toBe(1_000_000_000_000n);
    expect(usdPrice("0.1234567890123")).toBeNull();
    expect(usdPrice("-1")).toBeNull();
    expect(coverTokensFor(2_500_000n, ONE)).toBe(3n);
    expect(coverTokensFor(3_000_000n, ONE)).toBe(3n);
    expect(coverTokensFor(0n, ONE)).toBe(0n);
    // 1,000 ADA at 0.30 is 300 USD; a 10% fall below it is 30 USD.
    expect(suggestedPayout(1_000n * ONE, "0.30")).toBe(30n * ONE);
  });

  it("the buyer: below the threshold the cover pays, at or above it does not", () => {
    const rows = coverPayoff({ holding: 1_000n * ONE, threshold: "0.30", worry: "0.28", qty: 30n, unit: ONE, premium: 6n * ONE });
    expect(rows.map((r) => r.case)).toEqual(["0.1500", "0.2250", "0.2700", "0.2800", "0.2970", "0.3000", "0.3300", "0.3750", "void", "timeout"]);
    const at = (c: string) => rows.find((r) => r.case === c)!;
    expect(at("0.2800")).toEqual({ case: "0.2800", holding: 280n * ONE, coverPays: 30n * ONE, withCover: 304n * ONE });
    expect(at("0.3000")).toEqual({ case: "0.3000", holding: 300n * ONE, coverPays: 0n, withCover: 294n * ONE });
    expect(at("0.1500").withCover).toBe(174n * ONE);
    expect(at("void")).toEqual({ case: "void", holding: null, coverPays: 15n * ONE, withCover: null });
    expect(at("timeout")).toEqual({ case: "timeout", holding: null, coverPays: 15n * ONE, withCover: null });
  });

  it("the payoff table pays what the redemption pays, in every way the market can end", () => {
    const unit = 2_000_000n;
    const qty = 7n;
    const rows = coverPayoff({ holding: 500n * ONE, threshold: "0.30", qty, unit, premium: 0n, prices: ["0.2999", "0.3000", "0.3001"] });
    const pays = (c: string) => rows.find((r) => r.case === c)!.coverPays;
    // The question asks "at or above 0.30?": at 0.2999 it ends No, at 0.3000 and above Yes.
    expect(pays("0.2999")).toBe(payoutOf({ kind: "Final", outcome: "No" }, unit, 0n, qty));
    expect(pays("0.3000")).toBe(payoutOf({ kind: "Final", outcome: "Yes" }, unit, 0n, qty));
    expect(pays("0.3001")).toBe(payoutOf({ kind: "Final", outcome: "Yes" }, unit, 0n, qty));
    expect(pays("void")).toBe(payoutOf({ kind: "Final", outcome: "Void" }, unit, 0n, qty));
    // Nobody proposed before the resolution timeout: the market reads as timed out at any later lower bound.
    const open = { kind: "Open" } as const;
    expect(pays("timeout")).toBe(payoutOf(effective(open, 1_000, 1_001), unit, 0n, qty));
    // A dispute nobody decides by decide_by is final Void.
    expect(pays("void")).toBe(payoutOf(effective({ kind: "Disputed", proposed: "No", disputer: { kind: "key", hash: "00".repeat(28) }, decideBy: 5 } as never, 1_000, 5), unit, 0n, qty));
    // The writer's YES is paid the rest of each unit: with no premium and no fee, what the buyer is paid and the
    // writer's net always add up to nothing, so the collateral the sets locked pays both in every case.
    const w = writerPayoff({ sets: qty, unit, premium: 0n, mintFeeBps: 0 });
    for (const [buyer, writer] of [["0.2999", "below"], ["0.3000", "above"], ["void", "void"], ["timeout", "timeout"]] as const) {
      expect(pays(buyer) + w.find((r) => r.case === writer)!.writerNet, buyer).toBe(0n);
    }
  });

  it("the writer: keeps the premiums above the threshold, pays the cover below it", () => {
    const rows = writerPayoff({ sets: 10n, unit: ONE, premium: 150_000n, mintFeeBps: 20 });
    // Ten sets cost 10 tUSD plus a 0.2% fee (20,000); ten asks fill at 0.15.
    expect(rows).toEqual([
      { case: "above", writerNet: 1_500_000n - 20_000n },
      { case: "below", writerNet: 1_500_000n - 10_020_000n },
      { case: "void", writerNet: 1_500_000n + 5_000_000n - 10_020_000n },
      { case: "timeout", writerNet: 1_500_000n + 5_000_000n - 10_020_000n },
      { case: "unfilled", writerNet: -20_000n },
    ]);
  });
});

let base: World;
let marketId: string;

beforeAll(async () => {
  base = await setupWorld();
  const [writer, buyer] = base.traders as [Key, Key];
  for (const k of [writer, buyer]) await faucet(base, k, 100_000_000n);
  marketId = (await createMarket(base, { unit: ONE })).marketId;
}, 240_000);

describe("writing and buying cover on the TxEmulator", () => {
  it("the writer mints and asks in one transaction; the buyer buys the cover and is paid when ADA ends below", async () => {
    const w = await base.fork();
    const [writer, buyer] = w.traders as [Key, Key];
    const settings = (await w.config()).utxo;
    const m = await market(w, marketId);

    const write = writeCoverParts(w.ctx, { market: m, settings, pools: await pools(w, marketId), sets: 10n, premium: 150_000n, owner: keyCred(writer), now: w.now(), ttlMs: TTL });
    const before = tusdOf(w, writer);
    await w.send(writer, write);
    expect(before - tusdOf(w, writer)).toBe(write.deposit);
    expect(positions(w, writer, marketId)).toEqual({ yes: 10n, no: 0n });
    const asks = await orders(w, marketId);
    expect(asks).toHaveLength(1);
    expect(asks[0]!.datum).toMatchObject({ offer: sides(w, marketId).no, ask: w.tusd, priceNum: 150_000n, priceDen: 1n, owner: keyCred(writer) });
    expect(asks[0]!.datum.validUntil).toBe(m.datum.cutoff);

    // 2.5 tUSD of cover is three NO: 0.45 tUSD from the writer's ask.
    const q = quoteCover(w.ctx, { market: await market(w, marketId), payout: 2_500_000n, orders: asks, pools: await pools(w, marketId), settings, now: w.now() });
    expect(q).toMatchObject({ route: "book", side: "No", qty: 3n, payout: 3_000_000n, premium: 450_000n, premiumBps: 1500 });
    const paid = tusdOf(w, buyer);
    await w.send(buyer, q);
    expect(paid - tusdOf(w, buyer)).toBe(450_000n);
    expect(positions(w, buyer, marketId)).toEqual({ yes: 0n, no: 3n });
    const left = await listOrders(w.em, w.scripts, { owner: keyCred(writer) });
    expect(left.map((o) => o.offered)).toEqual([7n]);

    // ADA ends below the threshold: the market resolves No, and the cover pays one unit a token.
    w.advanceTo(m.datum.resolveAfter);
    const p = proposeResolutionParts(w.ctx, { market: await market(w, marketId), outcome: "No", auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL });
    await w.send(w.resolver, p);
    w.advanceTo(p.finalizeAfter + 1);
    const got = tusdOf(w, buyer);
    const r = redeemParts(w.ctx, { market: await market(w, marketId), pools: await pools(w, marketId), yes: 0n, no: 3n, now: w.now() });
    expect(r.payout).toBe(3_000_000n);
    await w.send(buyer, r);
    expect(tusdOf(w, buyer) - got).toBe(3_000_000n);
  });

  it("a cap on the premium refuses a quote the book can no longer meet", async () => {
    const w = await base.fork();
    const [writer] = w.traders as [Key];
    const settings = (await w.config()).utxo;
    await w.send(writer, writeCoverParts(w.ctx, { market: await market(w, marketId), settings, pools: await pools(w, marketId), sets: 4n, premium: 200_000n, owner: keyCred(writer), now: w.now(), ttlMs: TTL }));
    const book = { market: await market(w, marketId), orders: await orders(w, marketId), pools: await pools(w, marketId), settings, now: w.now() };
    expect(quoteCover(w.ctx, { ...book, payout: 2n * ONE, maxPremium: 400_000n }).premium).toBe(400_000n);
    expect(() => quoteCover(w.ctx, { ...book, payout: 2n * ONE, maxPremium: 399_999n })).toThrow(/at or below/);
    // More cover than the book holds, with no YES bids to mint against: refused, not half-filled.
    expect(() => quoteCover(w.ctx, { ...book, payout: 5n * ONE })).toThrow();
    expect(() => quoteCover(w.ctx, { ...book, payout: 0n })).toThrow(/above zero/);
  });

  it("A140 (PC3): a cheap ask selling another market's NO is refused, not bought as cover", async () => {
    const w = await base.fork();
    const [writer, buyer] = w.traders as [Key, Key];
    const settings = (await w.config()).utxo;
    const other = (await createMarket(w, { unit: ONE })).marketId;
    // Cover written on another market at a fifteenth of the price, next to the real ask.
    await w.send(writer, writeCoverParts(w.ctx, { market: await market(w, other), settings, pools: await pools(w, other), sets: 5n, premium: 10_000n, owner: keyCred(writer), now: w.now(), ttlMs: TTL }));
    await w.send(writer, writeCoverParts(w.ctx, { market: await market(w, marketId), settings, pools: await pools(w, marketId), sets: 5n, premium: 150_000n, owner: keyCred(writer), now: w.now(), ttlMs: TTL }));
    const everything = await listOrders(w.em, w.scripts, {});
    expect(everything).toHaveLength(2);
    const p = { market: await market(w, marketId), payout: 3n * ONE, pools: await pools(w, marketId), settings, now: w.now() };
    expect(() => quoteCover(w.ctx, { ...p, orders: everything })).toThrow(/does not trade market/);
    recordRejection([CHECK], "PC3: an ask on another market's NO, handed in with the book");
    const q = quoteCover(w.ctx, { ...p, orders: await orders(w, marketId) });
    expect(q.premium).toBe(450_000n);
    expect(q.fills.map((f) => f.order.datum.offer)).toEqual([sides(w, marketId).no]);
    await w.send(buyer, q);
    expect(positions(w, buyer, marketId).no).toBe(3n);
    expect(positions(w, buyer, other).no).toBe(0n);
  });

  it("A141 (PC4): a writer cannot ask a premium of a unit or more, or nothing", async () => {
    const w = await base.fork();
    const [writer] = w.traders as [Key];
    const settings = (await w.config()).utxo;
    const p = { market: await market(w, marketId), settings, pools: await pools(w, marketId), sets: 2n, owner: keyCred(writer), now: w.now(), ttlMs: TTL };
    for (const premium of [ONE, ONE + 1n, 0n, -1n]) {
      expect(() => writeCoverParts(w.ctx, { ...p, premium }), String(premium)).toThrow(/below the unit/);
      recordRejection([CHECK], `PC4: a premium of ${premium} for a unit of ${ONE}`);
    }
    expect(() => writeCoverParts(w.ctx, { ...p, sets: 0n, premium: 100_000n })).toThrow(/at least one set/);
  });

  it("the writer's ask is an ordinary order on the writer's key, which the writer can cancel", async () => {
    const w = await base.fork();
    const [writer] = w.traders as [Key];
    const settings = (await w.config()).utxo;
    const m = await market(w, marketId);
    const p = { market: m, settings, pools: await pools(w, marketId), sets: 3n, premium: 120_000n, now: w.now(), ttlMs: TTL };
    // An owner script anyone can satisfy would let anyone cancel the ask and take the NO: refused.
    expect(() => writeCoverParts(w.ctx, { ...p, owner: { kind: "script", hash: w.scripts.order.hash } })).toThrow();
    const write = writeCoverParts(w.ctx, { ...p, owner: keyCred(writer) });
    // The same ask placed by hand: cover is the venue's own order, nothing new on chain.
    const hand = placeOrderParts(w.ctx, { owner: keyCred(writer), offer: sides(w, marketId).no, amount: 3n, ask: w.tusd, price: { num: 120_000n, den: 1n }, market: m.datum, now: w.now() });
    expect(write.ask).toEqual(hand.datum);
    await w.send(writer, write);
    const mine = await listOrders(w.em, w.scripts, { owner: keyCred(writer) });
    expect(mine).toHaveLength(1);
    await w.send(writer, cancelOrderParts(w.ctx, { orders: mine }));
    expect(positions(w, writer, marketId)).toEqual({ yes: 3n, no: 3n });
  });
});
