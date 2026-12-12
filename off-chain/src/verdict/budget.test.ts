// What each Verdict transaction costs, measured on the TxEmulator against the
// real validators: size, fee and execution units, as a share of the ledger's
// per-transaction limits. Every operation must fit with room to spare; the
// scaling cases show how many pools or orders one transaction can take.
// `VERDICT_BUDGET_REPORT=1` writes reports/budget.json (`just budget`).

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { type BuiltTx, output } from "@meshsdk/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { combinePartials, dealSharing, partialSign } from "./attest.js";
import { attestationFor, attestedProposeParts, attestorScripts, createAttestedMarketParts, registerAttestorParts } from "./attestor.js";
import { collectables, collectFillParts, collectOrderParts } from "./collect.js";
import { listCurves, openingReserves } from "./curve.js";
import { comboFormula, createDerivedMarketParts, derivedProposeParts, derivedQuestion, derivedScripts, derivedTimeline, formulaMarketIds } from "./derived.js";
import {
  cancelComboParts,
  type ComboScripts,
  comboScripts,
  type ComboUtxo,
  expireComboParts,
  listCombos,
  quoteComboParts,
  readLegs,
  settleComboParts,
  takeComboParts,
} from "./combo.js";
import { setupWorld, type World } from "./emulator.testkit.js";
import {
  createEventParts,
  eventBurnParts,
  type EventKind,
  eventMintParts,
  eventRedeemParts,
  eventScripts,
  type EventScripts,
  eventSweepParts,
  getEvent,
  linkedMarkets,
  publishEventRefParts,
} from "./event.js";
import {
  applyConfigParts,
  arbitrateParts,
  burnSetParts,
  buyParts,
  cancelOrderParts,
  closeCurveParts,
  creatorAuth,
  faucetParts,
  marketTimeline,
  mergePoolsParts,
  mintSetParts,
  openCurveParts,
  placeOrderParts,
  proposeConfigParts,
  proposeResolutionParts,
  redeemParts,
  retireParts,
  sellParts,
  sweepParts,
  vetoParts,
} from "./parts.js";
import { quoteCover, writeCoverParts } from "./protect.js";
import { questionText } from "./question.js";
import { listOrders, quoteMint } from "./readers.js";
import {
  createMarket,
  faucet,
  guardians,
  keyCred,
  market,
  mintSets,
  orders,
  pools,
  questionHash,
  sides,
  TTL,
  UNIT,
  walletUtxos,
} from "./scenario.testkit.js";
import { inAda, listVault, unwrapParts, wadaClass, wrapParts } from "./wrap.js";

type Limits = { size: number; mem: number; steps: number };
type Row = {
  group: string;
  name: string;
  size: number;
  fee: number;
  mem: number;
  steps: number;
  redeemers: { tag: string; label: string | null; mem: number; steps: number }[];
};

const rows: Row[] = [];
let limits: Limits;
let base: World;

beforeAll(async () => {
  base = await setupWorld();
  const p = await base.em.fetchProtocolParameters(0);
  limits = { size: Number(p.maxTxSize), mem: Number(p.maxTxExMem), steps: Number(p.maxTxExSteps) };
}, 120_000);

/** Every transaction must stay under this share of each limit, so a change that eats the headroom fails here. */
const HEADROOM = 0.8;

/** Record a built transaction under `name`, and check that it fits the limits with room to spare. */
function record(group: string, name: string, built: BuiltTx): Row {
  const signed = (built as unknown as { signedTx?: string }).signedTx ?? built.tx;
  const row: Row = {
    group,
    name,
    size: signed.length / 2,
    fee: Number(built.fee),
    mem: Number(built.exUnits.mem),
    steps: Number(built.exUnits.steps),
    redeemers: built.redeemers.map((r) => ({
      tag: r.tag,
      label: r.label ?? null,
      mem: Number(r.exUnits.mem),
      steps: Number(r.exUnits.steps),
    })),
  };
  rows.push(row);
  expect(row.size).toBeLessThan(limits.size * HEADROOM);
  expect(row.mem).toBeLessThan(limits.mem * HEADROOM);
  expect(row.steps).toBeLessThan(limits.steps * HEADROOM);
  return row;
}

/** The transactions `w.send` builds from here on, newest last. */
function tap(w: World): () => BuiltTx {
  const send = w.send.bind(w);
  let last: BuiltTx | null = null;
  w.send = async (...a: Parameters<World["send"]>) => (last = await send(...a));
  return () => {
    if (!last) throw new Error("nothing sent");
    return last;
  };
}

describe("transaction budgets on the TxEmulator", () => {
  it("market lifecycle: each step fits one transaction with room to spare", async () => {
    const w = await base.fork();
    const last = tap(w);
    const t = w.traders[0]!;
    const g = "Market lifecycle";

    await w.send(t, faucetParts(w.ctx, { amount: 1_000_000_000n }));
    record(g, "tUSD faucet (preprod test asset)", last());
    const { marketId } = await createMarket(w);
    record(g, "Create a market (resolver key consents)", last());
    await mintSets(w, t, marketId, 5n);
    record(g, "Mint 5 sets into a new pool", last());
    await mintSets(w, t, marketId, 3n);
    record(g, "Mint 3 sets, topping up the pool", last());
    let m = await market(w, marketId);
    await w.send(t, burnSetParts(w.ctx, { market: m, pools: await pools(w, marketId), k: 2n, now: w.now(), ttlMs: TTL }));
    record(g, "Burn 2 complete sets", last());

    m = await market(w, marketId);
    w.advanceTo(m.datum.resolveAfter);
    const p = proposeResolutionParts(w.ctx, {
      market: m,
      outcome: "Yes",
      auth: { kind: "key", keyHash: w.resolver.pkh },
      now: w.now(),
      ttlMs: TTL,
    });
    await w.send(w.resolver, p);
    record(g, "Propose an outcome (resolver key)", last());

    // Veto and arbitrate on a fork, so the main line goes on to finality.
    const d = await w.fork();
    const dLast = tap(d);
    let dm = await market(d, marketId);
    await d.send(d.guardians[0]!, vetoParts(d.ctx, { market: dm, auth: guardians(d), now: d.now(), ttlMs: TTL }));
    record(g, "Guardian veto (2-of-3 native script)", dLast());
    dm = await market(d, marketId);
    await d.send(d.guardians[0]!, arbitrateParts(d.ctx, { market: dm, outcome: "No", auth: guardians(d), now: d.now(), ttlMs: TTL }));
    record(g, "Guardian decision", dLast());

    w.advanceTo(p.finalizeAfter + 1000);
    m = await market(w, marketId);
    await w.send(t, redeemParts(w.ctx, { market: m, pools: await pools(w, marketId), yes: 6n, no: 6n, now: w.now(), ttlMs: TTL }));
    record(g, "Redeem 6 YES and 6 NO after finality", last());

    w.advanceTo(m.datum.claimDeadline + 2000);
    await w.send(t, sweepParts(w.ctx, { pools: await pools(w, marketId), now: w.now() }));
    record(g, "Sweep the pool after the claim deadline", last());
    await w.send(w.creator, retireParts(w.ctx, { market: m, auth: creatorAuth(m.datum), now: w.now() }));
    record(g, "Retire the market (creator)", last());
  });

  it("the venue: place, buy by either route, cancel", async () => {
    const w = await base.fork();
    const last = tap(w);
    const [mm, alice, bob] = w.traders as [World["traders"][0], World["traders"][0], World["traders"][0]];
    for (const k of [mm, alice, bob]) await faucet(w, k, 100_000_000n);
    const { marketId } = await createMarket(w, { unit: 1_000_000n });
    const md = (await market(w, marketId)).datum;
    const { yes, no } = sides(w, marketId);
    await mintSets(w, mm, marketId, 10n);
    const g = "Order venue";

    await w.send(mm, [
      placeOrderParts(w.ctx, { owner: keyCred(mm), offer: yes, amount: 10n, ask: w.tusd, price: { num: 620_000n, den: 1n }, minFill: 2n, market: md, now: w.now(), label: "yesAsk" }),
      placeOrderParts(w.ctx, { owner: keyCred(mm), offer: w.tusd, amount: 1_600_000n, ask: no, price: { num: 1n, den: 400_000n }, minFill: 400_000n, market: md, now: w.now(), label: "noBid" }),
    ]);
    record(g, "Place a YES ask and a NO bid", last());

    const settings = await w.config();
    const buy = async (who: typeof alice, qty: bigint) =>
      buyParts(w.ctx, {
        market: await market(w, marketId),
        side: "Yes",
        qty,
        orders: await orders(w, marketId),
        settings: settings.utxo,
        pools: await pools(w, marketId),
        now: w.now(),
        ttlMs: TTL,
      });
    const b1 = await buy(alice, 4n);
    expect(b1.route).toBe("mint");
    await w.send(alice, b1);
    record(g, "Buy 4 YES: mint 4 sets and sell the NO into the bid", last());
    const b2 = await buy(bob, 3n);
    expect(b2.route).toBe("book");
    await w.send(bob, b2);
    record(g, "Buy 3 YES from the ask (partial fill)", last());

    const mine = await listOrders(w.em, w.scripts, { owner: keyCred(mm) });
    await w.send(mm, cancelOrderParts(w.ctx, { orders: mine }));
    record(g, mine.length === 1 ? "Cancel an order" : `Cancel ${mine.length} orders`, last());
  });

  it("price cover: the writer's one transaction, and the buyer's", async () => {
    const w = await base.fork();
    const last = tap(w);
    const [writer, buyer] = w.traders as [World["traders"][0], World["traders"][0]];
    for (const k of [writer, buyer]) await faucet(w, k, 100_000_000n);
    const { marketId } = await createMarket(w, { unit: 1_000_000n });
    const settings = await w.config();
    const g = "Price cover";
    await w.send(
      writer,
      writeCoverParts(w.ctx, { market: await market(w, marketId), settings: settings.utxo, pools: await pools(w, marketId), sets: 10n, premium: 150_000n, owner: keyCred(writer), now: w.now(), ttlMs: TTL }),
    );
    record(g, "Write cover: mint 10 sets and ask for their NO", last());
    const q = quoteCover(w.ctx, { market: await market(w, marketId), payout: 3_000_000n, orders: await orders(w, marketId), pools: await pools(w, marketId), settings: settings.utxo, now: w.now() });
    expect(q.route).toBe("book");
    await w.send(buyer, q);
    record(g, "Buy cover: 3 NO from the writer's ask", last());
  });

  it("an attested proposal: one pairing, whatever t and n", async () => {
    const w = await base.fork();
    const last = tap(w);
    const sharing = dealSharing(new TextEncoder().encode("verdict budget seed"), 3, 5);
    const attestor = attestorScripts(w.ctx, { groupKey: sharing.groupKey, networkTag: "verdict-test", threshold: 3, size: 5 });
    const g = "Resolution by an attestor group";
    await w.send(w.deployer, registerAttestorParts(attestor));
    record(g, "Register the group's credential", last());

    const settings = await w.config();
    const now = w.now();
    const created = createAttestedMarketParts(w.ctx, attestor, {
      seed: walletUtxos(w, w.creator).find((u) => u.output.amount.length === 1)!,
      settings,
      terms: {
        questionHash: questionHash(`budget-${now}`),
        collateral: w.tusd,
        unit: UNIT,
        ...marketTimeline(settings.datum.current, now, { ttlMs: TTL, tradingMs: 120_000, resolutionMs: 30 * 60_000 }),
        resolver: { kind: "single", credential: { kind: "key", hash: w.resolver.pkh } },
        creator: w.creator.address,
      },
      now,
      ttlMs: TTL,
    });
    await w.send(w.creator, created);
    record(g, "Create an attestor-resolved market (creator signs alone)", last());

    const m = await market(w, created.marketId);
    w.advanceTo(m.datum.resolveAfter + 1000);
    const msg = attestationFor(w.ctx, attestor, created.marketId, "Yes");
    const signature = combinePartials([1, 3, 5].map((index) => ({ index, signature: partialSign(sharing.shares[index - 1]!, msg) })));
    await w.send(w.deployer, attestedProposeParts(w.ctx, attestor, { market: await market(w, created.marketId), outcome: "Yes", signature, now: w.now(), ttlMs: TTL }));
    const row = record(g, "Propose with the group's signature (3 of 5)", last());
    const pairing = row.redeemers.find((r) => r.tag === "REWARD")!;
    expect(pairing.steps).toBeLessThan(limits.steps / 8);
  });

  it("curves: open, buy and sell through the router, close", async () => {
    const w = await base.fork();
    const last = tap(w);
    const [mm, alice] = w.traders as [World["traders"][0], World["traders"][0]];
    for (const k of [mm, alice]) await faucet(w, k, 200_000_000n);
    const { marketId } = await createMarket(w, { unit: 1_000_000n });
    await mintSets(w, mm, marketId, 100n);
    await mintSets(w, alice, marketId, 10n);
    const g = "Curves";
    const { yes, no } = openingReserves(100n, 6000);
    await w.send(mm, openCurveParts(w.ctx, { owner: keyCred(mm), market: (await market(w, marketId)).datum, yes, no, feeBps: 30, now: w.now() }));
    record(g, "Open a curve (100 sets, YES at 0.6)", last());
    const settings = await w.config();
    const curves = () => listCurves(w.em, w.scripts, { marketId });
    const b = buyParts(w.ctx, { market: await market(w, marketId), side: "Yes", qty: 10n, orders: [], settings: settings.utxo, pools: await pools(w, marketId), curves: await curves(), now: w.now(), ttlMs: TTL });
    expect(b.route).toBe("curve");
    await w.send(alice, b);
    record(g, "Buy 10 YES: mint sets and sell the NO to the curve", last());
    const s = sellParts(w.ctx, { market: await market(w, marketId), side: "Yes", qty: 10n, orders: [], pools: await pools(w, marketId), curves: await curves(), now: w.now(), ttlMs: TTL });
    expect(s.route).toBe("curve");
    await w.send(alice, s);
    record(g, "Sell 10 YES: give the curve part for NO and burn the sets", last());
    await w.send(mm, closeCurveParts(w.ctx, { curves: await curves() }));
    record(g, "Close a curve (owner)", last());
  });

  it("wrapped ADA: wrap, unwrap, and a wADA market's mint and redeem in ADA", async () => {
    const w = await base.fork();
    const last = tap(w);
    const t = w.traders[0]!;
    const g = "Wrapped ADA";
    await w.send(t, wrapParts(w.ctx, { amount: 20_000_000n }));
    record(g, "Wrap 20 ADA", last());
    await w.send(t, unwrapParts(w.ctx, { amount: 5_000_000n, vault: await listVault(w.em, 0) }));
    record(g, "Unwrap 5 ADA (one vault UTxO, remainder kept)", last());
    const signers = w.committee.slice(0, 2).map((k) => k.pkh);
    let cfg = await w.config();
    await w.send(w.deployer, proposeConfigParts(w.ctx, { settings: cfg, next: { ...cfg.datum.current, allowedCollateral: [...cfg.datum.current.allowedCollateral, wadaClass()] }, scUtxo: await w.sc(), signers, now: w.now() }));
    cfg = await w.config();
    w.advanceTo(cfg.datum.nextApply! + 1000);
    await w.send(w.deployer, applyConfigParts(w.ctx, { settings: cfg, scUtxo: await w.sc(), signers, now: w.now() }));
    const { marketId } = await createMarket(w, { terms: { collateral: wadaClass() } });
    let m = await market(w, marketId);
    const settings = await w.config();
    await w.send(t, [
      mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: await pools(w, marketId), k: 5n, now: w.now(), ttlMs: TTL }),
      ...inAda(w.ctx, m.datum.collateral, { pay: quoteMint(m.datum, 5n).deposit, vault: await listVault(w.em, 0) }),
    ]);
    record(g, "Mint 5 sets of a wADA market, paying in ADA", last());
    w.advanceTo(m.datum.resolveAfter + 1000);
    const p = proposeResolutionParts(w.ctx, { market: m, outcome: "Yes", auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL });
    await w.send(w.resolver, p);
    w.advanceTo(p.finalizeAfter + 1000);
    m = await market(w, marketId);
    const r = redeemParts(w.ctx, { market: m, pools: await pools(w, marketId), yes: 5n, no: 5n, now: w.now(), ttlMs: TTL });
    await w.send(t, [r, ...inAda(w.ctx, m.datum.collateral, { receive: r.payout, vault: await listVault(w.em, 0) })]);
    record(g, "Redeem 5 YES and 5 NO of a wADA market, paid in ADA", last());
  });

  it("scaling: the collect keeper filling and redeeming several collect orders", async () => {
    for (const n of [1, 2, 4]) {
      const w = await base.fork();
      const last = tap(w);
      const [keeper, ...holders] = w.traders as World["traders"];
      await faucet(w, keeper!, 10_000_000n);
      const { marketId } = await createMarket(w);
      for (let i = 0; i < n; i++) {
        const h = holders[i % holders.length]!;
        if (i < holders.length) await faucet(w, h, 100_000_000n);
        await mintSets(w, h, marketId, 3n);
        await w.send(h, collectOrderParts(w.ctx, { owner: keyCred(h), market: (await market(w, marketId)).datum, side: "Yes", qty: 3n, now: w.now(), label: `collect${i}` }));
      }
      let m = await market(w, marketId);
      w.advanceTo(m.datum.resolveAfter + 1000);
      const p = proposeResolutionParts(w.ctx, { market: m, outcome: "Yes", auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL });
      await w.send(w.resolver, p);
      w.advanceTo(p.finalizeAfter + 1000);
      m = await market(w, marketId);
      const picks = collectables(w.ctx, m.datum, await orders(w, marketId), w.now());
      expect(picks).toHaveLength(n);
      await w.send(keeper!, collectFillParts(w.ctx, { market: m, pools: await pools(w, marketId), picks, now: w.now(), ttlMs: TTL }));
      record("Scaling", `Collect ${n} collect order${n === 1 ? "" : "s"} and redeem`, last());
    }
  });

  it("a derived market: created with its credential, proposed from its legs", async () => {
    const w = await base.fork();
    const last = tap(w);
    const g = "Resolution by other markets (derived)";
    const legs: string[] = [];
    for (let i = 0; i < 8; i++) legs.push((await createMarket(w)).marketId);
    const create = async (n: number) => {
      const f = comboFormula(legs.slice(0, n).map((marketId) => ({ marketId, side: "Yes" as const })));
      const d = derivedScripts(w.ctx, f);
      const settings = await w.config();
      const legUtxos = await Promise.all(formulaMarketIds(f).map((id) => market(w, id)));
      const created = createDerivedMarketParts(w.ctx, d, {
        seed: walletUtxos(w, w.creator).find((u) => u.output.amount.length === 1)!,
        settings,
        terms: {
          questionHash: questionHash(questionText(derivedQuestion(f, [], d.hash))),
          collateral: w.tusd,
          unit: UNIT,
          ...derivedTimeline(settings.datum.current, w.now(), legUtxos.map((l) => l.datum), { ttlMs: TTL }),
          resolver: { kind: "single", credential: { kind: "script", hash: d.hash } },
          creator: w.creator.address,
        },
        now: w.now(),
        ttlMs: TTL,
        legs: legUtxos,
      });
      await w.send(w.creator, created);
      return { d, marketId: created.marketId };
    };
    const two = await create(2);
    record(g, "Create a market resolved by 2 others (registers its credential)", last());
    const eight = await create(8);
    w.advanceTo((await market(w, legs[0]!)).datum.resolveAfter);
    let final = 0;
    for (const id of legs) {
      const p = proposeResolutionParts(w.ctx, { market: await market(w, id), outcome: "Yes", auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL });
      await w.send(w.resolver, p);
      final = Math.max(final, p.finalizeAfter);
    }
    w.advanceTo(final + 1000);
    const propose = async (x: typeof two) =>
      w.send(
        w.traders[1]!,
        derivedProposeParts(w.ctx, x.d, { market: await market(w, x.marketId), legs: await Promise.all(legs.map((id) => market(w, id))), now: w.now(), ttlMs: TTL }),
      );
    await propose(two);
    record(g, "Propose from 2 legs (anyone)", last());
    await propose(eight);
    record(g, "Propose from 8 legs (the most a combo takes)", last());
  });

  /** The event script as a reference script, an event of `kind` over `n` fresh markets, and a helper that resolves them. */
  async function eventWorld(kind: EventKind, n: number) {
    const w = await base.fork();
    const last = tap(w);
    await faucet(w, w.traders[0]!, 1_000_000_000n);
    const published = await w.send(w.deployer, publishEventRefParts(eventScripts(w.ctx), w.scripts.referenceVault.address));
    const [ref] = await w.em.fetchUTxOs(published.txHash, published.outputs.findIndex((o) => o.label === "ref:event"));
    const ev: EventScripts = eventScripts(w.ctx, ref!);
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push((await createMarket(w)).marketId);
    const made = createEventParts(w.ctx, ev, {
      seed: walletUtxos(w, w.creator).find((u) => u.output.amount.length === 1)!,
      settings: await w.config(),
      terms: { kind, markets: await Promise.all(ids.map((id) => market(w, id))), questionHash: questionHash(`event-${n}`), collateral: w.tusd, unit: UNIT, creator: w.creator.address },
      now: w.now(),
      ttlMs: TTL,
    });
    await w.send(w.creator, made);
    const vault = async () => (await getEvent(w.em, ev, made.eventId))!;
    const resolveAll = async (answers: ("Yes" | "No")[]) => {
      w.advanceTo((await market(w, ids[0]!)).datum.resolveAfter + 1000);
      let fin = 0;
      for (const [i, outcome] of answers.entries()) {
        const p = proposeResolutionParts(w.ctx, { market: await market(w, ids[i]!), outcome, auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL });
        await w.send(w.resolver, p);
        fin = Math.max(fin, p.finalizeAfter);
      }
      w.advanceTo(fin + 1000);
    };
    return { w, last, ev, ids, vault, resolveAll };
  }

  it("range events: each step fits one transaction with room to spare", async () => {
    const { w, last, ev, ids, vault, resolveAll } = await eventWorld("Ranges", 3);
    const t = w.traders[0]!;
    const g = "Range events (4 ranges over 3 linked markets)";
    record(g, "Create an event over 3 linked markets", last());
    await w.send(t, eventMintParts(w.ctx, ev, { event: await vault(), settings: (await w.config()).utxo, k: 5n, now: w.now(), ttlMs: TTL }));
    record(g, "Mint 5 sets (one token of each range per unit)", last());
    await w.send(t, eventBurnParts(w.ctx, ev, { event: await vault(), k: 2n, now: w.now(), ttlMs: TTL }));
    record(g, "Burn 2 complete sets (no market read)", last());
    await resolveAll(["Yes", "Yes", "No"]);
    let e = await vault();
    const markets = await linkedMarkets(w.em, w.scripts, e.datum);
    await w.send(t, eventRedeemParts(w.ctx, ev, { event: e, markets, burn: [0n, 0n, 3n, 0n], now: w.now(), ttlMs: TTL }));
    record(g, "Redeem the winning range (3 markets read)", last());
    e = await vault();
    await w.send(t, eventRedeemParts(w.ctx, ev, { event: e, markets, burn: [3n, 3n, 0n, 3n], now: w.now(), ttlMs: TTL }));
    record(g, "Burn the losing ranges (3 markets read)", last());
    e = await vault();
    w.advanceTo(e.datum.claimDeadline + 2000);
    await w.send(t, eventSweepParts(w.ctx, ev, { event: e, now: w.now() }));
    record(g, "Sweep the event after the claim deadline", last());
    expect(ids).toHaveLength(3);
  });

  it("the largest event: 8 options over 8 linked markets, Void, every outcome burnt", async () => {
    const { w, last, ev, vault, resolveAll } = await eventWorld("Options", 8);
    const t = w.traders[0]!;
    const g = "Largest event (8 options over 8 linked markets)";
    record(g, "Create an event over 8 linked markets", last());
    await w.send(t, eventMintParts(w.ctx, ev, { event: await vault(), settings: (await w.config()).utxo, k: 3n, now: w.now(), ttlMs: TTL }));
    record(g, "Mint 3 sets of 8 options", last());
    // No option answers Yes: the event is Void, and the redeem reads all 8 markets.
    await resolveAll(Array.from({ length: 8 }, () => "No" as const));
    const e = await vault();
    const burn = [3n, 2n, 3n, 2n, 3n, 2n, 3n, 1n];
    await w.send(t, eventRedeemParts(w.ctx, ev, { event: e, markets: await linkedMarkets(w.em, w.scripts, e.datum), burn, now: w.now(), ttlMs: TTL }));
    record(g, "Redeem unequal amounts of all 8 options on Void (8 markets read)", last());
  });

  it("scaling: a range event reading every linked market", async () => {
    for (const n of [2, 4, 7]) {
      const { w, last, ev, vault, resolveAll } = await eventWorld("Ranges", n);
      const t = w.traders[0]!;
      await w.send(t, eventMintParts(w.ctx, ev, { event: await vault(), settings: (await w.config()).utxo, k: 2n, now: w.now(), ttlMs: TTL }));
      await resolveAll(Array.from({ length: n }, (_, i) => (i < n - 1 ? "Yes" : "No")));
      const e = await vault();
      const burn = Array.from({ length: n + 1 }, (_, k) => (k === n - 1 ? 2n : 0n));
      await w.send(t, eventRedeemParts(w.ctx, ev, { event: e, markets: await linkedMarkets(w.em, w.scripts, e.datum), burn, now: w.now(), ttlMs: TTL }));
      record("Scaling", `Redeem an event of ${n + 1} ranges (${n} markets read)`, last());
    }
  });

  it("combo tickets: quote, take, settle by the legs or refund, cancel", async () => {
    const w = await base.fork();
    const last = tap(w);
    const g = "Combo tickets";
    const c = await comboWorld(w);
    const ids = await comboLegs(w, 3);
    const q = await comboQuote(w, c, ids, ["Yes", "No", "Yes"]);
    record(g, "Quote 3 legs (maker's stake locked)", last());
    await comboTake(w, c, q);
    record(g, "Take a 3-leg quote (reads 3 markets)", last());
    const t = (await listCombos(w.em, c)).find((x) => x.datum.taken !== null)!;
    const d = await w.fork();
    const dLast = tap(d);
    const e = await w.fork();
    const eLast = tap(e);
    const q2 = await comboQuote(e, c, [ids[0]!], ["No"]);
    await e.send(e.traders[0]!, cancelComboParts(e.ctx, c, { quotes: q2 }));
    record(g, "Cancel a quote (maker)", eLast());

    for (const [id, o] of [[ids[0]!, "Yes"], [ids[1]!, "No"], [ids[2]!, "Yes"]] as const) await comboPropose(w, id, o);
    w.advance(TTL + 61_000);
    await w.send(w.traders[2]!, settleComboParts(w.ctx, c, { ticket: t, markets: [...(await readLegs(w.em, w.scripts, t.datum)).values()], now: w.now(), ttlMs: TTL }));
    record(g, "Settle: every leg hit (reads 3 markets)", last());

    // On the fork, leg 2 misses: the maker is paid reading that market alone.
    await comboPropose(d, ids[1]!, "Yes");
    d.advance(TTL + 61_000);
    const s = settleComboParts(d.ctx, c, { ticket: t, markets: [...(await readLegs(d.em, d.scripts, t.datum)).values()], now: d.now(), ttlMs: TTL });
    expect(s.decision).toBe("MakerWins");
    await d.send(d.traders[2]!, s);
    record(g, "Settle early on a miss (reads 1 market)", dLast());


    const f = await base.fork();
    const fLast = tap(f);
    const fc = await comboWorld(f);
    const fIds = await comboLegs(f, 1);
    await comboTake(f, fc, await comboQuote(f, fc, fIds, ["Yes"]));
    const ft = (await listCombos(f.em, fc)).find((x) => x.datum.taken !== null)!;
    f.advanceTo(ft.datum.settleBy + 1000);
    await f.send(f.traders[2]!, expireComboParts(f.ctx, fc, { ticket: ft, now: f.now(), ttlMs: TTL }));
    record(g, "Refund after settle_by (reads no market)", fLast());
  });

  it("scaling: combo tickets with 8 legs", async () => {
    const w = await base.fork();
    const last = tap(w);
    const c = await comboWorld(w);
    const ids = await comboLegs(w, 8);
    const sidesOf = ids.map((_, i) => (i % 2 === 0 ? "Yes" : "No") as "Yes" | "No");
    await comboTake(w, c, await comboQuote(w, c, ids, sidesOf));
    record("Scaling", "Take an 8-leg combo quote (reads 8 markets)", last());
    const t = (await listCombos(w.em, c)).find((x) => x.datum.taken !== null)!;
    for (let i = 0; i < ids.length; i++) await comboPropose(w, ids[i]!, sidesOf[i]!);
    w.advance(TTL + 61_000);
    await w.send(w.traders[2]!, settleComboParts(w.ctx, c, { ticket: t, markets: [...(await readLegs(w.em, w.scripts, t.datum)).values()], now: w.now(), ttlMs: TTL }));
    record("Scaling", "Settle an 8-leg combo ticket, every leg hit (reads 8 markets)", last());
  });

  it("scaling: merging pools", async () => {
    for (const n of [2, 4, 8]) {
      const w = await base.fork();
      const last = tap(w);
      const t = w.traders[0]!;
      await faucet(w, t, 1_000_000_000n);
      const { marketId } = await createMarket(w);
      const settings = await w.config();
      for (let i = 0; i < n; i++) {
        const m = await market(w, marketId);
        // pools: [] opens a fresh pool each time.
        await w.send(t, mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: [], k: 1n, now: w.now(), ttlMs: TTL }));
      }
      const ps = await pools(w, marketId);
      expect(ps).toHaveLength(n);
      await w.send(t, mergePoolsParts(w.ctx, { market: await market(w, marketId), pools: ps, now: w.now(), ttlMs: TTL }));
      record("Scaling", `Merge ${n} pools into one`, last());
    }
  });

  it("scaling: one buy filling several asks", async () => {
    for (const n of [1, 3, 5]) {
      const w = await base.fork();
      const last = tap(w);
      const [mm, alice] = w.traders as [World["traders"][0], World["traders"][0]];
      for (const k of [mm, alice]) await faucet(w, k, 100_000_000n);
      const { marketId } = await createMarket(w, { unit: 1_000_000n });
      const md = (await market(w, marketId)).datum;
      const { yes } = sides(w, marketId);
      await mintSets(w, mm, marketId, BigInt(2 * n));
      await w.send(
        mm,
        Array.from({ length: n }, (_, i) =>
          placeOrderParts(w.ctx, {
            owner: keyCred(mm),
            offer: yes,
            amount: 2n,
            ask: w.tusd,
            price: { num: BigInt(600_000 + 10_000 * i), den: 1n },
            market: md,
            now: w.now(),
            label: `ask${i}`,
          }),
        ),
      );
      const settings = await w.config();
      const b = buyParts(w.ctx, {
        market: await market(w, marketId),
        side: "Yes",
        qty: BigInt(2 * n),
        orders: await orders(w, marketId),
        settings: settings.utxo,
        pools: await pools(w, marketId),
        now: w.now(),
        ttlMs: TTL,
      });
      expect(b.fills).toHaveLength(n);
      await w.send(alice, b);
      record("Scaling", `Buy ${2 * n} YES across ${n} ask${n === 1 ? "" : "s"}`, last());
    }
  });
});

// ------------------------------------------------------------------ combo helpers

/** The combo instance (settle window one minute) with its script published as a reference script. */
async function comboWorld(w: World): Promise<ComboScripts> {
  await faucet(w, w.traders[0]!, 500_000_000n);
  await faucet(w, w.traders[1]!, 500_000_000n);
  const c = comboScripts(w.ctx, { settleWindow: 60_000 });
  const built = await w.send(w.deployer, { window: {}, parts: [output({ label: "ref:combo", address: w.deployer.address, value: {}, scriptRef: c.script })] });
  const ref = w.em.utxos({ address: w.deployer.address }).find((u) => u.input.txHash === built.txHash && u.output.scriptRef)!;
  return comboScripts(w.ctx, c.params, ref);
}

async function comboLegs(w: World, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const cfg = (await w.config()).datum.current;
    const terms = marketTimeline(cfg, w.now(), { ttlMs: TTL, tradingMs: 120_000, resolutionMs: 600_000, claimMs: 600_000 });
    ids.push((await createMarket(w, { terms })).marketId);
  }
  return ids;
}

async function comboQuote(w: World, c: ComboScripts, ids: string[], sides: ("Yes" | "No")[], opts: { takeUntil?: number; settleBy?: number } = {}): Promise<ComboUtxo> {
  const legs = await Promise.all(ids.map(async (id, i) => ({ market: await market(w, id), side: sides[i]! })));
  const a = quoteComboParts(w.ctx, c, {
    maker: w.traders[0]!.address,
    legs,
    stake: w.tusd,
    makerStake: 50_000_000n,
    takerStake: 10_000_000n,
    now: w.now(),
    ...opts,
  });
  const built = await w.send(w.traders[0]!, a);
  return (await listCombos(w.em, c)).find((x) => x.utxo.input.txHash === built.txHash)!;
}

async function comboTake(w: World, c: ComboScripts, q: ComboUtxo): Promise<void> {
  const markets = [...(await readLegs(w.em, w.scripts, q.datum)).values()];
  await w.send(w.traders[1]!, takeComboParts(w.ctx, c, { quote: q, markets, taker: w.traders[1]!.address, now: w.now(), ttlMs: TTL }));
}

async function comboPropose(w: World, id: string, outcome: "Yes" | "No"): Promise<void> {
  const m = await market(w, id);
  w.advanceTo(m.datum.resolveAfter + 1000);
  await w.send(w.resolver, proposeResolutionParts(w.ctx, { market: m, outcome, auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL }));
}

afterAll(() => {
  if (process.env.VERDICT_BUDGET_REPORT !== "1" || rows.length === 0) return;
  const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
  const path = join(root, "reports/budget.json");
  mkdirSync(dirname(path), { recursive: true });
  const report = { source: "off-chain/src/verdict/budget.test.ts", limits, rows };
  writeFileSync(path, JSON.stringify(report, null, 2) + "\n");
});
