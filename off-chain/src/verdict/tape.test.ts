// The trade tape (spec §12) on the TxEmulator: a market's whole life is
// recorded as it lands, served back in Blockfrost's and Koios's answer
// shapes, and read with readTape under its request budget. Counterfeit fills
// and forged results never reach the tape (TP1, TP2). The data layer reads
// real preprod answers in frontend/src/data/chain/tape.test.ts.

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { core, guard, mint, type NativeScript, output, resolveNativeScriptHash, spend, type UTxO } from "@meshsdk/core";

import { type Failure, recordRejection, writeAttackReport } from "./attacks.testkit.js";
import { marketDatumToData, orderDatumToData } from "./codec.js";
import { type Key, makeKey, setupWorld, type World } from "./emulator.testkit.js";
import { burnSetParts, buyParts, fillOrderParts, placeOrderParts, proposeResolutionParts, redeemParts, sellParts } from "./parts.js";
import { listOrders } from "./readers.js";
import { createMarket, faucet, keyCred, market, mintSets, orders, pools, sides, TTL } from "./scenario.testkit.js";
import { TUSD_NAME } from "./scripts.js";
import type { MarketDatum } from "./types.js";
import {
  readTape,
  type TapeEvent,
  tapeListFromBlockfrost,
  tapeListFromKoios,
  type TapeSource,
  tapeTxFromBlockfrost,
  tapeTxFromKoios,
  tapeUnits,
} from "./tape.js";

const ONE = 1_000_000n;

/** A transaction as it landed: the outputs it spent, the ones it made, its mint. */
type Landed = { hash: string; time: number; inputs: UTxO[]; outputs: UTxO[]; mint: Record<string, bigint> };

/** Record every transaction the emulator accepts. */
function recordLanded(w: World): Landed[] {
  const landed: Landed[] = [];
  const em = w.em as unknown as { submitTx(tx: string): Promise<string> };
  const submit = em.submitTx.bind(em);
  em.submitTx = async (tx: string) => {
    const body = core.deserializeTx(tx as never).body().toCore() as unknown as {
      inputs: { txId: string; index: number }[];
      mint?: Map<string, bigint>;
    };
    const inputs: UTxO[] = [];
    for (const i of body.inputs) inputs.push(...(await w.em.fetchUTxOs(i.txId, i.index)));
    const hash = await submit(tx);
    landed.push({ hash, time: w.now(), inputs, outputs: await w.em.fetchUTxOs(hash), mint: Object.fromEntries(body.mint ?? []) });
    // One transaction a block, so block times order them.
    w.advance(5_000);
    return hash;
  };
  return landed;
}

const moves = (t: Landed, unit: string) =>
  (t.mint[unit] ?? 0n) !== 0n || [...t.inputs, ...t.outputs].some((u) => u.output.amount.some((a) => a.unit === unit));

/** Blockfrost's and Koios's answers for what landed. */
function answers(landed: Landed[]) {
  const newest = [...landed].reverse();
  const bfUtxo = (u: UTxO, withHash: boolean) => ({
    address: u.output.address,
    amount: u.output.amount,
    ...(withHash ? { tx_hash: u.input.txHash } : {}),
    output_index: u.input.outputIndex,
    data_hash: null,
    inline_datum: u.output.plutusData ?? null,
    reference_script_hash: null,
    collateral: false,
    ...(withHash ? { reference: false } : {}),
  });
  const koiosUtxo = (u: UTxO) => ({
    payment_addr: { bech32: u.output.address },
    tx_hash: u.input.txHash,
    tx_index: u.input.outputIndex,
    value: u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
    inline_datum: u.output.plutusData ? { bytes: u.output.plutusData } : null,
    asset_list: u.output.amount
      .filter((a) => a.unit !== "lovelace")
      .map((a) => ({ policy_id: a.unit.slice(0, 56), asset_name: a.unit.slice(56), quantity: a.quantity })),
  });
  return {
    blockfrostList: (unit: string) =>
      newest.filter((t) => moves(t, unit)).map((t, i) => ({ tx_hash: t.hash, tx_index: 0, block_height: 1000 - i, block_time: Math.floor(t.time / 1000) })),
    blockfrostUtxos: (hash: string) => {
      const t = landed.find((x) => x.hash === hash)!;
      return { hash, inputs: t.inputs.map((u) => bfUtxo(u, true)), outputs: t.outputs.map((u) => bfUtxo(u, false)) };
    },
    koiosList: (unit: string) =>
      newest.filter((t) => moves(t, unit)).map((t) => ({ tx_hash: t.hash, epoch_no: 1, block_height: 1, block_time: Math.floor(t.time / 1000) })),
    koiosTx: (hash: string) => {
      const t = landed.find((x) => x.hash === hash)!;
      return {
        tx_hash: hash,
        tx_timestamp: Math.floor(t.time / 1000),
        inputs: t.inputs.map(koiosUtxo),
        outputs: t.outputs.map(koiosUtxo),
        assets_minted: Object.entries(t.mint).map(([unit, q]) => ({ policy_id: unit.slice(0, 56), asset_name: unit.slice(56), quantity: q.toString() })),
      };
    },
  };
}

/** A TapeSource over the recorded answers, counting what it is asked. */
function sources(w: World, landed: Landed[], marketId: string) {
  void w;
  const a = answers(landed);
  const count = { lists: 0, txs: 0 };
  const units = Object.values(tapeUnits(w.scripts, mds.get(marketId)!));
  const page = <T>(rows: T[], p: number, n: number) => rows.slice((p - 1) * n, p * n);
  const blockfrost: TapeSource = {
    list: async (unit, p, n) => (count.lists++, tapeListFromBlockfrost(page(a.blockfrostList(unit), p, n))),
    txs: async (hashes) => {
      count.txs += hashes.length;
      // Blockfrost's utxos answer carries no time: the list gave it, and readTape uses the list's.
      return hashes.map((h) => tapeTxFromBlockfrost(h, 0, JSON.parse(JSON.stringify(a.blockfrostUtxos(h))), units));
    },
  };
  const koios: TapeSource = {
    list: async (unit, p, n) => (count.lists++, tapeListFromKoios(page(a.koiosList(unit), p, n))),
    txs: async (hashes) => ((count.txs += hashes.length), hashes.map((h) => tapeTxFromKoios(JSON.parse(JSON.stringify(a.koiosTx(h)))))),
  };
  return { blockfrost, koios, count };
}

const mds = new Map<string, MarketDatum>();

/** The events without what changes from run to run. */
const shape = (es: TapeEvent[]) =>
  es.map((e) => {
    const { time: _t, txHash, order: _o, ...rest } = e;
    return { ...rest, tx: txHash === null ? null : "tx" };
  });

let base: World;
let landed: Landed[];
let marketId: string;
let quiet: string;
const txs: Record<string, string> = {};

beforeAll(async () => {
  base = await setupWorld();
  const w = await base.fork();
  base = w;
  landed = recordLanded(w);
  const [mm, alice, bob] = w.traders as [Key, Key, Key];
  for (const k of [mm, alice, bob]) await faucet(w, k, 200_000_000n);
  marketId = (await createMarket(w, { unit: ONE })).marketId;
  quiet = (await createMarket(w, { unit: ONE })).marketId;
  txs.create = landed.at(-2)!.hash;
  await mintSets(w, mm, marketId, 20n);
  const md = (await market(w, marketId)).datum;
  const { yes, no } = sides(w, marketId);
  const common = { owner: keyCred(mm), market: md, now: w.now() };
  await w.send(mm, [
    placeOrderParts(w.ctx, { ...common, offer: yes, amount: 10n, ask: w.tusd, price: { num: 620_000n, den: 1n }, label: "yesAsk" }),
    placeOrderParts(w.ctx, { ...common, offer: w.tusd, amount: 10n * 550_000n, ask: yes, price: { num: 1n, den: 550_000n }, minFill: 550_000n, label: "yesBid" }),
    placeOrderParts(w.ctx, { ...common, offer: w.tusd, amount: 10n * 400_000n, ask: no, price: { num: 1n, den: 400_000n }, minFill: 400_000n, label: "noBid" }),
  ]);
  const settings = (await w.config()).utxo;
  const book = async () => ({ market: await market(w, marketId), orders: await orders(w, marketId), pools: await pools(w, marketId), now: w.now() });
  // Alice buys 3 YES from the ask; Bob sells 2 YES into the bid; Alice buys 2 YES by minting and selling NO into the bid.
  await w.send(alice, buyParts(w.ctx, { ...(await book()), side: "Yes", qty: 3n, settings, route: "book" }));
  await mintSets(w, bob, marketId, 3n);
  await w.send(bob, sellParts(w.ctx, { ...(await book()), side: "Yes", qty: 2n, route: "book" }));
  await w.send(alice, buyParts(w.ctx, { ...(await book()), side: "Yes", qty: 2n, settings, route: "mint" }));
  await w.send(bob, burnSetParts(w.ctx, { market: await market(w, marketId), pools: await pools(w, marketId), k: 1n, now: w.now() }));
  // The result: proposed Yes, final once the challenge window passes; Alice redeems 4 of her 5 YES.
  const m = await market(w, marketId);
  w.advanceTo(m.datum.resolveAfter);
  const p = proposeResolutionParts(w.ctx, { market: m, outcome: "Yes", auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL });
  await w.send(w.resolver, p);
  w.advanceTo(p.finalizeAfter + 1);
  const final = await market(w, marketId);
  await w.send(alice, redeemParts(w.ctx, { market: final, pools: await pools(w, marketId), yes: 4n, no: 0n, now: w.now() }));
  mds.set(marketId, final.datum);
  mds.set(quiet, (await market(w, quiet)).datum);
}, 240_000);

afterAll(() => writeAttackReport("tape", "off-chain/src/verdict/tape.test.ts"));

describe("the trade tape on the TxEmulator", () => {
  it("reads a market's life newest to oldest, the same from Blockfrost's and Koios's answers", async () => {
    const w = base;
    const md = mds.get(marketId)!;
    const { blockfrost, koios } = sources(w, landed, marketId);
    const a = await readTape(blockfrost, w.scripts, md, { now: w.now(), limits: { pageTxs: 50 } });
    const b = await readTape(koios, w.scripts, md, { now: w.now(), limits: { pageTxs: 50 } });
    expect(b.events).toEqual(a.events);
    expect(a.cursor).toBeNull();
    expect(shape(a.events)).toEqual([
      { kind: "redeem", side: "Yes", qty: 4n, collateral: 4n * ONE, tx: "tx" },
      { kind: "final", outcome: "Yes", tx: null },
      { kind: "propose", outcome: "Yes", tx: "tx" },
      { kind: "burn", qty: 1n, collateral: ONE, tx: "tx" },
      { kind: "mint", qty: 2n, collateral: expect.any(BigInt), tx: "tx" },
      { kind: "fill", side: "No", taker: "sell", qty: 2n, price: 400_000n, pct: 40, yesPct: 60, collateral: 800_000n, tx: "tx" },
      { kind: "fill", side: "Yes", taker: "sell", qty: 2n, price: 550_000n, pct: 55, yesPct: 55, collateral: 1_100_000n, tx: "tx" },
      { kind: "mint", qty: 3n, collateral: expect.any(BigInt), tx: "tx" },
      { kind: "fill", side: "Yes", taker: "buy", qty: 3n, price: 620_000n, pct: 62, yesPct: 62, collateral: 1_860_000n, tx: "tx" },
      { kind: "mint", qty: 20n, collateral: expect.any(BigInt), tx: "tx" },
      { kind: "create", tx: "tx" },
    ]);
    for (const e of a.events) if (e.kind === "mint") expect(e.collateral).toBeGreaterThan(e.qty! * ONE);
    // The final event is the moment the challenge window ended.
    expect(a.events[1]!.time).toBe(md.status.kind === "Proposed" ? md.status.finalizeAfter : -1);
    expect(a.events.at(-1)!.txHash).toBe(txs.create);
  });

  it("pages under its budget, and the pages add up to the whole tape", async () => {
    const w = base;
    const md = mds.get(marketId)!;
    const whole = await readTape(sources(w, landed, marketId).koios, w.scripts, md, { now: w.now(), limits: { pageTxs: 50 } });
    for (const limits of [{ pageTxs: 3, listCount: 2, maxLists: 3 }, { pageTxs: 2, listCount: 5, maxLists: 1 }, { pageTxs: 12, listCount: 20, maxLists: 3 }]) {
      const { koios, count } = sources(w, landed, marketId);
      let cursor = null;
      const events: TapeEvent[] = [];
      let pages = 0;
      do {
        const before = { ...count };
        const page = await readTape(koios, w.scripts, md, { cursor, now: w.now(), limits });
        expect(count.lists - before.lists).toBeLessThanOrEqual(limits.maxLists);
        expect(count.txs - before.txs).toBeLessThanOrEqual(limits.pageTxs);
        expect(page.requests).toEqual({ lists: count.lists - before.lists, txs: count.txs - before.txs });
        events.push(...page.events);
        cursor = page.cursor;
        pages++;
      } while (cursor && pages < 50);
      expect(cursor).toBeNull();
      expect(events).toEqual(whole.events);
    }
  });

  it("a market with no trades shows its creation and nothing else", async () => {
    const w = base;
    const { blockfrost, count } = sources(w, landed, quiet);
    const md = mds.get(quiet)!;
    const page = await readTape(blockfrost, w.scripts, md, { now: md.resolutionTimeout });
    expect(shape(page.events)).toEqual([{ kind: "create", tx: "tx" }]);
    expect(page.cursor).toBeNull();
    expect(count).toEqual({ lists: 3, txs: 1 });
    // Once its resolution window has passed with no proposal, it has timed out.
    const later = await readTape(blockfrost, w.scripts, md, { now: md.resolutionTimeout + 1 });
    expect(shape(later.events)).toEqual([{ kind: "timeout", tx: null }, { kind: "create", tx: "tx" }]);
    expect(later.events[0]!.time).toBe(md.resolutionTimeout);
  });
});

const READ: Failure = { tag: "READ", index: 0, label: "tape", part: "tape", logs: [] };

describe("what the tape leaves out", () => {
  it("A136 (TP1): a fill of an order priced in counterfeit collateral moves real NO at a made-up price", async () => {
    const w = await base.fork();
    const fork = recordLanded(w);
    const [, , bob] = w.traders as [Key, Key, Key];
    const attacker = makeKey();
    w.em.fund(attacker.address, { lovelace: 100_000_000n });
    const md = mds.get(marketId)!;
    const { no } = sides(w, marketId);
    const policy: NativeScript = { type: "sig", keyHash: attacker.pkh };
    const fake = resolveNativeScriptHash(policy);
    await w.send(attacker, { window: {}, parts: [mint.native({ script: policy, assets: { [TUSD_NAME]: 10_000_000n } }), guard.pubKey({ keyHash: attacker.pkh })] });
    // A bid for real NO at 0.95, paid in tokens named like tUSD under the attacker's policy, filled with Bob's real NO.
    // placeOrderParts would refuse it (a position order needs its market, and its cutoff has passed); a hand-built one does not.
    const datum = orderDatumToData({
      owner: keyCred(attacker),
      offer: { policy: fake, name: TUSD_NAME },
      ask: no,
      priceNum: 1n,
      priceDen: 950_000n,
      minFill: 1n,
      validUntil: null,
      prevInput: null,
    });
    await w.send(attacker, { window: {}, parts: [output({ address: w.scripts.order.address, value: { lovelace: 3_000_000n, [fake + TUSD_NAME]: 2_850_000n }, datum: { type: "inline", data: datum } })] });
    const [bid] = (await listOrders(w.em, w.scripts, { collateral: { policy: fake, name: TUSD_NAME } })).filter((o) => o.datum.offer.policy === fake);
    await w.send(bob, fillOrderParts(w.ctx, { order: bid!, take: 1_900_000n, now: w.now() }));
    const filled = fork.at(-1)!;
    expect(filled.inputs.some((u) => u.output.amount.some((x) => x.unit === no.policy + no.name))).toBe(true);
    const all = [...landed, ...fork];
    const page = await readTape(sources(w, all, marketId).koios, w.scripts, md, { now: w.now(), limits: { pageTxs: 50 } });
    expect(page.events.some((e) => e.txHash === filled.hash)).toBe(false);
    expect(page.events.filter((e) => e.kind === "fill").map((e) => e.pct)).toEqual([40, 55, 62]);
    recordRejection([READ], "TP1: real NO sold at 0.95 into a bid priced in counterfeit tUSD, left off the tape");
  });

  it("A148 (TP1): a taker overpays an ask to print a price the order never asked; the tape shows the order's own", async () => {
    const w = await base.fork();
    const fork = recordLanded(w);
    const [mm, , bob] = w.traders as [Key, Key, Key];
    // A fresh market (the suite's own has closed): an ask of 2 YES at 0.62; Bob takes 1 and pays 0.99 for it, which F3 accepts.
    const fresh = (await createMarket(w, { unit: ONE })).marketId;
    await mintSets(w, mm, fresh, 2n);
    const md = (await market(w, fresh)).datum;
    mds.set(fresh, md);
    await w.send(mm, placeOrderParts(w.ctx, { owner: keyCred(mm), offer: sides(w, fresh).yes, amount: 2n, ask: w.tusd, price: { num: 620_000n, den: 1n }, market: md, now: w.now() }));
    const ask = (await orders(w, fresh)).find((o) => o.book?.side === "Yes" && o.book.kind === "ask")!;
    await w.send(bob, fillOrderParts(w.ctx, { order: ask, take: 1n, give: 990_000n, now: w.now() }));
    const over = fork.at(-1)!;
    const page = await readTape(sources(w, [...landed, ...fork], fresh).koios, w.scripts, md, { now: w.now(), limits: { pageTxs: 50 } });
    const fill = page.events.find((e) => e.txHash === over.hash)!;
    expect(fill).toMatchObject({ kind: "fill", side: "Yes", taker: "buy", qty: 1n, price: 620_000n, pct: 62, yesPct: 62, collateral: 990_000n });
    recordRejection([READ], "TP1: an ask of 0.62 paid 0.99 by its taker, shown at the order's price of 62%, not 99%");
  });

  it("A149 (TP1): a fill of an order selling a look-alike YES (the same name under another policy) for real tUSD", async () => {
    const w = await base.fork();
    const fork = recordLanded(w);
    const [, alice, bob] = w.traders as [Key, Key, Key];
    const attacker = makeKey();
    w.em.fund(attacker.address, { lovelace: 100_000_000n });
    const md = mds.get(marketId)!;
    const { yes } = sides(w, marketId);
    const policy: NativeScript = { type: "sig", keyHash: attacker.pkh };
    const fake = resolveNativeScriptHash(policy);
    await w.send(attacker, { window: {}, parts: [mint.native({ script: policy, assets: { [yes.name]: 5n } }), guard.pubKey({ keyHash: attacker.pkh })] });
    // An ask of 5 look-alike YES at 0.99 in real tUSD, built by hand as the attacker would.
    const datum = orderDatumToData({ owner: keyCred(attacker), offer: { policy: fake, name: yes.name }, ask: w.tusd, priceNum: 990_000n, priceDen: 1n, minFill: 1n, validUntil: null, prevInput: null });
    await w.send(attacker, { window: {}, parts: [output({ address: w.scripts.order.address, value: { lovelace: 3_000_000n, [fake + yes.name]: 5n }, datum: { type: "inline", data: datum } })] });
    const [lookAlike] = (await listOrders(w.em, w.scripts, { allowEmpty: true })).filter((o) => o.datum.offer.policy === fake);
    // Bob fills it with real tUSD, and in the same transaction Alice's real YES moves, so the market's YES list names it.
    const fill = fillOrderParts(w.ctx, { order: lookAlike!, take: 2n, now: w.now() });
    const aliceYes = w.em.utxos({ address: alice.address }).find((u) => u.output.amount.some((x) => x.unit === yes.policy + yes.name))!;
    await w.send(bob, [fill, { window: {}, parts: [spend.pubKey({ utxo: aliceYes }), output({ address: bob.address, value: { lovelace: 2_000_000n, [yes.policy + yes.name]: 1n } })] }], [alice]);
    const landedFill = fork.at(-1)!;
    expect(landedFill.inputs.some((u) => u.output.amount.some((x) => x.unit === yes.policy + yes.name))).toBe(true);
    const page = await readTape(sources(w, [...landed, ...fork], marketId).koios, w.scripts, md, { now: w.now(), limits: { pageTxs: 50 } });
    expect(page.events.some((e) => e.txHash === landedFill.hash)).toBe(false);
    recordRejection([READ], "TP1: 2 look-alike YES sold at 0.99 for real tUSD, in a transaction that also moves real YES, left off the tape");
  });

  it("A137 (TP2): a forged result, a UTxO paid to the outcome address saying the market is decided", async () => {
    const w = await base.fork();
    const fork = recordLanded(w);
    const [, alice] = w.traders as [Key, Key, Key];
    const md = mds.get(marketId)!;
    const { yes } = sides(w, marketId);
    const forged = marketDatumToData({ ...md, status: { kind: "Decided", outcome: "No" } });
    await w.send(alice, {
      window: {},
      parts: [
        output({ address: w.scripts.outcome.address, value: { lovelace: 3_000_000n }, datum: { type: "inline", data: forged } }),
        output({ address: alice.address, value: { lovelace: 2_000_000n, [yes.policy + yes.name]: 1n } }),
      ],
    });
    const planted = fork.at(-1)!;
    expect(planted.outputs.some((u) => u.output.address === w.scripts.outcome.address)).toBe(true);
    const page = await readTape(sources(w, [...landed, ...fork], marketId).koios, w.scripts, md, { now: w.now(), limits: { pageTxs: 50 } });
    expect(page.events.some((e) => e.txHash === planted.hash)).toBe(false);
    expect(page.events.filter((e) => e.kind === "decide")).toEqual([]);
    recordRejection([READ], "TP2: a market datum saying Decided No, paid to the outcome address without the beacon, left off the tape");
  });
});
