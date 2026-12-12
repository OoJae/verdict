// Collect orders on the TxEmulator, with the order validator as it is: a
// holder leaves an ask of their winning side at 0.99 of the unit, valid until
// the claim deadline; once the result is final a keeper fills it and redeems
// the tokens in the same transaction, keeping the difference; the proceeds
// wait in the order until the holder cancels. The must-reject cases pay the
// holder short or elsewhere, redeem the tokens before the result is final, and
// lure the keeper with asks that pay it nothing.

import { output } from "@meshsdk/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { writeAttackReport } from "./attacks.testkit.js";
import { collectables, collectFillParts, collectOrderParts, collectPrice, DEFAULT_COLLECT_TIP_BPS } from "./collect.js";
import { setupWorld, type World } from "./emulator.testkit.js";
import { orderNext, poolOut, positionsPart, swap } from "./mutate.testkit.js";
import { burnSetParts, cancelOrderParts, fillOrderParts, orderLabel, orderNextLabel, placeOrderParts, proposeResolutionParts } from "./parts.js";
import { askFor, listOrders } from "./readers.js";
import { createMarket, faucet, keyCred, market, mintSets, orders, pools, sides, TTL, tusdOf, UNIT } from "./scenario.testkit.js";
import type { Outcome } from "./types.js";

describe("collect orders on the TxEmulator", () => {
  let base: World;

  beforeAll(async () => {
    base = await setupWorld();
    for (const k of base.traders) await faucet(base, k, 200_000_000n);
  }, 120_000);

  const holder = () => base.traders[0]!;
  const keeper = () => base.traders[1]!;
  const thief = () => base.traders[2]!;

  /** A market where the holder minted 10 sets and left a collect order of 10 YES. */
  async function withOrder(tipBps?: number) {
    const w = await base.fork();
    const { marketId } = await createMarket(w);
    await mintSets(w, holder(), marketId, 10n);
    const m = await market(w, marketId);
    const place = collectOrderParts(w.ctx, { owner: keyCred(holder()), market: m.datum, side: "Yes", qty: 10n, tipBps, now: w.now() });
    expect(place.datum.validUntil).toBe(m.datum.claimDeadline);
    await w.send(holder(), place);
    const [order] = await orders(w, marketId);
    return { w, marketId, order: order! };
  }

  async function resolve(w: World, marketId: string, outcome: Outcome, final = true) {
    const m = await market(w, marketId);
    w.advanceTo(m.datum.resolveAfter + 1000);
    await w.send(w.resolver, proposeResolutionParts(w.ctx, { market: m, outcome, auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL }));
    const p = await market(w, marketId);
    if (final) w.advanceTo((p.datum.status as { finalizeAfter: number }).finalizeAfter + 1000);
    return market(w, marketId);
  }

  it("CO1, CO2: after a final Yes the keeper fills the order and redeems in one transaction, keeping the 1% tip", async () => {
    const { w, marketId, order } = await withOrder();
    expect(order.datum.priceNum * 10_000n).toBe(UNIT * BigInt(10_000 - DEFAULT_COLLECT_TIP_BPS) * order.datum.priceDen);
    const m = await resolve(w, marketId, "Yes");
    const [c, ...more] = collectables(w.ctx, m.datum, await orders(w, marketId), w.now());
    expect(more).toEqual([]);
    expect(c).toMatchObject({ side: "Yes", take: 10n, give: askFor(order.datum, 10n), payout: 10n * UNIT });
    const start = tusdOf(w, keeper());
    const action = collectFillParts(w.ctx, { market: m, pools: await pools(w, marketId), picks: [c!], now: w.now(), ttlMs: TTL });
    await w.send(keeper(), action);
    expect(tusdOf(w, keeper()) - start).toBe(action.profit);
    expect(action.profit).toBe((10n * UNIT * BigInt(DEFAULT_COLLECT_TIP_BPS)) / 10_000n);
    // The proceeds wait in the order (CO3); the holder cancels once to take them.
    const [filled] = await listOrders(w.em, w.scripts, { marketId, collateral: w.tusd, allowEmpty: true });
    expect(filled).toMatchObject({ offered: 0n, proceeds: action.paid });
    const before = tusdOf(w, holder());
    await w.send(holder(), cancelOrderParts(w.ctx, { orders: filled! }));
    expect(tusdOf(w, holder()) - before).toBe(action.paid);
  });

  it("CO2: nothing to collect before the result is final, on a losing side, or on a Void market", async () => {
    const { w, marketId } = await withOrder();
    const open = await market(w, marketId);
    expect(collectables(w.ctx, open.datum, await orders(w, marketId), w.now())).toEqual([]);
    const proposed = await resolve(w, marketId, "Yes", false);
    expect(collectables(w.ctx, proposed.datum, await orders(w, marketId), w.now())).toEqual([]);

    const no = await withOrder();
    const lost = await resolve(no.w, no.marketId, "No");
    expect(collectables(no.w.ctx, lost.datum, await orders(no.w, no.marketId), no.w.now())).toEqual([]);

    const v = await withOrder();
    const voided = await resolve(v.w, v.marketId, "Void");
    // A Void token redeems for half the unit, below the 0.99 the order asks.
    expect(collectables(v.w.ctx, voided.datum, await orders(v.w, v.marketId), v.w.now())).toEqual([]);
  });

  it("CO2: past the claim deadline the order has expired and nothing is collected", async () => {
    const { w, marketId } = await withOrder();
    const m = await resolve(w, marketId, "Yes");
    w.advanceTo(m.datum.claimDeadline + 1000);
    expect(collectables(w.ctx, m.datum, await orders(w, marketId), w.now())).toEqual([]);
  });

  it("collectPrice is exact and refuses a tip outside 1..5000 basis points", () => {
    expect(collectPrice({ unit: 2_000_000n })).toEqual({ num: 2_000_000n * 9_900n, den: 10_000n });
    expect(collectPrice({ unit: 2_000_000n }, 250)).toEqual({ num: 2_000_000n * 9_750n, den: 10_000n });
    for (const bad of [0, -1, 5001, 1.5]) expect(() => collectPrice({ unit: 1n }, bad)).toThrow(/tip/);
  });

  /** The keeper's own fill and redeem, for the mutations below. */
  async function valid(w: World, marketId: string) {
    const m = await market(w, marketId);
    const [c] = collectables(w.ctx, m.datum, await orders(w, marketId), w.now());
    return { m, c: c!, action: collectFillParts(w.ctx, { market: m, pools: await pools(w, marketId), picks: [c!], now: w.now(), ttlMs: TTL }) };
  }

  it("A106 (F1, F2, F3, CO3): paying the holder less than the price, or paying the proceeds anywhere but the order, is rejected", async () => {
    const { w, marketId, order } = await withOrder();
    await resolve(w, marketId, "Yes");
    const { c, action } = await valid(w, marketId);
    const label = orderNextLabel(order.utxo);
    const short = swap(action, label, [orderNext(order, c.take, c.give - 1n)]);
    expect((await w.reject(keeper(), short, "F3: one base unit short")).map((f) => f.label)).toContain(orderLabel(order.utxo));
    const value: Record<string, bigint> = { lovelace: order.lovelace, [w.scripts.testUsd.unit]: c.give };
    const elsewhere = swap(action, label, [output({ label, address: keeper().address, value })]);
    expect((await w.reject(keeper(), elsewhere, "F1: the proceeds paid to the keeper")).map((f) => f.label)).toContain(orderLabel(order.utxo));
    await w.send(keeper(), action);
  });

  it("A107 (K9, CO2): redeeming the order's tokens while the result can still be vetoed is rejected", async () => {
    const { w, marketId, order } = await withOrder();
    const m = await resolve(w, marketId, "Yes", false);
    expect(m.datum.status.kind).toBe("Proposed");
    expect(() => collectFillParts(w.ctx, { market: m, pools: [], picks: [{ order, side: "Yes", take: 10n, give: askFor(order.datum, 10n), payout: 10n * UNIT, profit: 1n }], now: w.now(), ttlMs: TTL })).toThrow(/Not valid yet/);
    // Forced: fill the order at its price and burn the ten YES alone for ten units while the proposal stands.
    const ps = await pools(w, marketId);
    const total = ps.reduce((s, x) => s + x.collateral, 0n);
    const template = burnSetParts(w.ctx, { market: m, pools: ps, k: 10n, now: w.now(), ttlMs: TTL });
    const early = swap(swap(template, "positions", [positionsPart(w.ctx, marketId, -10n, 0n)]), "pool", [poolOut(w.ctx, m.datum, total - 10n * UNIT)]);
    const fill = fillOrderParts(w.ctx, { order, take: 10n, now: w.now(), ttlMs: TTL });
    const labels = (await w.reject(keeper(), [early, fill], "K9: an unpaired burn during the challenge window")).map((f) => f.label);
    expect(labels).toContain("accountant");
  });

  it("A113 (CO2): the keeper fills no ask whose tokens redeem for no more than it pays, and refuses a hand-picked one", async () => {
    const w = await base.fork();
    const { marketId } = await createMarket(w);
    await mintSets(w, thief(), marketId, 20n);
    const m0 = await market(w, marketId);
    const { yes, no } = sides(w, marketId);
    // Asks valid until the claim deadline, like collect orders: 10 YES at the
    // whole unit, 5 YES at one base unit under it, and 10 NO (the losing side) at 0.01.
    const ask = (offer: typeof yes, amount: bigint, num: bigint, label: string) =>
      placeOrderParts(w.ctx, { owner: keyCred(thief()), offer, amount, ask: w.tusd, price: { num, den: 1n }, market: m0.datum, now: w.now(), validUntil: m0.datum.claimDeadline, expiry: "claimDeadline", label });
    await w.send(thief(), [ask(yes, 10n, UNIT, "atUnit"), ask(yes, 5n, UNIT - 1n, "underUnit"), ask(no, 10n, UNIT / 100n, "loser")]);
    const m = await resolve(w, marketId, "Yes");
    const book = await orders(w, marketId);
    const ps = await pools(w, marketId);
    const picks = collectables(w.ctx, m.datum, book, w.now());
    // Only the ask under the unit pays the keeper anything: 5 base units.
    expect(picks.map((p) => [p.take, p.profit])).toEqual([[5n, 5n]]);
    const atUnit = book.find((o) => o.offered === 10n && o.datum.priceNum === UNIT)!;
    const bait = { order: atUnit, side: "Yes" as const, take: 10n, give: askFor(atUnit.datum, 10n), payout: 10n * UNIT, profit: 1n };
    expect(() => collectFillParts(w.ctx, { market: m, pools: ps, picks: [bait], now: w.now(), ttlMs: TTL })).toThrow(/no more than/);
    const loser = book.find((o) => o.datum.priceNum === UNIT / 100n)!;
    const lure = { order: loser, side: "No" as const, take: 10n, give: askFor(loser.datum, 10n), payout: 10n * UNIT, profit: 1n };
    // The payout is worked out from the redeem itself, not taken from the pick: a losing side's claim fails.
    expect(() => collectFillParts(w.ctx, { market: m, pools: ps, picks: [lure], now: w.now(), ttlMs: TTL })).toThrow();
    await w.send(keeper(), collectFillParts(w.ctx, { market: m, pools: ps, picks, now: w.now(), ttlMs: TTL }));
  });

  afterAll(() => writeAttackReport("collect", "off-chain/src/verdict/collect.test.ts"));
});

