// Must-reject pairs on the TxEmulator: every case is a base
// transaction that is accepted plus a mutation of it that fails script
// evaluation (TxBuildError EVALUATION_FAILED, never a builder error such as
// DUPLICATE_PART). The base is submitted on a fork of the same ledger the
// mutation is evaluated on.

import { guard, mint, type NativeScript, output, resolveNativeScriptHash } from "@meshsdk/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { plutusAddressFromBech32, plutusAddressToBech32, poolDatumToData, tagToData } from "./codec.js";
import { writeAttackReport } from "./attacks.testkit.js";
import { setupWorld, type Key, type World } from "./emulator.testkit.js";
import {
  type Action,
  accountantParts,
  burnSetParts,
  buyParts,
  cancelOrderParts,
  fillOrderParts,
  mergePoolsParts,
  mintSetParts,
  orderLabel,
  orderNextLabel,
  placeOrderParts,
  proposeResolutionParts,
  pureBurnParts,
  redeemParts,
  sweepParts,
} from "./parts.js";
import { fillSpendTo, flat, orderNext, poolOut, positionsPart, swap } from "./mutate.testkit.js";
import { bestBidAsk, canonical, collateralUnit, listOrders, listPools, type OrderUtxo } from "./readers.js";
import { TUSD_NAME } from "./scripts.js";
import {
  createMarket,
  faucet,
  keyCred,
  market,
  mintSets,
  orders,
  pools,
  sides,
  tusdOf,
  TTL,
  UNIT,
} from "./scenario.testkit.js";

let base: World;

beforeAll(async () => {
  base = await setupWorld();
  await faucet(base, base.traders[0]!, 1_000_000_000n);
  await faucet(base, base.traders[1]!, 1_000_000_000n);
}, 60_000);

type Failure = Awaited<ReturnType<World["reject"]>>[number];

/** Submit `ok` on a fork (must be accepted) and evaluate `bad` on `w` (must fail). */
async function pair(w: World, payer: Key, ok: Action, bad: Action, note?: string): Promise<Failure[]> {
  const f = await w.fork();
  await f.send(payer, ok);
  const failures = await w.reject(payer, bad, note);
  expect(failures.length).toBeGreaterThan(0);
  return failures;
}

const accountant = (f: Failure[]) => f.some((x) => x.tag === "REWARD" && x.label === "accountant");
/** The order input's own redeemer failed (the venue's spend validator). */
const orderSpend = (f: Failure[], o: OrderUtxo) => f.some((x) => x.tag === "SPEND" && x.label === orderLabel(o.utxo));

/** Both parts lists in one action (one validity window: the earliest upper bound). */
const both = (a: Action, b: Action): Action => ({
  parts: [...a.parts, ...b.parts],
  window: { until: Math.min(a.window.until ?? Infinity, b.window.until ?? Infinity) },
});

/** A market (unit 1 tUSD) where trader 0 (mm) holds 10 sets and quotes YES asks of `qty` at 0.62. */
async function venueMarket(w: World, asks: { qty: bigint; minFill?: bigint; validUntil?: number }[]) {
  const mm = w.traders[0]!;
  const { marketId } = await createMarket(w, { unit: 1_000_000n });
  const md = (await market(w, marketId)).datum;
  await mintSets(w, mm, marketId, 10n);
  const placed = asks.map((a, i) =>
    placeOrderParts(w.ctx, {
      owner: keyCred(mm),
      offer: sides(w, marketId).yes,
      amount: a.qty,
      ask: w.tusd,
      price: { num: 620_000n, den: 1n },
      minFill: a.minFill,
      validUntil: a.validUntil,
      market: md,
      now: w.now(),
      label: `ask${i}`,
    }),
  );
  await w.send(mm, placed);
  const book = await orders(w, marketId);
  expect(book).toHaveLength(asks.length);
  return { marketId, md, mm, book };
}

describe("Must-reject pairs on the TxEmulator", () => {
  it("A9 (K2): minting 10 YES with 9 NO is rejected", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const { marketId } = await createMarket(w);
    const m = await market(w, marketId);
    const settings = await w.config();
    const ok = mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: [], k: 10n, now: w.now(), ttlMs: TTL });
    const bad = swap(ok, "positions", [positionsPart(w.ctx, marketId, 10n, 9n)]);
    expect(accountant(await pair(w, t, ok, bad))).toBe(true);
  });

  it("A3 (K11): minting one slot after the cutoff, or with no upper bound, is rejected", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const { marketId } = await createMarket(w);
    const m = await market(w, marketId);
    w.advanceTo(m.datum.cutoff - 5_000);
    const settings = await w.config();
    const ok = mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: [], k: 1n, now: w.now(), ttlMs: TTL });
    expect(ok.window.until).toBeLessThanOrEqual(m.datum.cutoff);
    const late = { ...ok, window: { until: m.datum.cutoff + 1000 } };
    expect(accountant(await pair(w, t, ok, late, "K11: a mint whose window ends one slot after the cutoff"))).toBe(true);
    // hi = +infinity: the accountant refuses an unbounded ACCOUNT run (K12 is checked before K11).
    const open = { ...ok, window: {} };
    expect(accountant(await w.reject(t, open, "K12: a mint with no upper bound"))).toBe(true);
  });

  it("A2 (K5 bound): two pool inputs may not each pay the redeem", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const { marketId } = await createMarket(w);
    let m = await market(w, marketId);
    const settings = await w.config();
    // Two pools of 3 sets each.
    for (let i = 0; i < 2; i++) {
      await w.send(t, mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: [], k: 3n, now: w.now(), ttlMs: TTL }));
    }
    w.advanceTo(m.datum.resolveAfter);
    const p = proposeResolutionParts(w.ctx, {
      market: m,
      outcome: "Yes",
      auth: { kind: "key", keyHash: w.resolver.pkh },
      now: w.now(),
      ttlMs: TTL,
    });
    await w.send(w.resolver, p);
    w.advanceTo(p.finalizeAfter + 1000);
    m = await market(w, marketId);
    const ps = await pools(w, marketId);
    const total = ps.reduce((s, x) => s + x.collateral, 0n);
    const ok = redeemParts(w.ctx, { market: m, pools: ps, yes: 4n, no: 0n, now: w.now(), ttlMs: TTL });
    expect(flat(ok).filter((x) => x.kind === "spend")).toHaveLength(2);
    // Each pool input "pays" the 4u claim: the output keeps total - 8u.
    const bad = swap(ok, "pool", [poolOut(w.ctx, m.datum, total - 8n * UNIT)]);
    expect(accountant(await pair(w, t, ok, bad))).toBe(true);
  });

  it("A11 (K10x): a no-op accountant run, or spending one pool and recreating it, is rejected", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const { marketId } = await createMarket(w);
    const m = await market(w, marketId);
    const settings = await w.config();
    for (let i = 0; i < 2; i++) {
      await w.send(t, mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: [], k: 1n, now: w.now(), ttlMs: TTL }));
    }
    const ps = await pools(w, marketId);
    const ok = mergePoolsParts(w.ctx, { market: m, pools: ps, now: w.now(), ttlMs: TTL });
    // No-op: the market reference and the withdrawal, nothing else.
    const noop: Action = {
      window: ok.window,
      parts: flat(ok).filter((x) => x.kind === "referenceInput" || x.kind === "withdrawal"),
    };
    expect(accountant(await pair(w, t, ok, noop, "K10x: an accountant run that changes nothing"))).toBe(true);
    // A39: spend one pool and recreate it unchanged.
    const touch = mergePoolsParts(w.ctx, { market: m, pools: [ps[0]!, ps[1]!], now: w.now(), ttlMs: TTL });
    const one: Action = {
      window: touch.window,
      parts: [
        ...flat(touch).filter((x) => !(x.kind === "spend" && x.utxo?.txHash === ps[1]!.utxo.input.txHash && x.utxo.outputIndex === ps[1]!.utxo.input.outputIndex) && x.label !== "pool"),
        poolOut(w.ctx, m.datum, ps[0]!.collateral),
      ],
    };
    expect(accountant(await w.reject(t, one, "K10x: one pool spent and recreated as it was"))).toBe(true);
  });

  it("A69 (AC3): merged collateral paid into a pool output with a planted pool datum is rejected; that pool sweeps to the attacker at once", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const attacker = w.traders[1]!;
    const { marketId } = await createMarket(w);
    const m = await market(w, marketId);
    const settings = await w.config();
    for (let i = 0; i < 2; i++) {
      await w.send(t, mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: [], k: 1n, now: w.now(), ttlMs: TTL }));
    }
    const ps = await pools(w, marketId);
    const total = ps.reduce((s, x) => s + x.collateral, 0n);
    const unit = collateralUnit(m.datum.collateral);
    // The market's own pool datum with claim deadline 0 and the attacker as both payees.
    const thief = plutusAddressFromBech32(attacker.address);
    const planted = { ...canonical(m.datum), claimDeadline: 0, creator: thief, feeAddress: thief };
    const plantedOut = (q: bigint, label: string) =>
      output({ label, address: w.scripts.pool.address, value: { [unit]: q }, datum: { type: "inline", data: poolDatumToData(planted) } });
    const ok = mergePoolsParts(w.ctx, { market: m, pools: ps, now: w.now(), ttlMs: TTL });
    // Every unit stays at the pool address (delta 0); only the output's datum differs.
    const bad = swap(ok, "pool", [plantedOut(total, "pool")]);
    expect(accountant(await pair(w, t, ok, bad, "AC3: the merged collateral paid into a pool output carrying a planted pool datum"))).toBe(true);
    // What the check prevents: anyone can pay a UTxO with that datum to the
    // pool address, and SWEEP pays it out by its own datum, at once.
    await w.send(attacker, [{ parts: [plantedOut(3n * UNIT, "plant")], window: {} }]);
    const own = (await listPools(w.em, w.scripts, marketId)).filter((x) => x.datum.claimDeadline === 0);
    expect(own.map((x) => x.collateral)).toEqual([3n * UNIT]);
    const before = tusdOf(w, attacker);
    await w.send(attacker, sweepParts(w.ctx, { pools: own, now: w.now() }));
    expect(tusdOf(w, attacker)).toBe(before + 3n * UNIT);
    expect((await pools(w, marketId)).reduce((s, x) => s + x.collateral, 0n)).toBe(total);
  });

  it("A12 (K9): an unpaired burn during the challenge window is rejected", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const { marketId } = await createMarket(w);
    await mintSets(w, t, marketId, 4n);
    let m = await market(w, marketId);
    w.advanceTo(m.datum.resolveAfter);
    await w.send(
      w.resolver,
      proposeResolutionParts(w.ctx, { market: m, outcome: "Yes", auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL }),
    );
    m = await market(w, marketId);
    expect(m.datum.status.kind).toBe("Proposed");
    const ps = await pools(w, marketId);
    const ok = burnSetParts(w.ctx, { market: m, pools: ps, k: 1n, now: w.now(), ttlMs: TTL });
    // Burn one YES alone and take u out of the pool while the proposal can still be vetoed.
    const total = ps.reduce((s, x) => s + x.collateral, 0n);
    const bad = swap(swap(ok, "positions", [positionsPart(w.ctx, marketId, -1n, 0n)]), "pool", [poolOut(w.ctx, m.datum, total - UNIT)]);
    expect(accountant(await pair(w, t, ok, bad))).toBe(true);
  });

  it("A14 (K12): a redeem whose window straddles the claim deadline is rejected", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const { marketId } = await createMarket(w);
    await mintSets(w, t, marketId, 2n);
    let m = await market(w, marketId);
    w.advanceTo(m.datum.resolveAfter);
    const p = proposeResolutionParts(w.ctx, { market: m, outcome: "No", auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL });
    await w.send(w.resolver, p);
    m = await market(w, marketId);
    w.advanceTo(m.datum.claimDeadline - 20_000);
    const ok = redeemParts(w.ctx, { market: m, pools: await pools(w, marketId), yes: 0n, no: 2n, now: w.now(), ttlMs: TTL });
    expect(ok.window.until).toBeLessThanOrEqual(m.datum.claimDeadline);
    const straddle = { ...ok, window: { from: ok.window.from, until: m.datum.claimDeadline + 1000 } };
    expect(accountant(await pair(w, t, ok, straddle))).toBe(true);
  });

  it("A15 (K13): sweeping before D, short, untagged or single-output sweeps are rejected", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const { marketId } = await createMarket(w);
    await mintSets(w, t, marketId, 3n);
    const m = await market(w, marketId);
    w.advanceTo(m.datum.claimDeadline + 5_000);
    const ps = await pools(w, marketId);
    const ok = sweepParts(w.ctx, { pools: ps, now: w.now() });
    expect(ok.protocol).toBeGreaterThan(0n);
    expect(ok.creator).toBeGreaterThan(0n);
    const unit = collateralUnit(m.datum.collateral);
    const feeAddr = plutusAddressToBech32(m.datum.feeAddress, 0);
    const tag = (role: "Protocol" | "Creator") => ({
      type: "inline" as const,
      data: tagToData({ kind: "SweepTag", marketId, role }),
    });

    // Before D: a lower bound at D runs the ACCOUNT branch, which needs the beacon reference.
    expect(accountant(await pair(w, t, ok, { ...ok, window: { from: m.datum.claimDeadline } }, "K13: a sweep before the claim deadline has passed"))).toBe(true);
    // Short protocol share.
    const short = swap(ok, "sweepProtocol", [output({ label: "sweepProtocol", address: feeAddr, value: { [unit]: ok.protocol - 1n }, datum: tag("Protocol") })]);
    expect(accountant(await w.reject(t, short, "K13: the protocol's share paid one base unit short"))).toBe(true);
    // Untagged protocol share.
    const untagged = swap(ok, "sweepProtocol", [output({ label: "sweepProtocol", address: feeAddr, value: { [unit]: ok.protocol } })]);
    expect(accountant(await w.reject(t, untagged, "K13: the protocol's share paid without its (market, role) tag"))).toBe(true);
    // Both shares in one Protocol-tagged output: the creator's share is missing.
    const merged = swap(swap(ok, "sweepCreator", []), "sweepProtocol", [
      output({ label: "sweepProtocol", address: feeAddr, value: { [unit]: ok.protocol + ok.creator }, datum: tag("Protocol") }),
    ]);
    expect(accountant(await w.reject(t, merged, "K13: both shares in one protocol-tagged output, leaving out the creator's"))).toBe(true);
  });

  it("A33 (K16): minting on a market whose resolver is Script(pool) is rejected; the threat it blocks is real", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const attacker = w.traders[1]!;
    const honest = await createMarket(w);
    const poisoned = await createMarket(w, {
      resolver: { kind: "single", credential: { kind: "script", hash: w.scripts.pool.hash } },
      allowUnverifiedResolver: true,
    });
    const settings = await w.config();
    const hm = await market(w, honest.marketId);
    const pm = await market(w, poisoned.marketId);
    const ok = mintSetParts(w.ctx, { market: hm, settings: settings.utxo, pools: [], k: 2n, now: w.now(), ttlMs: TTL });
    const bad = mintSetParts(w.ctx, { market: pm, settings: settings.utxo, pools: [], k: 2n, now: w.now(), ttlMs: TTL });
    expect(accountant(await pair(w, t, ok, bad))).toBe(true);

    // Control: anyone holding a position of ANY market can satisfy Script(pool)
    // with a pure burn, and so propose on the poisoned market. K16 is what
    // keeps such a market from ever holding collateral.
    await mintSets(w, attacker, honest.marketId, 1n);
    w.advanceTo(pm.datum.resolveAfter);
    const burn = pureBurnParts(w.ctx, { marketId: honest.marketId, yes: 1n, no: 0n });
    const propose = proposeResolutionParts(w.ctx, {
      market: pm,
      outcome: "Yes",
      auth: { kind: "parts", parts: burn.parts },
      now: w.now(),
      ttlMs: TTL,
    });
    await w.send(attacker, propose);
    expect((await market(w, poisoned.marketId)).datum.status.kind).toBe("Proposed");
  });

  it("A23 (K15): a pool spend without the accountant withdrawal is rejected", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const { marketId } = await createMarket(w);
    await mintSets(w, t, marketId, 2n);
    const m = await market(w, marketId);
    const ok = burnSetParts(w.ctx, { market: m, pools: await pools(w, marketId), k: 1n, now: w.now(), ttlMs: TTL });
    const bad = swap(ok, "accountant", []);
    const f = await pair(w, t, ok, bad);
    expect(f.some((x) => x.tag === "SPEND" || x.tag === "MINT")).toBe(true);
    void accountantParts;
  });
  it("A31 (F1): two order inputs paying into one continuation are rejected; each with its own lands", async () => {
    const w = await base.fork();
    const taker = w.traders[1]!;
    // Two asks with the same terms: 5 YES at 0.62, all or nothing.
    const { book } = await venueMarket(w, [{ qty: 5n, minFill: 5n }, { qty: 5n, minFill: 5n }]);
    const [o1, o2] = book as [OrderUtxo, OrderUtxo];
    const ok = both(
      fillOrderParts(w.ctx, { order: o1, take: 5n, now: w.now(), ttlMs: TTL }),
      fillOrderParts(w.ctx, { order: o2, take: 5n, now: w.now(), ttlMs: TTL }),
    );
    // Order 2 names order 1's continuation (chained to order 1, paid once) and
    // has none of its own: its 5 YES would go to the taker for nothing.
    const bad = swap(swap(ok, orderNextLabel(o2.utxo), []), orderLabel(o2.utxo), [fillSpendTo(w.ctx, o2, orderNextLabel(o1.utxo))]);
    const f = await pair(w, taker, ok, bad);
    expect(orderSpend(f, o2)).toBe(true);
    expect(orderSpend(f, o1)).toBe(false);
  });

  it("A31 (F3): a fill paying one base unit below the price is rejected", async () => {
    const w = await base.fork();
    const taker = w.traders[1]!;
    const { book } = await venueMarket(w, [{ qty: 10n, minFill: 2n }]);
    const [o] = book as [OrderUtxo];
    const ok = fillOrderParts(w.ctx, { order: o, take: 3n, now: w.now(), ttlMs: TTL });
    expect(ok.give).toBe(1_860_000n);
    const bad = swap(ok, orderNextLabel(o.utxo), [orderNext(o, 3n, ok.give - 1n)]);
    expect(orderSpend(await pair(w, taker, ok, bad), o)).toBe(true);
    // The SDK refuses to build it at all.
    expect(() => fillOrderParts(w.ctx, { order: o, take: 3n, give: ok.give - 1n, now: w.now() })).toThrow(/below the order's price/);
  });

  it("A31b: a counterfeit-policy order is not in the book and buyParts refuses it; the venue alone would fill it", async () => {
    const w = await base.fork();
    const [mm, alice, attacker] = w.traders as [Key, Key, Key];
    const { marketId, md } = await venueMarket(w, [{ qty: 10n }]);
    const { yes, no } = sides(w, marketId);
    // The attacker's own policy mints tokens named like this market's YES and like tUSD.
    const policy: NativeScript = { type: "sig", keyHash: attacker.pkh };
    const fake = resolveNativeScriptHash(policy);
    await w.send(attacker, {
      window: {},
      parts: [
        mint.native({ script: policy, assets: { [yes.name]: 10n, [TUSD_NAME]: 10_000_000n } }),
        guard.pubKey({ keyHash: attacker.pkh }),
      ],
    });
    // A cheap "YES" ask, and a rich bid for real NO paid in "tUSD".
    await w.send(attacker, [
      placeOrderParts(w.ctx, { owner: keyCred(attacker), offer: { policy: fake, name: yes.name }, amount: 10n, ask: w.tusd, price: { num: 100_000n, den: 1n }, now: w.now(), label: "fakeYes" }),
      placeOrderParts(w.ctx, { owner: keyCred(attacker), offer: { policy: fake, name: TUSD_NAME }, amount: 9_000_000n, ask: no, price: { num: 1n, den: 900_000n }, market: md, now: w.now(), label: "fakeTusd" }),
    ]);
    const all = await listOrders(w.em, w.scripts);
    expect(all).toHaveLength(3);
    const counterfeit = all.filter((o) => o.book === null);
    expect(counterfeit.map((o) => o.datum.offer.policy)).toEqual([fake, fake]);

    // Out of the book: the market filter, and bestBidAsk even over every order.
    const book = await orders(w, marketId);
    expect(book.map((o) => o.datum.owner)).toEqual([keyCred(mm)]);
    const top = bestBidAsk(all, marketId);
    expect(top.yes.ask?.price).toEqual({ num: 620_000n, den: 1n });
    expect(top.no.bid).toBeNull();

    // buyParts refuses either counterfeit outright, whichever route it would take.
    const m = await market(w, marketId);
    const settings = (await w.config()).utxo;
    const ps = await pools(w, marketId);
    for (const o of counterfeit) {
      expect(() =>
        buyParts(w.ctx, { market: m, side: "Yes", qty: 2n, orders: [...book, o], settings, pools: ps, now: w.now(), ttlMs: TTL }),
      ).toThrow(/Refusing .*look-alike/);
    }
    const honest = buyParts(w.ctx, { market: m, side: "Yes", qty: 2n, orders: book, now: w.now(), ttlMs: TTL });
    expect(honest).toMatchObject({ route: "book", collateral: 1_240_000n });

    // Control: the venue checks only the order's own terms, so a raw fill of
    // the counterfeit lands, and the buyer is left with worthless tokens.
    const raw = fillOrderParts(w.ctx, { order: counterfeit.find((o) => o.datum.ask.policy === w.tusd.policy)!, take: 2n, now: w.now(), ttlMs: TTL });
    const f = await w.fork();
    await f.send(alice, raw);
    expect(f.em.utxos({ address: alice.address }).some((u) => u.output.amount.some((a) => a.unit === fake + yes.name))).toBe(true);
  });

  it("A31c (F5): a fill whose window ends after valid_until, or has no end, is rejected; one ending by it lands", async () => {
    const w = await base.fork();
    const taker = w.traders[1]!;
    const validUntil = w.now() + 30_000;
    const { book, marketId } = await venueMarket(w, [{ qty: 10n, validUntil }]);
    const [o] = book as [OrderUtxo];
    expect(o.datum.validUntil).toBe(validUntil);
    const ok = fillOrderParts(w.ctx, { order: o, take: 2n, now: w.now(), ttlMs: TTL });
    expect(ok.window.until).toBeLessThanOrEqual(validUntil);
    const late = { ...ok, window: { until: ok.window.until! + 1000 } };
    expect(late.window.until).toBeGreaterThan(validUntil);
    expect(orderSpend(await pair(w, taker, ok, late, "F5: a fill whose window ends after the order's valid_until"), o)).toBe(true);
    expect(orderSpend(await w.reject(taker, { ...ok, window: {} }, "F5: a fill with no upper bound"), o)).toBe(true);
    // Past valid_until the SDK builds no fill, and the book routes skip the order.
    w.advanceTo(validUntil + 1000);
    expect(() => fillOrderParts(w.ctx, { order: o, take: 2n, now: w.now() })).toThrow(/Window closed/);
    const m = await market(w, marketId);
    expect(() => buyParts(w.ctx, { market: m, side: "Yes", qty: 2n, orders: book, now: w.now(), route: "book" })).toThrow(
      /the Yes asks sell 0 of 2/,
    );
  });

  it("A31 (F6): only the owner cancels", async () => {
    const w = await base.fork();
    const taker = w.traders[1]!;
    const { book, mm, marketId } = await venueMarket(w, [{ qty: 10n }]);
    const [o] = book as [OrderUtxo];
    const f = await w.fork();
    await f.send(mm, cancelOrderParts(f.ctx, { orders: o }));
    expect(await orders(f, marketId)).toHaveLength(0);
    const bad = cancelOrderParts(w.ctx, { orders: o, auth: { kind: "key", keyHash: taker.pkh } });
    expect(orderSpend(await w.reject(taker, bad), o)).toBe(true);
  });
});

afterAll(() => writeAttackReport("must-reject", "off-chain/src/verdict/must-reject.test.ts"));
