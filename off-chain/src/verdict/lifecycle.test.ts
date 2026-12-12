// Lifecycle cases E1-E10 on the Mesh TxEmulator, against the
// real validators from the bundled blueprint, deployed by `runDeploy`.
// Every case forks one deployed ledger and moves its clock with `advanceTo`.

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { minCoin, output } from "@meshsdk/core";

import { decodeTag, marketDatumToData, plutusAddressToBech32, poolDatumToData } from "./codec.js";
import { writeAttackReport } from "./attacks.testkit.js";
import { type Key, setupWorld, type World } from "./emulator.testkit.js";
import {
  applyConfigParts,
  arbitrateParts,
  authParts,
  burnSetParts,
  buyParts,
  cancelOrderParts,
  createMarketParts,
  creatorAuth,
  fillOrderParts,
  marketTimeline,
  mergePoolsParts,
  mintSetParts,
  orderNextLabel,
  placeOrderParts,
  proposeConfigParts,
  proposeResolutionParts,
  pureBurnParts,
  redeemParts,
  retireParts,
  sellParts,
  sweepParts,
  vetoParts,
} from "./parts.js";
import { assetClassOf, assetLabel, assetUnit, bestBidAsk, canonical, fee, listMarkets, listOrders, listPools, phaseOf, quantityOf, readConfig, readOrder, sweepSplit, USDCX } from "./readers.js";
import {
  createMarket,
  faucet,
  guardians,
  keyCred,
  market,
  mintSets,
  orders,
  poolTotal,
  pools,
  positions,
  questionHash,
  sides,
  TTL,
  tusdOf,
  UNIT,
  walletUtxos,
} from "./scenario.testkit.js";

let base: World;

beforeAll(async () => {
  base = await setupWorld();
}, 60_000);

const resolverKey = (w: World) => ({ kind: "key" as const, keyHash: w.resolver.pkh });

/** A market with `k` sets minted by trader 0, who was funded with 1000 tUSD. */
async function tradingMarket(w: World, k = 5n) {
  const [t] = w.traders;
  await faucet(w, t!, 1_000_000_000n);
  const { marketId, terms } = await createMarket(w);
  await mintSets(w, t!, marketId, k);
  return { marketId, terms, trader: t! };
}

async function propose(w: World, marketId: string, outcome: "Yes" | "No" | "Void") {
  const m = await market(w, marketId);
  w.advanceTo(m.datum.resolveAfter);
  const a = proposeResolutionParts(w.ctx, { market: m, outcome, auth: resolverKey(w), now: w.now(), ttlMs: TTL });
  await w.send(w.resolver, a);
  return a.finalizeAfter;
}

describe("Verdict lifecycle on the TxEmulator", () => {
  it("E1: creates a market with resolver consent and mints tUSD from the faucet", async () => {
    const w = await base.fork();
    const [t] = w.traders;
    await faucet(w, t!, 100_000_000n);
    expect(tusdOf(w, t!)).toBe(100_000_000n);

    const { marketId } = await createMarket(w);
    const m = await market(w, marketId);
    expect(m.datum.status).toEqual({ kind: "Open" });
    expect(m.datum.guardian).toEqual({ kind: "script", hash: w.scripts.gNs.hash });
    expect(phaseOf(m.datum, w.now())).toBe("Trading");
    expect((await listMarkets(w.em, w.scripts)).map((x) => x.datum.marketId)).toContain(marketId);

    // The tagged creation fee reached the fee address.
    const feeOut = w.em
      .utxos({ address: w.feeKey.address })
      .find((u) => u.output.plutusData && decodeTag(u.output.plutusData).kind === "CreationFee");
    expect(feeOut?.output.amount.find((a) => a.unit === "lovelace")?.quantity).toBe("2000000");
    expect(decodeTag(feeOut!.output.plutusData!)).toEqual({ kind: "CreationFee", marketId });
  });

  it("E1: refuses a create the resolver key does not sign (C11)", async () => {
    const w = await base.fork();
    const settings = await w.config();
    const now = w.now();
    const action = createMarketParts(w.ctx, {
      seed: walletUtxos(w, w.creator)[0]!,
      settings,
      terms: {
        questionHash: questionHash("consent"),
        collateral: w.tusd,
        unit: UNIT,
        ...marketTimeline(settings.datum.current, now, { ttlMs: TTL }),
        resolver: { kind: "single", credential: { kind: "key", hash: w.resolver.pkh } },
        creator: w.creator.address,
      },
      now,
      ttlMs: TTL,
    });
    // Drop the consent guard: the beacon policy must reject.
    const parts = action.parts.flat(3).filter((p) => !(p && typeof p === "object" && "label" in p && p.label === "resolverConsent"));
    const failures = await w.reject(w.creator, { ...action, parts }, "C11: a market created without its resolver key's consent");
    expect(failures[0]?.tag).toBe("MINT");
  });

  it("E2: mints into a fresh pool, then tops it up", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 5n);
    let ps = await pools(w, marketId);
    expect(ps).toHaveLength(1);
    expect(ps[0]!.collateral).toBe(5n * UNIT + fee(5n, UNIT, 50));

    await mintSets(w, trader, marketId, 3n);
    ps = await pools(w, marketId);
    expect(ps).toHaveLength(1);
    expect(ps[0]!.collateral).toBe(5n * UNIT + fee(5n, UNIT, 50) + 3n * UNIT + fee(3n, UNIT, 50));
    expect(positions(w, trader, marketId)).toEqual({ yes: 8n, no: 8n });
  });

  it("E3: burns complete sets for collateral and pure-burns a single side", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 5n);
    const before = tusdOf(w, trader);
    const poolBefore = await poolTotal(w, marketId);
    const m = await market(w, marketId);
    await w.send(trader, burnSetParts(w.ctx, { market: m, pools: await pools(w, marketId), k: 2n, now: w.now(), ttlMs: TTL }));
    expect(tusdOf(w, trader) - before).toBe(2n * UNIT);
    expect(await poolTotal(w, marketId)).toBe(poolBefore - 2n * UNIT);
    expect(positions(w, trader, marketId)).toEqual({ yes: 3n, no: 3n });

    await w.send(trader, pureBurnParts(w.ctx, { marketId, yes: 1n, no: 0n }));
    expect(positions(w, trader, marketId)).toEqual({ yes: 2n, no: 3n });
    expect(await poolTotal(w, marketId)).toBe(poolBefore - 2n * UNIT);
  });

  it("E4: propose Yes, final by time, the winner redeems u per token", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 5n);
    const f = await propose(w, marketId, "Yes");
    let m = await market(w, marketId);
    expect(m.datum.status).toEqual({ kind: "Proposed", outcome: "Yes", finalizeAfter: f });
    expect(phaseOf(m.datum, w.now())).toBe("Challenge");

    // Still pending: an unpaired redeem is refused off-chain.
    expect(() => redeemParts(w.ctx, { market: m, pools: [], yes: 5n, no: 0n, now: w.now() })).toThrow(/not valid yet|not final/i);

    w.advanceTo(f + 1000);
    m = await market(w, marketId);
    expect(phaseOf(m.datum, w.now())).toBe("Final");
    const before = tusdOf(w, trader);
    const r = redeemParts(w.ctx, { market: m, pools: await pools(w, marketId), yes: 5n, no: 0n, now: w.now(), ttlMs: TTL });
    expect(r.payout).toBe(5n * UNIT);
    await w.send(trader, r);
    expect(tusdOf(w, trader) - before).toBe(5n * UNIT);
    // Only the fee is left in the pool; the losing side is worth nothing.
    expect(await poolTotal(w, marketId)).toBe(fee(5n, UNIT, 50));
    const lose = redeemParts(w.ctx, { market: m, pools: await pools(w, marketId), yes: 0n, no: 5n, now: w.now(), ttlMs: TTL });
    expect(lose.payout).toBe(0n);
    await w.send(trader, lose);
    expect(positions(w, trader, marketId)).toEqual({ yes: 0n, no: 0n });
  });

  it("E5: veto, the dispute lapses, Void pays u/2 per token", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 4n);
    await propose(w, marketId, "Yes");
    let m = await market(w, marketId);
    const v = vetoParts(w.ctx, { market: m, auth: guardians(w), now: w.now(), ttlMs: TTL });
    await w.send(w.guardians[0]!, v);
    m = await market(w, marketId);
    expect(m.datum.status).toEqual({ kind: "Disputed", proposed: "Yes", decideBy: v.decideBy });
    expect(phaseOf(m.datum, w.now())).toBe("Dispute");

    w.advanceTo(v.decideBy + 1000);
    const before = tusdOf(w, trader);
    const r = redeemParts(w.ctx, { market: m, pools: await pools(w, marketId), yes: 3n, no: 0n, now: w.now(), ttlMs: TTL });
    expect(r.payout).toBe((3n * UNIT) / 2n);
    await w.send(trader, r);
    expect(tusdOf(w, trader) - before).toBe((3n * UNIT) / 2n);
  });

  it("E6: veto, arbitrate No, the No holder redeems u per token", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 4n);
    await propose(w, marketId, "Yes");
    let m = await market(w, marketId);
    await w.send(w.guardians[0]!, vetoParts(w.ctx, { market: m, auth: guardians(w), now: w.now(), ttlMs: TTL }));
    m = await market(w, marketId);
    await w.send(
      w.guardians[0]!,
      arbitrateParts(w.ctx, { market: m, outcome: "No", auth: guardians(w), now: w.now(), ttlMs: TTL }),
    );
    m = await market(w, marketId);
    expect(m.datum.status).toEqual({ kind: "Decided", outcome: "No" });

    const before = tusdOf(w, trader);
    const r = redeemParts(w.ctx, { market: m, pools: await pools(w, marketId), yes: 0n, no: 4n, now: w.now(), ttlMs: TTL });
    expect(r.payout).toBe(4n * UNIT);
    await w.send(trader, r);
    expect(tusdOf(w, trader) - before).toBe(4n * UNIT);
  });

  it("E7: no proposal before the timeout, singles pay u/2", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 4n);
    const m = await market(w, marketId);
    w.advanceTo(m.datum.resolutionTimeout + 2000);
    expect(phaseOf(m.datum, w.now())).toBe("TimedOut");
    const before = tusdOf(w, trader);
    const r = redeemParts(w.ctx, { market: m, pools: await pools(w, marketId), yes: 2n, no: 1n, now: w.now(), ttlMs: TTL });
    expect(r.payout).toBe((3n * UNIT) / 2n);
    await w.send(trader, r);
    expect(tusdOf(w, trader) - before).toBe((3n * UNIT) / 2n);
  });

  it("E8: merges two pools into one", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 2n);
    // A second, fresh pool (no top-up).
    const m = await market(w, marketId);
    const settings = await w.config();
    await w.send(trader, mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: [], k: 1n, now: w.now(), ttlMs: TTL }));
    const ps = await pools(w, marketId);
    expect(ps).toHaveLength(2);
    const total = await poolTotal(w, marketId);
    await w.send(trader, mergePoolsParts(w.ctx, { market: m, pools: ps, now: w.now(), ttlMs: TTL }));
    const after = await pools(w, marketId);
    expect(after).toHaveLength(1);
    expect(after[0]!.collateral).toBe(total);
  });

  it("E9: after the claim deadline, sweep splits by role and the creator retires the market", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 4n);
    await propose(w, marketId, "Yes");
    const m = await market(w, marketId);
    w.advanceTo(m.datum.claimDeadline + 2000);
    expect(phaseOf(m.datum, w.now())).toBe("Expired");

    // Redeeming is closed after D (K12); A14 shows the on-chain rejection.
    expect(() => redeemParts(w.ctx, { market: m, pools: [], yes: 1n, no: 0n, now: w.now() })).toThrow(/Window closed/);

    const residual = await poolTotal(w, marketId);
    const split = sweepSplit(residual, m.datum.creatorShareBps);
    const sw = sweepParts(w.ctx, { pools: await pools(w, marketId), now: w.now() });
    expect({ protocol: sw.protocol, creator: sw.creator }).toEqual(split);
    await w.send(trader, sw);
    expect(await pools(w, marketId)).toHaveLength(0);
    const tagged = (addr: string, role: string) =>
      w.em
        .utxos({ address: addr })
        .filter((u) => {
          if (!u.output.plutusData) return false;
          const t = decodeTag(u.output.plutusData);
          return t.kind === "SweepTag" && t.marketId === marketId && t.role === role;
        })
        .reduce((s, u) => s + BigInt(u.output.amount.find((a) => a.unit === w.scripts.testUsd.unit)?.quantity ?? "0"), 0n);
    expect(tagged(plutusAddressToBech32(m.datum.feeAddress, 0), "Protocol")).toBe(split.protocol);
    expect(tagged(w.creator.address, "Creator")).toBe(split.creator);

    await w.send(w.creator, retireParts(w.ctx, { market: m, auth: creatorAuth(m.datum), now: w.now() }));
    expect(await listMarkets(w.em, w.scripts)).toHaveLength(0);
    // Positions can still be destroyed after Retire (A45).
    await w.send(trader, pureBurnParts(w.ctx, { marketId, yes: 4n, no: 4n }));
    expect(positions(w, trader, marketId)).toEqual({ yes: 0n, no: 0n });
  });

  it("E10: pause through S_M propose/apply; entries stop, exits still work", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 4n);
    const signers = w.committee.slice(0, 2).map((k) => k.pkh);
    let settings = await w.config();
    const p = proposeConfigParts(w.ctx, {
      settings,
      next: { ...settings.datum.current, paused: true },
      scUtxo: await w.sc(),
      signers,
      now: w.now(),
    });
    await w.send(w.deployer, p);
    settings = await w.config();
    expect(settings.datum.next?.paused).toBe(true);
    expect(() => applyConfigParts(w.ctx, { settings, scUtxo: {} as never, signers, now: w.now() })).toThrow(/not valid yet/i);
    w.advanceTo(settings.datum.nextApply! + 1000);
    await w.send(w.deployer, applyConfigParts(w.ctx, { settings, scUtxo: await w.sc(), signers, now: w.now() }));
    settings = (await readConfig(w.em, w.scripts))!;
    expect(settings.datum.current.paused).toBe(true);

    // Entries: minting and creating are rejected on chain (C5, K1).
    const m = await market(w, marketId);
    await expect(
      w.reject(trader, mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: await pools(w, marketId), k: 1n, now: w.now(), ttlMs: TTL }), "K1: minting while the protocol is paused"),
    ).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ tag: "REWARD" })]));
    const unpausedView = { ...settings, datum: { ...settings.datum, current: { ...settings.datum.current, paused: false } } };
    const now = w.now();
    const create = createMarketParts(w.ctx, {
      seed: walletUtxos(w, w.creator)[0]!,
      settings: unpausedView,
      terms: {
        questionHash: questionHash("paused"),
        collateral: w.tusd,
        unit: UNIT,
        ...marketTimeline(settings.datum.current, now, { ttlMs: TTL }),
        resolver: { kind: "single", credential: { kind: "key", hash: w.resolver.pkh } },
        creator: w.creator.address,
      },
      now,
      ttlMs: TTL,
    });
    await expect(w.reject(w.creator, create, "C5: creating a market while the protocol is paused")).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ tag: "MINT" })]),
    );

    // Exits: burn sets now, redeem after a timeout.
    const before = tusdOf(w, trader);
    await w.send(trader, burnSetParts(w.ctx, { market: m, pools: await pools(w, marketId), k: 1n, now: w.now(), ttlMs: TTL }));
    expect(tusdOf(w, trader) - before).toBe(UNIT);
    w.advanceTo(m.datum.resolutionTimeout + 2000);
    await w.send(trader, redeemParts(w.ctx, { market: m, pools: await pools(w, marketId), yes: 3n, no: 0n, now: w.now(), ttlMs: TTL }));
    expect(tusdOf(w, trader) - before).toBe(UNIT + (3n * UNIT) / 2n);
  });
  it("E11 (venue): mm quotes a YES ask and a NO bid; alice buys YES in one transaction by minting and filling the NO bid; bob partly fills the ask; mm cancels for the proceeds", async () => {
    const w = await base.fork();
    const [mm, alice, bob] = w.traders as [typeof w.traders[0], typeof w.traders[0], typeof w.traders[0]];
    for (const k of [mm, alice, bob]) await faucet(w, k, 100_000_000n);
    // unit 1 tUSD, as the demo markets: a price in tUSD is the probability.
    const { marketId } = await createMarket(w, { unit: 1_000_000n });
    const md = (await market(w, marketId)).datum;
    const { yes, no } = sides(w, marketId);
    await mintSets(w, mm, marketId, 10n);
    const mmStart = { tusd: tusdOf(w, mm), ...positions(w, mm, marketId) };

    // An ask of 10 YES at 0.62 (fills of 2 or more) and a bid for 4 NO at 0.40.
    const ask = placeOrderParts(w.ctx, {
      owner: keyCred(mm),
      offer: yes,
      amount: 10n,
      ask: w.tusd,
      price: { num: 620_000n, den: 1n },
      minFill: 2n,
      market: md,
      now: w.now(),
      label: "yesAsk",
    });
    const bid = placeOrderParts(w.ctx, {
      owner: keyCred(mm),
      offer: w.tusd,
      amount: 4n * 400_000n,
      ask: no,
      price: { num: 1n, den: 400_000n },
      minFill: 400_000n,
      market: md,
      now: w.now(),
      label: "noBid",
    });
    expect(ask.datum.validUntil).toBe(md.cutoff);
    await w.send(mm, [ask, bid]);
    let book = await orders(w, marketId);
    expect(book).toHaveLength(2);
    const top = bestBidAsk(book, marketId);
    expect(top.yes.ask).toMatchObject({ price: { num: 620_000n, den: 1n }, size: 10n });
    expect(top.no.bid).toMatchObject({ price: { num: 400_000n, den: 1n }, size: 4n });
    expect(top.yes.bid).toBeNull();
    expect(top.no.ask).toBeNull();
    const bidUtxo = top.no.bid!.order.utxo;

    // alice buys 4 YES. Minting 4 sets (4.02 tUSD with the fee) and selling the
    // 4 NO into the bid (1.60) costs 2.42; the ask would cost 2.48.
    const settings = await w.config();
    const aliceStart = tusdOf(w, alice);
    const buy = buyParts(w.ctx, {
      market: await market(w, marketId),
      side: "Yes",
      qty: 4n,
      orders: book,
      settings: settings.utxo,
      pools: await pools(w, marketId),
      now: w.now(),
      ttlMs: TTL,
    });
    expect(buy.route).toBe("mint");
    expect(buy.collateral).toBe(4n * 1_000_000n + fee(4n, 1_000_000n, md.mintFeeBps) - 1_600_000n);
    expect(buy.options.find((o) => o.route === "book")).toMatchObject({ collateral: 2_480_000n });
    const poolBefore = await poolTotal(w, marketId);
    const built = await w.send(alice, buy); // one transaction, signed by alice alone
    expect(positions(w, alice, marketId)).toEqual({ yes: 4n, no: 0n });
    expect(aliceStart - tusdOf(w, alice)).toBe(2_420_000n);
    expect((await poolTotal(w, marketId)) - poolBefore).toBe(4_020_000n);
    // The bid is filled out: it holds mm's 4 NO and has left the book.
    const bidRef = { txHash: built.txHash, outputIndex: built.outputs.findIndex((o) => o.label === orderNextLabel(bidUtxo)) };
    const filledBid = (await readOrder(w.em, w.scripts, bidRef))!;
    expect(filledBid).toMatchObject({ offered: 0n, proceeds: 4n });
    expect(filledBid.datum.prevInput).toEqual(bidUtxo.input);
    book = await orders(w, marketId);
    expect(book.map((o) => o.book?.kind)).toEqual(["ask"]);

    // bob buys 3 YES: no NO bid is left, so he fills part of the ask (min_fill 2 < 10).
    const bobStart = tusdOf(w, bob);
    const buy2 = buyParts(w.ctx, {
      market: await market(w, marketId),
      side: "Yes",
      qty: 3n,
      orders: book,
      settings: settings.utxo,
      pools: await pools(w, marketId),
      now: w.now(),
      ttlMs: TTL,
    });
    expect(buy2.route).toBe("book");
    expect(buy2.options.find((o) => o.route === "mint")).toMatchObject({ error: expect.stringMatching(/No bids buy 0 of 3/) });
    expect(buy2.fills.map((f) => [f.take, f.give])).toEqual([[3n, 1_860_000n]]);
    await w.send(bob, buy2);
    expect(positions(w, bob, marketId)).toEqual({ yes: 3n, no: 0n });
    expect(bobStart - tusdOf(w, bob)).toBe(1_860_000n);
    const [rest] = await orders(w, marketId);
    expect(rest).toMatchObject({ offered: 7n, proceeds: 1_860_000n });
    expect(rest!.datum.prevInput).toEqual(top.yes.ask!.order.utxo.input);
    // A fill below min_fill that leaves some behind is refused (F4); a whole fill is not.
    expect(() => fillOrderParts(w.ctx, { order: rest!, take: 1n, now: w.now() })).toThrow(/min_fill/);
    expect(fillOrderParts(w.ctx, { order: rest!, take: 7n, now: w.now() }).give).toBe(7n * 620_000n);
    // Selling YES back: no YES bid and no NO ask, so neither route exists.
    const [m, ps] = [await market(w, marketId), await pools(w, marketId)];
    expect(() => sellParts(w.ctx, { market: m, side: "Yes", qty: 1n, orders: book, pools: ps, now: w.now() })).toThrow(/No route sells/);

    // mm cancels both: back come the ask's 7 YES and 1.86 tUSD, and the bid's 4 NO.
    const mine = await listOrders(w.em, w.scripts, { owner: keyCred(mm) });
    expect(mine).toHaveLength(1);
    await w.send(mm, cancelOrderParts(w.ctx, { orders: [rest!, filledBid] }));
    expect(await orders(w, marketId)).toHaveLength(0);
    expect(await readOrder(w.em, w.scripts, bidRef)).toBeNull();
    // mm sold 3 YES at 0.62 and bought 4 NO at 0.40, and holds the rest again.
    expect(tusdOf(w, mm) - mmStart.tusd).toBe(1_860_000n - 1_600_000n);
    expect(positions(w, mm, marketId)).toEqual({ yes: mmStart.yes - 3n, no: mmStart.no + 4n });
  });
  it("E12 (venue): selling YES takes the better of the YES bid and buying NO to burn sets", async () => {
    const w = await base.fork();
    const [mm, alice] = w.traders as [typeof w.traders[0], typeof w.traders[0]];
    for (const k of [mm, alice]) await faucet(w, k, 100_000_000n);
    const { marketId } = await createMarket(w, { unit: 1_000_000n });
    const md = (await market(w, marketId)).datum;
    const { yes, no } = sides(w, marketId);
    await mintSets(w, mm, marketId, 10n);
    await mintSets(w, alice, marketId, 5n);
    // A bid for 5 YES at 0.55 and an ask of 5 NO at 0.40.
    await w.send(mm, [
      placeOrderParts(w.ctx, { owner: keyCred(mm), offer: w.tusd, amount: 5n * 550_000n, ask: yes, price: { num: 1n, den: 550_000n }, market: md, now: w.now(), label: "yesBid" }),
      placeOrderParts(w.ctx, { owner: keyCred(mm), offer: no, amount: 5n, ask: w.tusd, price: { num: 400_000n, den: 1n }, market: md, now: w.now(), label: "noAsk" }),
    ]);
    const sell = async (qty: bigint, extra: Partial<Parameters<typeof sellParts>[1]> = {}) =>
      sellParts(w.ctx, {
        market: await market(w, marketId),
        side: "Yes",
        qty,
        orders: await orders(w, marketId),
        pools: await pools(w, marketId),
        now: w.now(),
        ttlMs: TTL,
        ...extra,
      });

    // 2 YES: the bid pays 1.10; buying 2 NO (0.80) and burning 2 sets (2.00) nets 1.20.
    const s1 = await sell(2n);
    expect(s1.route).toBe("burn");
    expect(s1.collateral).toBe(1_200_000n);
    expect(s1.options.find((o) => o.route === "book")).toMatchObject({ collateral: 1_100_000n });
    await expect(sell(2n, { minPrice: { num: 610_000n, den: 1n } })).rejects.toThrow(/No route sells 2 Yes/);
    const start = { tusd: tusdOf(w, alice), ...positions(w, alice, marketId) };
    await w.send(alice, s1);
    expect(tusdOf(w, alice) - start.tusd).toBe(1_200_000n);
    expect(positions(w, alice, marketId)).toEqual({ yes: start.yes - 2n, no: start.no });

    // 3 YES into the bid alone.
    const s2 = await sell(3n, { route: "book" });
    expect(s2.fills.map((f) => [f.take, f.give])).toEqual([[1_650_000n, 3n]]);
    await w.send(alice, s2);
    expect(tusdOf(w, alice) - start.tusd).toBe(1_200_000n + 1_650_000n);
    expect(positions(w, alice, marketId)).toEqual({ yes: 0n, no: start.no });
  });

  it("E13: the committee allows a second stablecoin; a market in it settles in it, and its orders stay out of a tUSD market's book", async () => {
    const w = await base.fork();
    const [alice, mm] = w.traders as [Key, Key];
    const usdcx = assetClassOf(USDCX.preprod!);
    const unit = assetUnit(usdcx);
    expect(assetLabel(usdcx)).toBe("USDCx");
    for (const k of [alice, mm]) w.em.fund(k.address, { lovelace: 10_000_000n, [unit]: 100_000_000n });
    const usdcxOf = (k: Key) => walletUtxos(w, k).reduce((s, u) => s + quantityOf(u, unit), 0n);

    // Before: refused by the SDK, and on chain when the SDK is told otherwise (C6).
    await expect(createMarket(w, { terms: { collateral: usdcx } })).rejects.toThrow(/not in the allowed list/);
    let settings = await w.config();
    const widened = { ...settings.datum.current, allowedCollateral: [...settings.datum.current.allowedCollateral, usdcx] };
    const early = createMarketParts(w.ctx, {
      seed: walletUtxos(w, w.creator).find((u) => u.output.amount.length === 1)!,
      settings: { ...settings, datum: { ...settings.datum, current: widened } },
      terms: {
        questionHash: questionHash("not allowed yet"),
        collateral: usdcx,
        unit: UNIT,
        ...marketTimeline(settings.datum.current, w.now(), { ttlMs: TTL }),
        resolver: { kind: "single", credential: keyCred(w.resolver) },
        creator: w.creator.address,
      },
      now: w.now(),
      ttlMs: TTL,
    });
    expect((await w.reject(w.creator, early, "C6: a market in collateral the committee has not allowed")).length).toBeGreaterThan(0);

    // The committee proposes it and applies it after the delay; tUSD stays allowed.
    const signers = w.committee.slice(0, 2).map((k) => k.pkh);
    await w.send(w.deployer, proposeConfigParts(w.ctx, { settings, next: widened, scUtxo: await w.sc(), signers, now: w.now() }));
    settings = await w.config();
    w.advanceTo(settings.datum.nextApply! + 1000);
    await w.send(w.deployer, applyConfigParts(w.ctx, { settings, scUtxo: await w.sc(), signers, now: w.now() }));
    expect((await w.config()).datum.current.allowedCollateral).toEqual([w.tusd, usdcx]);

    // A USDCx market: mint, quote, buy, resolve, redeem, all in USDCx.
    const { marketId } = await createMarket(w, { terms: { collateral: usdcx } });
    await mintSets(w, mm, marketId, 5n);
    const md = (await market(w, marketId)).datum;
    const mintFee = fee(5n, UNIT, md.mintFeeBps);
    expect(usdcxOf(mm)).toBe(100_000_000n - 5n * UNIT - mintFee);
    const price = { num: 1_200_000n, den: 1n };
    await w.send(
      mm,
      placeOrderParts(w.ctx, { owner: keyCred(mm), market: md, now: w.now(), offer: sides(w, marketId).yes, amount: 5n, ask: usdcx, price, label: "ask" }),
    );
    const book = await listOrders(w.em, w.scripts, { marketId, collateral: usdcx });
    expect(book).toHaveLength(1);
    expect(await orders(w, marketId)).toEqual([]); // not an order against tUSD
    const buy = buyParts(w.ctx, {
      market: await market(w, marketId),
      side: "Yes",
      qty: 2n,
      orders: book,
      settings: (await w.config()).utxo,
      pools: await pools(w, marketId),
      now: w.now(),
      ttlMs: TTL,
    });
    expect([buy.route, buy.collateral]).toEqual(["book", 2_400_000n]);
    await w.send(alice, buy);
    expect(usdcxOf(alice)).toBe(100_000_000n - 2_400_000n);

    const final = await propose(w, marketId, "Yes");
    w.advanceTo(final + 1000);
    await w.send(alice, redeemParts(w.ctx, { market: await market(w, marketId), pools: await pools(w, marketId), yes: 2n, no: 0n, now: w.now() }));
    expect(usdcxOf(alice)).toBe(100_000_000n - 2_400_000n + 2n * UNIT);
    expect(await poolTotal(w, marketId)).toBe(3n * UNIT + mintFee);

    // An order selling a tUSD market's YES for USDCx is in no tUSD book.
    const t = await tradingMarket(w, 3n);
    await w.send(
      t.trader,
      placeOrderParts(w.ctx, {
        owner: keyCred(t.trader),
        market: (await market(w, t.marketId)).datum,
        now: w.now(),
        offer: sides(w, t.marketId).yes,
        amount: 3n,
        ask: usdcx,
        price: { num: 1n, den: 1n },
        label: "ask",
      }),
    );
    expect(await orders(w, t.marketId)).toEqual([]);
  }, 120_000);

  it("a script owns an order only with allowScriptOwner, and cancels it with its own authorization", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 3n);
    const md = (await market(w, marketId)).datum;
    // G_ns, a 2-of-3 native multisig: only its members can satisfy it.
    const owner = { kind: "script" as const, hash: w.scripts.gNs.hash };
    const ask = { owner, offer: sides(w, marketId).yes, amount: 3n, ask: w.tusd, price: { num: 600_000n, den: 1n }, market: md, now: w.now() };
    expect(() => placeOrderParts(w.ctx, ask)).toThrow(/allowScriptOwner/);
    await w.send(trader, placeOrderParts(w.ctx, { ...ask, allowScriptOwner: true }));
    const [o] = await orders(w, marketId);
    expect(o!.datum.owner).toEqual(owner);
    expect(() => cancelOrderParts(w.ctx, { orders: o! })).toThrow(/AuthSpec 'parts'/);
    await w.send(trader, cancelOrderParts(w.ctx, { orders: o!, auth: { kind: "parts", parts: authParts(w.ctx, guardians(w)) } }));
    expect(await orders(w, marketId)).toEqual([]);
    expect(positions(w, trader, marketId).yes).toBe(3n);
  });

  it("a failed read of the order address throws; an address never used is an empty book", async () => {
    const w = await base.fork();
    const failing = (e: unknown) => ({ fetchAddressUTxOs: async () => Promise.reject(e) }) as never;
    const http = (status: number) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });
    await expect(listOrders(failing(http(429)), w.scripts)).rejects.toThrow(/429/);
    await expect(listOrders(failing(new Error("getaddrinfo ENOTFOUND x")), w.scripts)).rejects.toThrow(/ENOTFOUND/);
    await expect(readOrder(failing(http(500)), w.scripts, { txHash: "ab".repeat(32), outputIndex: 0 })).rejects.toThrow(/500/);
    expect(await listOrders(failing(http(404)), w.scripts)).toEqual([]);
  });
});

describe("what the SDK builds whatever the chain holds", () => {
  it("buy never fills an ask above the unit per token, and the burn route of a sell skips one too", async () => {
    const w = await base.fork();
    const mm = w.traders[0]!;
    await faucet(w, mm, 100_000_000n);
    const { marketId } = await createMarket(w, { unit: 1_000_000n });
    const md = (await market(w, marketId)).datum;
    const { yes, no } = sides(w, marketId);
    await mintSets(w, mm, marketId, 3n);
    // One YES at 900 tUSD on a market whose tokens pay 1 tUSD at most; NO at 0.10 and at 1.50.
    await w.send(mm, [
      placeOrderParts(w.ctx, { owner: keyCred(mm), offer: yes, amount: 1n, ask: w.tusd, price: { num: 900_000_000n, den: 1n }, market: md, now: w.now(), label: "yesAsk" }),
      placeOrderParts(w.ctx, { owner: keyCred(mm), offer: no, amount: 1n, ask: w.tusd, price: { num: 100_000n, den: 1n }, market: md, now: w.now(), label: "cheapNo" }),
      placeOrderParts(w.ctx, { owner: keyCred(mm), offer: no, amount: 1n, ask: w.tusd, price: { num: 1_500_000n, den: 1n }, market: md, now: w.now(), label: "dearNo" }),
    ]);
    const common = async () => ({ market: await market(w, marketId), orders: await orders(w, marketId), now: w.now(), ttlMs: TTL });
    for (const maxPrice of [undefined, { num: 600_000n, den: 1n }, { num: 1_000_000_000n, den: 1n }]) {
      const c = await common();
      expect(() => buyParts(w.ctx, { ...c, side: "Yes", qty: 1n, route: "book", maxPrice })).toThrow(/the Yes asks sell 0 of 1/);
    }
    // Selling 2 YES by buying 2 NO and burning would pay 1.60 for the NO and net 0.40.
    const c = { ...(await common()), pools: await pools(w, marketId) };
    expect(() => sellParts(w.ctx, { ...c, side: "Yes", qty: 2n, route: "burn" })).toThrow(/the No asks sell 1 of 2/);
    const one = sellParts(w.ctx, { ...c, side: "Yes", qty: 1n, route: "burn" });
    expect(one.fills.map((f) => f.give)).toEqual([100_000n]);
  });

  it("minting tops up a pool's lovelace when its collateral crosses 2^32 base units", async () => {
    const w = await base.fork();
    const [alice] = w.traders as [Key];
    await faucet(w, alice, 9_000_000_000n);
    const { marketId } = await createMarket(w, { unit: 1_000_000n });
    await mintSets(w, alice, marketId, 1n);
    await mintSets(w, alice, marketId, 4000n);
    const [before] = await pools(w, marketId);
    expect(before!.collateral).toBeLessThan(2n ** 32n);
    await mintSets(w, alice, marketId, 300n);
    const after = await pools(w, marketId);
    expect(after).toHaveLength(1);
    expect(after[0]!.collateral).toBeGreaterThan(2n ** 32n);
    expect(after[0]!.lovelace).toBeGreaterThan(before!.lovelace);
  }, 120_000);

  it("a bare pool planted with the canonical datum is never the one topped up, so minting still works", async () => {
    const w = await base.fork();
    const [alice, bob] = w.traders as [Key, Key];
    await faucet(w, alice, 100_000_000n);
    const { marketId } = await createMarket(w, { unit: 1_000_000n });
    const m = await market(w, marketId);
    await w.send(bob, [{ parts: [output({ address: w.scripts.pool.address, value: {}, datum: { type: "inline", data: poolDatumToData(canonical(m.datum)) } })], window: {} }]);
    const planted = await pools(w, marketId);
    expect(planted.map((p) => p.collateral)).toEqual([0n]);
    const settings = await w.config();
    const mint = mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: planted, k: 1n, now: w.now(), ttlMs: TTL });
    await w.send(alice, mint);
    expect(positions(w, alice, marketId)).toEqual({ yes: 1n, no: 1n });
    expect((await pools(w, marketId)).map((p) => p.collateral).sort()).toEqual([0n, 1_005_000n]);
    // With a pool holding collateral listed after it, that pool is the one topped up.
    await w.send(alice, mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: await pools(w, marketId), k: 1n, now: w.now(), ttlMs: TTL }));
    expect((await pools(w, marketId)).map((p) => p.collateral).sort()).toEqual([0n, 2_010_000n]);
  });

  it("a pool datum whose None carries a field is not read as a pool of the market", async () => {
    const w = await base.fork();
    const bob = w.traders[1]!;
    const { marketId } = await tradingMarket(w, 2n);
    const m = await market(w, marketId);
    const pd = poolDatumToData(canonical(m.datum)) as unknown as { alternative: number; fields: unknown[] };
    // fee_address (field 3) with a stake None that carries a field: the chain cannot decode it.
    const fee = pd.fields[3] as { alternative: number; fields: unknown[] };
    const bad = { ...pd, fields: pd.fields.map((f, i) => (i === 3 ? { ...fee, fields: [fee.fields[0], { alternative: 1, fields: [7n] }] } : f)) };
    await w.send(bob, [{ parts: [output({ address: w.scripts.pool.address, value: { lovelace: 2_000_000n }, datum: { type: "inline", data: bad as never } })], window: {} }]);
    expect(await pools(w, marketId)).toHaveLength(1);
    expect(await listPools(w.em, w.scripts, marketId)).toHaveLength(1);
  });

  it("a market locked with the Open datum's minimum lovelace can still be proposed, vetoed and decided", async () => {
    const w = await base.fork();
    const settings = await w.config();
    const now = w.now();
    const seed = walletUtxos(w, w.creator).find((u) => u.output.amount.length === 1)!;
    const args = {
      seed,
      settings,
      terms: {
        questionHash: questionHash("lean"),
        collateral: w.tusd,
        unit: UNIT,
        ...marketTimeline(settings.datum.current, now, { ttlMs: TTL, tradingMs: 120_000 }),
        resolver: { kind: "single" as const, credential: { kind: "key" as const, hash: w.resolver.pkh } },
        creator: w.creator.address,
      },
      now,
      ttlMs: TTL,
    };
    const probe = createMarketParts(w.ctx, args);
    const outcome = w.scripts.outcome;
    const openMin = minCoin(
      output({ address: outcome.address, value: { [outcome.hash + probe.marketId]: 1n }, datum: { type: "inline", data: marketDatumToData(probe.datum) } }),
      { coinsPerUtxoSize: 4310 },
    );
    await w.send(w.creator, createMarketParts(w.ctx, { ...args, marketLovelace: openMin }));
    const lean = await market(w, probe.marketId);
    expect(quantityOf(lean.utxo, "lovelace")).toBe(openMin);

    await propose(w, probe.marketId, "Yes");
    const proposed = await market(w, probe.marketId);
    expect(proposed.datum.status.kind).toBe("Proposed");
    expect(quantityOf(proposed.utxo, "lovelace")).toBeGreaterThan(openMin);
    await w.send(w.guardians[0]!, vetoParts(w.ctx, { market: proposed, auth: guardians(w), now: w.now(), ttlMs: TTL }));
    const disputed = await market(w, probe.marketId);
    await w.send(w.guardians[0]!, arbitrateParts(w.ctx, { market: disputed, outcome: "No", auth: guardians(w), now: w.now(), ttlMs: TTL }));
    expect((await market(w, probe.marketId)).datum.status).toEqual({ kind: "Decided", outcome: "No" });
  });

  it("refuses a config proposal whose TTL would end before the tip", async () => {
    const w = await base.fork();
    const settings = await w.config();
    const p = { settings, next: { ...settings.datum.current, mintFeeBps: 60 }, scUtxo: await w.sc(), signers: w.committee.slice(0, 2).map((k) => k.pkh), now: w.now() };
    expect(() => proposeConfigParts(w.ctx, { ...p, ttlMs: 60_000 })).toThrow(/too short/);
    expect(proposeConfigParts(w.ctx, { ...p, ttlMs: 120_000 }).nextApply).toBeGreaterThan(w.now());
  });
});

afterAll(() => writeAttackReport("lifecycle", "off-chain/src/verdict/lifecycle.test.ts"));
