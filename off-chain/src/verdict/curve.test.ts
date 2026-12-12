// Curves (`curve`) on the TxEmulator: a maker opens one UTxO of YES and NO,
// buyers and sellers trade with it through the one-signature router, the
// price moves with every trade, and the owner closes or re-prices it. The
// must-reject cases force trades the curve refuses: one token past its
// product, after the cutoff, into a continuation with a new owner, another
// market's tokens, an emptied reserve, two curves paying into one
// continuation, a close by someone else, and a curve pointed at the
// continuation of an order filled in the same transaction.

import { output, spend } from "@meshsdk/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { writeAttackReport } from "./attacks.testkit.js";
import { curveDatumToData, curveRedeemerToData } from "./codec.js";
import { asCurve, curveAccepts, curveBuy, curveOf, curvePrice, type CurveUtxo, listCurves, openingReserves } from "./curve.js";
import { setupWorld, type World } from "./emulator.testkit.js";
import { swap } from "./mutate.testkit.js";
import {
  buyParts,
  closeCurveParts,
  curveLabel,
  curveNextLabel,
  curveTradeParts,
  fillOrderParts,
  openCurveParts,
  orderNextLabel,
  placeOrderParts,
  sellParts,
} from "./parts.js";
import { quantityOf, type MarketUtxo } from "./readers.js";
import { createMarket, faucet, keyCred, market, mintSets, orders, pools, positions, sides, TTL, tusdOf, UNIT, walletUtxos } from "./scenario.testkit.js";
import { noName, yesName } from "./scripts.js";
import type { CurveDatum } from "./types.js";

describe("curves on the TxEmulator", () => {
  let base: World;
  let marketId: string;
  let otherId: string;

  beforeAll(async () => {
    base = await setupWorld();
    for (const k of base.traders) await faucet(base, k, 500_000_000n);
    marketId = (await createMarket(base)).marketId;
    otherId = (await createMarket(base)).marketId;
    // The maker holds 200 sets of the market; the takers 50 each, and 20 of the other market.
    await mintSets(base, base.traders[0]!, marketId, 200n);
    for (const k of base.traders.slice(1)) {
      await mintSets(base, k, marketId, 50n);
      await mintSets(base, k, otherId, 20n);
    }
  }, 180_000);

  const maker = () => base.traders[0]!;
  const taker = () => base.traders[1]!;
  const thief = () => base.traders[2]!;

  /** A fork with one curve of the maker: 100 sets at a YES price of 0.6 and a 0.3% fee. */
  async function withCurve(opts: { priceBps?: number; feeBps?: number; sets?: bigint } = {}) {
    const w = await base.fork();
    const m = await market(w, marketId);
    const { yes, no } = openingReserves(opts.sets ?? 100n, opts.priceBps ?? 6000);
    const open = openCurveParts(w.ctx, { owner: keyCred(maker()), market: m.datum, yes, no, feeBps: opts.feeBps ?? 30, now: w.now() });
    await w.send(maker(), open);
    const [c] = await listCurves(w.em, w.scripts, { marketId });
    expect(c).toMatchObject({ yes, no, datum: { owner: keyCred(maker()), marketId, feeBps: opts.feeBps ?? 30, prevInput: null } });
    return { w, m, c: c! };
  }

  const fresh = async (w: World, c: CurveUtxo) => (await listCurves(w.em, w.scripts, { marketId })).find((x) => x.datum.owner.hash === c.datum.owner.hash)!;

  /** The router's buy, with the market's curves as a source. */
  async function buy(w: World, m: MarketUtxo, side: "Yes" | "No", qty: bigint, route?: "book" | "mint" | "curve") {
    return buyParts(w.ctx, {
      market: m,
      side,
      qty,
      orders: [],
      settings: (await w.config()).utxo,
      pools: await pools(w, marketId),
      curves: await listCurves(w.em, w.scripts, { marketId }),
      route,
      now: w.now(),
      ttlMs: TTL,
    });
  }

  /** A valid trade of `c` to (x2, y2) whose continuation is then replaced by `value`/`datum`/`address`. */
  function forced(
    w: World,
    c: CurveUtxo,
    m: MarketUtxo,
    valid: { yes: bigint; no: bigint },
    next: { value: Record<string, bigint>; datum?: CurveDatum; address?: string; lovelace?: bigint },
  ) {
    const trade = curveTradeParts(w.ctx, { curve: c, market: m, ...valid, now: w.now(), ttlMs: TTL });
    const datum = next.datum ?? { ...c.datum, prevInput: c.utxo.input };
    return swap(trade, curveNextLabel(c.utxo), [
      output({
        label: curveNextLabel(c.utxo),
        address: next.address ?? c.utxo.output.address,
        value: { lovelace: next.lovelace ?? c.lovelace, ...next.value },
        datum: { type: "inline", data: curveDatumToData(datum) },
      }),
    ]);
  }

  const units = (w: World, id = marketId) => ({ yes: w.scripts.pool.hash + yesName(id), no: w.scripts.pool.hash + noName(id) });

  it("a buyer of YES mints sets and sells the NO to the curve in one transaction; the price of YES rises", async () => {
    const { w, m, c } = await withCurve();
    const before = curvePrice(c, "Yes");
    expect(Number(before.num) / Number(before.den)).toBeCloseTo(0.6, 2);
    const held = positions(w, taker(), marketId);
    const spent = tusdOf(w, taker());
    const q = await buy(w, m, "Yes", 10n);
    expect(q.route).toBe("curve");
    expect(q.curveTrade!.sets + q.curveTrade!.got).toBe(10n);
    await w.send(taker(), q);
    expect(positions(w, taker(), marketId)).toEqual({ yes: held.yes + 10n, no: held.no });
    expect(spent - tusdOf(w, taker())).toBe(q.collateral);
    const after = await fresh(w, c);
    expect(after).toMatchObject({ yes: c.yes - q.curveTrade!.got, no: c.no + q.curveTrade!.sets });
    expect(after.datum.prevInput).toEqual(c.utxo.input);
    const p = curvePrice(after, "Yes");
    expect(p.num * before.den).toBeGreaterThan(before.num * p.den);
    // Ten YES at a price near 0.6 cost a little more than six tUSD a token's share of the unit, and less than the unit.
    expect(q.collateral).toBeGreaterThan((10n * UNIT * 6n) / 10n);
    expect(q.collateral).toBeLessThan(10n * UNIT);
  });

  it("a seller of YES gives the curve part of them for NO and burns the sets for collateral; the price of YES falls", async () => {
    const { w, m, c } = await withCurve();
    const held = positions(w, taker(), marketId);
    const start = tusdOf(w, taker());
    const q = sellParts(w.ctx, { market: m, side: "Yes", qty: 10n, orders: [], pools: await pools(w, marketId), curves: [c], now: w.now(), ttlMs: TTL });
    expect(q.route).toBe("curve");
    await w.send(taker(), q);
    expect(positions(w, taker(), marketId)).toEqual({ yes: held.yes - 10n, no: held.no });
    expect(tusdOf(w, taker()) - start).toBe(q.collateral);
    expect(q.collateral).toBe(q.curveTrade!.sets * UNIT);
    const after = await fresh(w, c);
    expect(after).toMatchObject({ yes: c.yes + q.curveTrade!.paid, no: c.no - q.curveTrade!.sets });
    expect(curvePrice(after, "Yes").num * curvePrice(c, "Yes").den).toBeLessThan(curvePrice(c, "Yes").num * curvePrice(after, "Yes").den);
  });

  it("a buyer of NO trades the same curve, and every trade leaves the product (less the fee) at least where it was", async () => {
    const { w, m, c } = await withCurve();
    await w.send(taker(), await buy(w, m, "No", 7n));
    const one = await fresh(w, c);
    await w.send(thief(), await buy(w, m, "Yes", 12n));
    const two = await fresh(w, c);
    for (const [a, b] of [[c, one], [one, two]] as const) {
      expect(curveAccepts(a.yes, a.no, b.yes, b.no, 30)).toBe(true);
      expect(b.yes * b.no).toBeGreaterThanOrEqual(a.yes * a.no);
    }
    expect(two.datum.prevInput).toEqual(one.utxo.input);
  });

  it("without curves the router quotes and routes exactly as before", async () => {
    const w = await base.fork();
    const m = await market(w, marketId);
    const { yes, no } = sides(w, marketId);
    // A YES ask and a NO bid, so the book and mint routes both quote.
    await w.send(thief(), [
      placeOrderParts(w.ctx, { owner: keyCred(thief()), offer: yes, amount: 10n, ask: w.tusd, price: { num: (UNIT * 7n) / 10n, den: 1n }, market: m.datum, now: w.now(), label: "ask" }),
      placeOrderParts(w.ctx, { owner: keyCred(thief()), offer: w.tusd, amount: 10n * (UNIT / 2n), ask: no, price: { num: 1n, den: UNIT / 2n }, market: m.datum, now: w.now(), label: "bid" }),
    ]);
    const book = await orders(w, marketId);
    const common = { market: m, side: "Yes" as const, qty: 5n, orders: book, settings: (await w.config()).utxo, pools: await pools(w, marketId), now: w.now(), ttlMs: TTL };
    const strip = (q: object) => JSON.stringify({ ...q, parts: undefined }, (_k, v: unknown) => (typeof v === "bigint" ? `${v}n` : v));
    const plain = buyParts(w.ctx, common);
    expect(plain.options.map((o) => o.route)).toEqual(["book", "mint"]);
    expect(strip(buyParts(w.ctx, { ...common, curves: [] }))).toBe(strip(plain));
    const sell = { market: m, side: "No" as const, qty: 5n, orders: book, pools: await pools(w, marketId), now: w.now(), ttlMs: TTL };
    const plainSell = sellParts(w.ctx, sell);
    expect(strip(sellParts(w.ctx, { ...sell, curves: [] }))).toBe(strip(plainSell));
    await w.send(taker(), buyParts(w.ctx, { ...common, curves: [] }));
  });

  it("the router takes the book when an ask is cheaper than the curve", async () => {
    const { w, m } = await withCurve();
    const yes = sides(w, marketId).yes;
    await w.send(thief(), placeOrderParts(w.ctx, { owner: keyCred(thief()), offer: yes, amount: 5n, ask: w.tusd, price: { num: UNIT / 2n, den: 1n }, market: m.datum, now: w.now() }));
    const q = buyParts(w.ctx, {
      market: m,
      side: "Yes",
      qty: 5n,
      orders: await orders(w, marketId),
      settings: (await w.config()).utxo,
      pools: await pools(w, marketId),
      curves: await listCurves(w.em, w.scripts, { marketId }),
      now: w.now(),
      ttlMs: TTL,
    });
    expect(q.route).toBe("book");
    expect(q.options.map((o) => o.route).sort()).toEqual(["book", "curve", "mint"]);
  });

  it("CV1: the owner closes the curve, or re-prices it by closing and opening in one transaction", async () => {
    const { w, m, c } = await withCurve();
    const held = positions(w, maker(), marketId);
    const { yes, no } = openingReserves(100n, 4000);
    await w.send(maker(), [closeCurveParts(w.ctx, { curves: c }), openCurveParts(w.ctx, { owner: keyCred(maker()), market: m.datum, yes, no, feeBps: 50, now: w.now() })]);
    const [again] = await listCurves(w.em, w.scripts, { marketId });
    expect(again).toMatchObject({ yes, no, datum: { feeBps: 50, prevInput: null } });
    expect(positions(w, maker(), marketId)).toEqual({ yes: held.yes + c.yes - yes, no: held.no + c.no - no });
    await w.send(maker(), closeCurveParts(w.ctx, { curves: again! }));
    expect(await listCurves(w.em, w.scripts, { marketId })).toEqual([]);
    expect(positions(w, maker(), marketId)).toEqual({ yes: held.yes + c.yes, no: held.no + c.no });
  });

  it("CV4: the SDK refuses a trade once the market's cutoff has passed", async () => {
    const { w, m, c } = await withCurve();
    w.advanceTo(m.datum.cutoff + 1000);
    expect(() => curveTradeParts(w.ctx, { curve: c, market: m, yes: c.yes - 1n, no: c.no + 2n, now: w.now(), ttlMs: TTL })).toThrow(/Window closed/);
  });

  it("A95 (CV5): taking one token more than the product allows, or one token for one at an even price, is rejected", async () => {
    const { w, m, c } = await withCurve({ priceBps: 5000, feeBps: 0 });
    const q = curveBuy(c, "Yes", 10n)!;
    const valid = { yes: c.yes - q.got, no: c.no + q.sets };
    const u = units(w);
    // The least YES the curve may keep for these NO in; one fewer breaks CV5.
    let floor = valid.yes;
    while (curveAccepts(c.yes, c.no, floor - 1n, valid.no, 0)) floor -= 1n;
    const greedy = forced(w, c, m, valid, { value: { [u.yes]: floor - 1n, [u.no]: valid.no } });
    expect((await w.reject(taker(), greedy, "CV5: one YES more than the product allows")).map((f) => f.label)).toContain(curveLabel(c.utxo));
    // At 100/100 one NO in for one YES out ends at 99·101 < 100·100.
    const even = forced(w, c, m, valid, { value: { [u.yes]: c.yes - 1n, [u.no]: c.no + 1n } });
    expect((await w.reject(taker(), even, "CV5: a dust trade of one for one")).map((f) => f.label)).toContain(curveLabel(c.utxo));
    // The boundary itself is accepted.
    await w.send(taker(), forced(w, c, m, valid, { value: { [u.yes]: floor, [u.no]: valid.no } }));
  });

  it("A96 (CV4): trading after the cutoff, or with no upper bound, is rejected", async () => {
    const { w, m, c } = await withCurve();
    const trade = curveTradeParts(w.ctx, { curve: c, market: m, yes: c.yes - 1n, no: c.no + 2n, now: w.now(), ttlMs: TTL });
    const open = { ...trade, window: {} };
    expect((await w.reject(taker(), open, "CV4: no upper bound")).map((f) => f.label)).toContain(curveLabel(c.utxo));
    w.advanceTo(m.datum.cutoff + 2000);
    const late = { ...trade, window: { from: m.datum.cutoff + 1000, until: m.datum.cutoff + 60_000 } };
    expect((await w.reject(taker(), late, "CV4: after the cutoff")).map((f) => f.label)).toContain(curveLabel(c.utxo));
  });

  it("A97 (CV1, CV2): closing without the owner, or trading the curve into a continuation with a new owner, is rejected", async () => {
    const { w, m, c } = await withCurve();
    const steal = closeCurveParts(w.ctx, { curves: c, auth: { kind: "key", keyHash: thief().pkh } });
    expect((await w.reject(thief(), steal, "CV1: closed by another key")).map((f) => f.label)).toContain(curveLabel(c.utxo));
    const valid = { yes: c.yes - 1n, no: c.no + 2n };
    const u = units(w);
    const takeover = forced(w, c, m, valid, { value: { [u.yes]: valid.yes, [u.no]: valid.no }, datum: { ...c.datum, owner: keyCred(thief()), prevInput: c.utxo.input } });
    expect((await w.reject(thief(), takeover, "CV2: a continuation naming the thief")).map((f) => f.label)).toContain(curveLabel(c.utxo));
    const elsewhere = forced(w, c, m, valid, { value: { [u.yes]: valid.yes, [u.no]: valid.no }, address: thief().address });
    expect((await w.reject(thief(), elsewhere, "CV2: a continuation at the thief's address")).map((f) => f.label)).toContain(curveLabel(c.utxo));
  });

  it("A98 (CV3, CV5): another market's tokens, a junk token, or an emptied reserve is rejected", async () => {
    const { w, m, c } = await withCurve();
    const u = units(w);
    const o = units(w, otherId);
    const valid = { yes: c.yes - 2n, no: c.no + 4n };
    const otherNo = forced(w, c, m, valid, { value: { [u.yes]: valid.yes, [u.no]: c.no, [o.no]: 4n }, lovelace: c.lovelace + 1_000_000n });
    expect((await w.reject(taker(), otherNo, "CV3: paid in another market's NO")).map((f) => f.label)).toContain(curveLabel(c.utxo));
    const junk = forced(w, c, m, valid, { value: { [u.yes]: valid.yes, [u.no]: valid.no, [w.scripts.testUsd.unit]: 1n }, lovelace: c.lovelace + 1_000_000n });
    expect((await w.reject(taker(), junk, "CV3: a junk token added")).map((f) => f.label)).toContain(curveLabel(c.utxo));
    // The taker holds 50 NO: pay the curve all of it but take every YES.
    const emptied = forced(w, c, m, valid, { value: { [u.no]: c.no + 50n } });
    expect((await w.reject(taker(), emptied, "CV5: the YES reserve emptied")).map((f) => f.label)).toContain(curveLabel(c.utxo));
  });

  it("A99 (CR1): the SDK will not route through a counterfeit curve", async () => {
    const { w, m, c } = await withCurve();
    const u = units(w);
    const o = units(w, otherId);
    const lookalike = (value: Record<string, bigint>, datum: CurveDatum, address = c.utxo.output.address) =>
      ({ ...c.utxo, output: { ...c.utxo.output, address, amount: Object.entries({ lovelace: c.lovelace, ...value }).map(([unit, q]) => ({ unit, quantity: String(q) })), plutusData: curveDatumToData(datum) as never } }) as typeof c.utxo;
    // A curve of the other market, a curve with a junk token, and a curve-shaped UTxO elsewhere.
    expect(asCurve(lookalike({ [o.yes]: 10n, [o.no]: 10n }, { ...c.datum, marketId: otherId }), w.scripts, marketId)).toBeNull();
    expect(asCurve(lookalike({ [u.yes]: 10n, [u.no]: 10n, [w.scripts.testUsd.unit]: 1n }, c.datum), w.scripts)).toBeNull();
    expect(asCurve(lookalike({ [u.yes]: 10n, [u.no]: 10n }, c.datum, w.scripts.order.address), w.scripts)).toBeNull();
    // Handed to the router as if it were a curve of this market, it is refused rather than skipped.
    const fake = lookalike({ [o.yes]: 10n, [o.no]: 10n }, { ...c.datum, marketId: otherId });
    const counterfeit = { ...c, utxo: fake, datum: { ...c.datum, marketId: otherId } };
    const settings = (await w.config()).utxo;
    expect(() => buyParts(w.ctx, { market: m, side: "Yes", qty: 3n, orders: [], settings, pools: [], curves: [counterfeit], route: "curve", now: w.now() })).toThrow(/Refusing curve/);
    expect(() => sellParts(w.ctx, { market: m, side: "Yes", qty: 3n, orders: [], pools: [], curves: [counterfeit], route: "curve", now: w.now() })).toThrow(/Refusing curve/);
    const plain = asCurve(c.utxo, w.scripts, marketId);
    expect(plain).not.toBeNull();
    expect(quantityOf(c.utxo, u.yes)).toBe(c.yes);
  });

  it("A100 (CV2): two curves paying into one continuation is rejected", async () => {
    const { w, m, c } = await withCurve();
    const { yes, no } = openingReserves(100n, 6000);
    await w.send(maker(), openCurveParts(w.ctx, { owner: keyCred(maker()), market: m.datum, yes, no, feeBps: 30, now: w.now() }));
    const [a, b] = await listCurves(w.em, w.scripts, { marketId });
    const trade = curveTradeParts(w.ctx, { curve: a!, market: m, yes: a!.yes - 1n, no: a!.no + 2n, now: w.now(), ttlMs: TTL });
    const second = spend.plutus({
      utxo: b!.utxo,
      script: curveOf(w.scripts).script,
      redeemer: { data: (tx) => curveRedeemerToData({ kind: "Trade", outIx: tx.output(curveNextLabel(a!.utxo)) }) },
      datum: "inline",
      label: curveLabel(b!.utxo),
    });
    const double = { ...trade, parts: [...trade.parts, second] };
    expect((await w.reject(thief(), double, "CV2: the second curve paying into the other's continuation")).map((f) => f.label)).toContain(curveLabel(b!.utxo));
    expect([a, b].map((x) => x!.utxo.input)).toContainEqual(c.utxo.input);
  });

  it("A112 (CV2, F1): a curve trade beside an order fill keeps two continuations; the curve pointed at the order's is rejected", async () => {
    const { w, m, c } = await withCurve();
    const yes = sides(w, marketId).yes;
    await w.send(thief(), placeOrderParts(w.ctx, { owner: keyCred(thief()), offer: yes, amount: 5n, ask: w.tusd, price: { num: UNIT / 2n, den: 1n }, market: m.datum, now: w.now() }));
    const [o] = await orders(w, marketId);
    const fill = fillOrderParts(w.ctx, { order: o!, take: 5n, now: w.now(), ttlMs: TTL });
    // The taker pays the curve two NO for one YES, and takes the ask whole, in one transaction.
    const trade = curveTradeParts(w.ctx, { curve: c, market: m, yes: c.yes - 1n, no: c.no + 2n, now: w.now(), ttlMs: TTL });
    const pointed = swap(trade, curveLabel(c.utxo), [
      spend.plutus({
        utxo: c.utxo,
        script: curveOf(w.scripts).script,
        redeemer: { data: (tx) => curveRedeemerToData({ kind: "Trade", outIx: tx.output(orderNextLabel(o!.utxo)) }) },
        datum: "inline",
        label: curveLabel(c.utxo),
      }),
    ]);
    expect((await w.reject(taker(), [pointed, fill], "CV2: the curve pointed at the order's continuation")).map((f) => f.label)).toContain(curveLabel(c.utxo));
    await w.send(taker(), [trade, fill]);
    expect(await fresh(w, c)).toMatchObject({ yes: c.yes - 1n, no: c.no + 2n, datum: { prevInput: c.utxo.input } });
    // The order's own continuation holds what the fill paid.
    const atOrder = await w.em.fetchAddressUTxOs(w.scripts.order.address);
    expect(atOrder.filter((u) => quantityOf(u, w.scripts.testUsd.unit) === (5n * UNIT) / 2n && quantityOf(u, yes.policy + yes.name) === 0n)).toHaveLength(1);
  });

  it("the curve keeps its lovelace and its owner's tokens apart from the taker's wallet", async () => {
    const { w, m, c } = await withCurve();
    const ada = walletUtxos(w, maker()).reduce((s, x) => s + quantityOf(x, "lovelace"), 0n);
    await w.send(taker(), await buy(w, m, "Yes", 3n));
    const after = await fresh(w, c);
    expect(after.lovelace).toBeGreaterThanOrEqual(c.lovelace);
    expect(walletUtxos(w, maker()).reduce((s, x) => s + quantityOf(x, "lovelace"), 0n)).toBe(ada);
  });

  afterAll(() => writeAttackReport("curve", "off-chain/src/verdict/curve.test.ts"));
});

