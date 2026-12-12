// Combo tickets (`combo`) on the TxEmulator. A maker quotes three legs at 5
// to 1 in tUSD; a taker takes the whole quote, signing alone; the legs
// resolve, and a third party settles: every leg hit pays the taker, a miss
// pays the maker as soon as it is final, a Void or timed-out leg refunds both
// (or, with DropLeg, leaves the others to decide), and a ticket nobody
// settles is refunded after settle_by. The must-reject cases try to take a
// stale quote, forge a leg, rewrite a ticket, take two quotes into one
// ticket, cancel a taken ticket, settle early or to the wrong side or
// address, pay two tickets with one payment, and refund early.

import { deserializeTx } from "@meshsdk/core-cst";
import { output, type OutputPart, referenceInput, spend, type UTxO } from "@meshsdk/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { writeAttackReport } from "./attacks.testkit.js";
import { comboDatumToData, comboPaidToData, comboSpendToData, marketDatumToData, plutusAddressFromBech32, plutusAddressToBech32 } from "./codec.js";
import {
  comboLabel,
  comboOutlook,
  type ComboScripts,
  comboScripts,
  comboShares,
  type ComboUtxo,
  cancelComboParts,
  expireComboParts,
  impliedChance,
  listCombos,
  ratioText,
  payLabel,
  quoteComboParts,
  readLegs,
  settleByRange,
  settleComboParts,
  takeComboParts,
  ticketLabel,
} from "./combo.js";
import { type Key, setupWorld, type World } from "./emulator.testkit.js";
import { flat, swap } from "./mutate.testkit.js";
import { type Action, arbitrateParts, authParts, marketTimeline, proposeResolutionParts, vetoParts } from "./parts.js";
import { assetUnit, type MarketUtxo, quantityOf } from "./readers.js";
import { createMarket, faucet, guardians, market, TTL, tusdOf, walletUtxos } from "./scenario.testkit.js";
import type { ComboDatum, ComboLeg, ComboParty, Outcome } from "./types.js";

const WINDOW = 60_000;
const MAKER_STAKE = 50_000_000n;
const TAKER_STAKE = 10_000_000n;
const POT = MAKER_STAKE + TAKER_STAKE;

type ComboWorld = World & { combo: ComboScripts };

describe("combo tickets on the TxEmulator", () => {
  let base: ComboWorld;

  beforeAll(async () => {
    const w = await setupWorld();
    for (const k of w.traders) await faucet(w, k, 500_000_000n);
    base = Object.assign(w, { combo: comboScripts(w.ctx, { settleWindow: WINDOW }) });
  }, 120_000);

  const fork = async (): Promise<ComboWorld> => Object.assign(await base.fork(), { combo: base.combo });
  const lovelaceOf = (w: World, k: Key) => walletUtxos(w, k).reduce((s, u) => s + quantityOf(u, "lovelace"), 0n);
  const parties = (w: World) => ({ maker: w.traders[0]!, taker: w.traders[1]!, settler: w.traders[2]! });

  /** `n` markets, each resolvable for 10 minutes and claimable for 10 more. */
  async function legs(w: ComboWorld, n = 3): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const cfg = (await w.config()).datum.current;
      const terms = marketTimeline(cfg, w.now(), { ttlMs: TTL, tradingMs: 120_000, resolutionMs: 600_000, claimMs: 600_000 });
      ids.push((await createMarket(w, { terms })).marketId);
    }
    return ids;
  }

  const sent = async (w: ComboWorld, txHash: string): Promise<ComboUtxo> => {
    const c = (await listCombos(w.em, w.combo)).find((x) => x.utxo.input.txHash === txHash);
    if (!c) throw new Error(`no combo from ${txHash}`);
    return c;
  };

  async function quoteAction(w: ComboWorld, ids: string[], sides: ComboLeg["side"][], opts: Partial<Parameters<typeof quoteComboParts>[2]> = {}) {
    return quoteComboParts(w.ctx, w.combo, {
      maker: parties(w).maker.address,
      legs: await Promise.all(ids.map(async (id, i) => ({ market: await market(w, id), side: sides[i]! }))),
      stake: w.tusd,
      makerStake: MAKER_STAKE,
      takerStake: TAKER_STAKE,
      now: w.now(),
      ...opts,
    });
  }

  async function quote(w: ComboWorld, ids: string[], sides: ComboLeg["side"][], opts: Partial<Parameters<typeof quoteComboParts>[2]> = {}): Promise<ComboUtxo> {
    const built = await w.send(parties(w).maker, await quoteAction(w, ids, sides, opts));
    return sent(w, built.txHash);
  }

  const legMarkets = async (w: ComboWorld, d: ComboDatum): Promise<MarketUtxo[]> => [...(await readLegs(w.em, w.scripts, d)).values()];

  async function take(w: ComboWorld, q: ComboUtxo, by: Key = parties(w).taker): Promise<ComboUtxo> {
    const built = await w.send(by, takeComboParts(w.ctx, w.combo, { quote: q, markets: await legMarkets(w, q.datum), taker: by.address, now: w.now(), ttlMs: TTL }));
    return sent(w, built.txHash);
  }

  async function propose(w: ComboWorld, id: string, outcome: Outcome): Promise<number> {
    const m = await market(w, id);
    w.advanceTo(m.datum.resolveAfter + 1000);
    const p = proposeResolutionParts(w.ctx, { market: m, outcome, auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL });
    await w.send(w.resolver, p);
    return p.finalizeAfter;
  }

  async function settle(w: ComboWorld, t: ComboUtxo, by: Key = parties(w).settler) {
    const a = settleComboParts(w.ctx, w.combo, { ticket: t, markets: await legMarkets(w, t.datum), now: w.now(), ttlMs: TTL });
    const built = await w.send(by, a);
    return { ...a, built };
  }

  /** A settlement of `t` as `decision`, reading `refs`, with no checks: for the must-reject cases. */
  function settleAs(w: ComboWorld, t: ComboUtxo, decision: "MakerWins" | "TakerWins" | "Refund", refs: UTxO[], window: Action["window"]): Action {
    const s = comboShares(decision, t.datum.makerStake, t.datum.takerStake);
    const labels = { maker: payLabel(t.utxo, "Maker"), taker: payLabel(t.utxo, "Taker") };
    return {
      window,
      parts: [
        spend.plutus({
          utxo: t.utxo,
          script: w.combo.script,
          redeemer: { data: (tx) => comboSpendToData({ kind: "Settle", makerIx: tx.output(labels.maker), takerIx: tx.output(labels.taker) }) },
          datum: "inline",
          label: comboLabel(t.utxo),
        }),
        ...refs.map((utxo) => referenceInput({ utxo })),
        pay(w, t, "Maker", t.datum.maker, s.maker),
        pay(w, t, "Taker", t.datum.taken!.taker, s.taker),
      ],
    };
  }

  function pay(w: ComboWorld, t: ComboUtxo, party: ComboParty, to: ComboDatum["maker"], amount: bigint, tagged: { txHash: string; outputIndex: number } = t.utxo.input): OutputPart {
    return output({
      label: payLabel(t.utxo, party),
      address: plutusAddressToBech32(to, w.ctx.scripts.params.networkId),
      value: { lovelace: t.datum.deposit, ...(amount > 0n ? { [assetUnit(t.datum.stake)]: amount } : {}) },
      datum: { type: "inline", data: comboPaidToData(tagged, party) },
    });
  }

  /** A take of `q` with no checks: the ticket as `ticket` says, reading `refs`. */
  function rawTake(w: ComboWorld, q: UTxO, ticket: ComboDatum, refs: UTxO[], window: Action["window"]): Action {
    const label = ticketLabel(q);
    return {
      window,
      parts: [
        spend.plutus({
          utxo: q,
          script: w.combo.script,
          redeemer: { data: (tx) => comboSpendToData({ kind: "Take", outIx: tx.output(label), taker: ticket.taken!.taker }) },
          datum: "inline",
          label: comboLabel(q),
        }),
        ...refs.map((utxo) => referenceInput({ utxo })),
        output({
          label,
          address: w.combo.address,
          value: { lovelace: 2n * ticket.deposit, [assetUnit(ticket.stake)]: ticket.makerStake + ticket.takerStake },
          datum: { type: "inline", data: comboDatumToData(ticket) },
        }),
      ],
    };
  }

  /** A UTxO at the outcome address carrying `md` but not its beacon: anyone can make one. */
  async function lookalike(w: ComboWorld, by: Key, md: MarketUtxo["datum"]): Promise<UTxO> {
    const built = await w.send(by, {
      window: {},
      parts: [output({ address: w.scripts.outcome.address, value: { lovelace: 3_000_000n }, datum: { type: "inline", data: marketDatumToData(md) } })],
    });
    return w.em.utxos({ address: w.scripts.outcome.address }).find((u) => u.input.txHash === built.txHash)!;
  }

  // -------------------------------------------------------------- lifecycle

  it("every leg ends on its side: a third party settles, the taker is paid the pot and both deposits go back", async () => {
    const w = await fork();
    const { maker, taker, settler } = parties(w);
    const ids = await legs(w);
    const q = await quote(w, ids, ["Yes", "Yes", "No"]);
    expect(q.datum).toMatchObject({ makerStake: MAKER_STAKE, takerStake: TAKER_STAKE, onVoid: "RefundAll", taken: null });
    expect(ratioText(q.datum)).toBe("5 to 1");
    expect(impliedChance(q.datum)).toBeCloseTo(16.6667, 3);
    const mds = await Promise.all(ids.map(async (id) => (await market(w, id)).datum));
    expect(q.datum.settleBy).toBe(settleByRange(w.combo, mds)!.latest);
    expect(q.datum.takeUntil).toBe(Math.min(...mds.map((m) => m.cutoff)));

    const [makerTusd, takerTusd] = [tusdOf(w, maker), tusdOf(w, taker)];
    const takeTx = takeComboParts(w.ctx, w.combo, { quote: q, markets: await legMarkets(w, q.datum), taker: taker.address, now: w.now(), ttlMs: TTL });
    const built = await w.send(taker, takeTx);
    // One signature: the taker's own inputs. The maker is not asked.
    expect(deserializeTx(built.tx).body().requiredSigners()).toBeUndefined();
    const t = await sent(w, built.txHash);
    expect(t.datum.taken).toEqual({ taker: plutusAddressFromBech32(taker.address), quote: q.utxo.input });
    expect(takerTusd - tusdOf(w, taker)).toBe(TAKER_STAKE);

    await propose(w, ids[0]!, "Yes");
    await propose(w, ids[1]!, "Yes");
    // The resolver gets leg 3 wrong; the guardian vetoes and decides No.
    await propose(w, ids[2]!, "Yes");
    const m3 = await market(w, ids[2]!);
    await w.send(w.guardians[0]!, vetoParts(w.ctx, { market: m3, auth: guardians(w), now: w.now(), ttlMs: TTL }), w.guardians.slice(0, 2));
    await w.send(w.guardians[0]!, arbitrateParts(w.ctx, { market: await market(w, ids[2]!), outcome: "No", auth: guardians(w), now: w.now(), ttlMs: TTL }), w.guardians.slice(0, 2));
    // Legs 1 and 2 are still in their challenge windows.
    expect(() => settleComboParts(w.ctx, w.combo, { ticket: t, markets: [], now: w.now() })).toThrow(/do not decide/);
    w.advance(TTL + 61_000);

    const [makerAda, takerAda] = [lovelaceOf(w, maker), lovelaceOf(w, taker)];
    const s = await settle(w, t, settler);
    expect(s.decision).toBe("TakerWins");
    expect(tusdOf(w, taker) - takerTusd).toBe(MAKER_STAKE);
    expect(tusdOf(w, maker)).toBe(makerTusd);
    expect(lovelaceOf(w, maker) - makerAda).toBe(q.datum.deposit);
    expect(lovelaceOf(w, taker) - takerAda).toBe(q.datum.deposit);
    expect(await listCombos(w.em, w.combo)).toEqual([]);
  });

  it("a leg misses: the maker is paid the pot as soon as that leg is final, reading only it", async () => {
    const w = await fork();
    const { maker } = parties(w);
    const ids = await legs(w);
    const t = await take(w, await quote(w, ids, ["Yes", "Yes", "Yes"]));
    const makerTusd = tusdOf(w, maker);
    const f = await propose(w, ids[1]!, "No");
    w.advanceTo(f + 1000);
    // Legs 1 and 3 are Open, long before their timeouts.
    const o = comboOutlook(t.datum, new Map((await legMarkets(w, t.datum)).map((m) => [m.datum.marketId, m.datum])), w.now());
    expect(o).toMatchObject({ results: ["Unknown", "Miss", "Unknown"], decision: "MakerWins", read: [ids[1]], action: "settle" });
    const s = await settle(w, t);
    expect(s.decision).toBe("MakerWins");
    expect(flat(s).filter((p) => p.kind === "referenceInput")).toHaveLength(1);
    expect(tusdOf(w, maker) - makerTusd).toBe(POT);
  });

  it("a Void leg refunds both stakes; with DropLeg a timed-out leg is left out and the others decide", async () => {
    const w = await fork();
    const { maker, taker } = parties(w);
    const ids = await legs(w);
    const refund = await take(w, await quote(w, ids, ["Yes", "No", "Yes"], { label: "refundAll" }));
    const drop = await take(w, await quote(w, ids, ["Yes", "No", "Yes"], { onVoid: "DropLeg", label: "dropLeg" }));
    await propose(w, ids[0]!, "Yes");
    const f = await propose(w, ids[2]!, "Yes");
    // Leg 2 gets no proposal before its timeout: it reads as Void, as the pool pays it.
    w.advanceTo(Math.max(f, (await market(w, ids[1]!)).datum.resolutionTimeout) + 1000);
    const [makerTusd, takerTusd] = [tusdOf(w, maker), tusdOf(w, taker)];
    expect((await settle(w, refund)).decision).toBe("Refund");
    expect(tusdOf(w, maker) - makerTusd).toBe(MAKER_STAKE);
    expect(tusdOf(w, taker) - takerTusd).toBe(TAKER_STAKE);
    expect((await settle(w, drop)).decision).toBe("TakerWins");
    expect(tusdOf(w, taker) - takerTusd).toBe(TAKER_STAKE + POT);
  });

  it("one transaction settles two tickets: each payment names its own ticket", async () => {
    const w = await fork();
    const { taker } = parties(w);
    const ids = await legs(w, 1);
    const a = await take(w, await quote(w, ids, ["No"]));
    const b = await take(w, await quote(w, ids, ["No"]));
    const f = await propose(w, ids[0]!, "No");
    w.advanceTo(f + 1000);
    const markets = await legMarkets(w, a.datum);
    const takerTusd = tusdOf(w, taker);
    await w.send(parties(w).settler, [
      settleComboParts(w.ctx, w.combo, { ticket: a, markets, now: w.now(), ttlMs: TTL }),
      settleComboParts(w.ctx, w.combo, { ticket: b, markets, now: w.now(), ttlMs: TTL }),
    ]);
    expect(tusdOf(w, taker) - takerTusd).toBe(2n * POT);
  });

  it("nobody settles in time: after settle_by anyone returns both stakes and deposits, and the legs no longer decide", async () => {
    const w = await fork();
    const { maker, taker, settler } = parties(w);
    const ids = await legs(w, 1);
    const t = await take(w, await quote(w, ids, ["Yes"]));
    expect(() => expireComboParts(w.ctx, w.combo, { ticket: t, now: w.now() })).toThrow(/Not valid yet/);
    const f = await propose(w, ids[0]!, "Yes");
    w.advanceTo(Math.max(f, t.datum.settleBy) + 1000);
    const markets = await legMarkets(w, t.datum);
    expect(() => settleComboParts(w.ctx, w.combo, { ticket: t, markets, now: w.now() })).toThrow(/expire/);
    const [makerTusd, takerTusd] = [tusdOf(w, maker), tusdOf(w, taker)];
    await w.send(settler, expireComboParts(w.ctx, w.combo, { ticket: t, now: w.now(), ttlMs: TTL }));
    expect(tusdOf(w, maker) - makerTusd).toBe(MAKER_STAKE);
    expect(tusdOf(w, taker) - takerTusd).toBe(TAKER_STAKE);
    expect(await listCombos(w.em, w.combo)).toEqual([]);
  });

  it("the maker cancels a quote nobody took; a quote past take_until cannot be taken", async () => {
    const w = await fork();
    const { maker } = parties(w);
    const ids = await legs(w, 2);
    const q = await quote(w, ids, ["Yes", "No"]);
    const stale = await quote(w, ids, ["Yes", "No"], { takeUntil: w.now() + 10_000, label: "stale" });
    w.advance(20_000);
    expect(() => takeComboParts(w.ctx, w.combo, { quote: stale, markets: [], taker: parties(w).taker.address, now: w.now() })).toThrow(/stopped being takeable/);
    const tusd = tusdOf(w, maker);
    await w.send(maker, cancelComboParts(w.ctx, w.combo, { quotes: [q, stale] }));
    expect(tusdOf(w, maker) - tusd).toBe(2n * MAKER_STAKE);
    expect(await listCombos(w.em, w.combo)).toEqual([]);
  });

  it("refuses terms a take would refuse, and legs that leave no time to settle", async () => {
    const w = await fork();
    const ids = await legs(w, 2);
    await expect(quoteAction(w, [ids[0]!, ids[0]!], ["Yes", "No"])).rejects.toThrow(/appears twice/);
    await expect(quoteAction(w, ids, ["Yes", "No"], { stake: { policy: "", name: "" } })).rejects.toThrow(/native asset/);
    await expect(quoteAction(w, ids, ["Yes", "No"], { takerStake: 0n })).rejects.toThrow(/positive/);
    const mds = await Promise.all(ids.map(async (id) => (await market(w, id)).datum));
    const r = settleByRange(w.combo, mds)!;
    await expect(quoteAction(w, ids, ["Yes", "No"], { settleBy: r.earliest - 1 })).rejects.toThrow(/settle window/);
    await expect(quoteAction(w, ids, ["Yes", "No"], { settleBy: r.latest + 1 })).rejects.toThrow(/claim deadline/);
    await expect(quoteAction(w, ids, ["Yes", "No"], { deposit: 1_000_000n })).rejects.toThrow(/deposit must be at least/);
    const narrow = comboScripts(w.ctx, { settleWindow: 10 * 60_000 + 1 });
    expect(settleByRange(narrow, mds)).toBeNull();
  });

  // -------------------------------------------------------------- must-reject

  it("A47 (CB3): taking a quote after its take_until is rejected", async () => {
    const w = await fork();
    const ids = await legs(w, 1);
    const q = await quote(w, ids, ["Yes"], { takeUntil: w.now() + 30_000 });
    const a = takeComboParts(w.ctx, w.combo, { quote: q, markets: await legMarkets(w, q.datum), taker: parties(w).taker.address, now: w.now(), ttlMs: TTL });
    const late = { ...a, window: { until: q.datum.takeUntil + 20_000 } };
    expect((await w.reject(parties(w).taker, late)).map((f) => f.label)).toContain(comboLabel(q.utxo));
  });

  it("A48 (CB4): taking a quote with a forged leg, or a leg no longer open, is rejected", async () => {
    const w = await fork();
    const { taker } = parties(w);
    const ids = await legs(w, 2);
    // Takeable after the legs' cutoffs, so a leg can be proposed while the quote is still out.
    const q = await quote(w, ids, ["Yes", "Yes"], { takeUntil: w.now() + 400_000 });
    const [m1, m2] = await legMarkets(w, q.datum);
    const fake = { utxo: await lookalike(w, taker, m2!.datum), datum: m2!.datum };
    const forged = takeComboParts(w.ctx, w.combo, { quote: q, markets: [m1!, fake], taker: taker.address, now: w.now(), ttlMs: TTL });
    expect((await w.reject(taker, forged, "CB4: a look-alike market without its beacon stands in for a leg")).map((f) => f.label)).toContain(comboLabel(q.utxo));

    await propose(w, ids[0]!, "Yes");
    expect(w.now()).toBeLessThan(q.datum.takeUntil);
    const proposed = await market(w, ids[0]!);
    expect(() => takeComboParts(w.ctx, w.combo, { quote: q, markets: [proposed, m2!], taker: taker.address, now: w.now() })).toThrow(/no longer open/);
    // Passed in as if it were still Open: the chain reads the market as it is.
    const asOpen = { ...proposed, datum: { ...proposed.datum, status: { kind: "Open" as const } } };
    const stale = takeComboParts(w.ctx, w.combo, { quote: q, markets: [asOpen, m2!], taker: taker.address, now: w.now(), ttlMs: TTL });
    expect((await w.reject(taker, stale, "CB4: a leg already proposed")).map((f) => f.label)).toContain(comboLabel(q.utxo));
  });

  it("A49 (CB5): a take that rewrites the maker, the stakes or the taker's stake in the ticket is rejected", async () => {
    const w = await fork();
    const { taker } = parties(w);
    const ids = await legs(w, 1);
    const q = await quote(w, ids, ["No"]);
    const a = takeComboParts(w.ctx, w.combo, { quote: q, markets: await legMarkets(w, q.datum), taker: taker.address, now: w.now(), ttlMs: TTL });
    const label = ticketLabel(q.utxo);
    const ticket = a.ticket;
    const out = (d: ComboDatum, stake: bigint) =>
      output({ label, address: w.combo.address, value: { lovelace: 2n * d.deposit, [assetUnit(d.stake)]: stake }, datum: { type: "inline", data: comboDatumToData(d) } });
    const hijack = { ...ticket, maker: plutusAddressFromBech32(taker.address) };
    const swapped = { ...ticket, makerStake: TAKER_STAKE, takerStake: MAKER_STAKE };
    for (const [note, part] of [
      ["CB5: the ticket names the taker as maker", out(hijack, POT)],
      ["CB5: the ticket swaps the stakes", out(swapped, POT)],
      ["CB5: the ticket is short of the taker's stake", out(ticket, MAKER_STAKE)],
    ] as const) {
      expect((await w.reject(taker, swap(a, label, [part]), note)).map((f) => f.label)).toContain(comboLabel(q.utxo));
    }
    // The same output, written as the quote says, is accepted.
    await w.send(taker, swap(a, label, [out(ticket, POT)]));
  });

  it("A50 (CB5, I11): two quotes taken into one ticket are rejected", async () => {
    const w = await fork();
    const { maker, taker } = parties(w);
    const ids = await legs(w, 1);
    const one = await quoteAction(w, ids, ["Yes"], { label: "one" });
    const two = await quoteAction(w, ids, ["Yes"], { label: "two" });
    const built = await w.send(maker, [one, two]);
    const [qa, qb] = (await listCombos(w.em, w.combo)).filter((c) => c.utxo.input.txHash === built.txHash);
    expect(qa!.datum).toEqual(qb!.datum);
    const a = takeComboParts(w.ctx, w.combo, { quote: qa!, markets: await legMarkets(w, qa!.datum), taker: taker.address, now: w.now(), ttlMs: TTL });
    const label = ticketLabel(qa!.utxo);
    const second = spend.plutus({
      utxo: qb!.utxo,
      script: w.combo.script,
      redeemer: { data: (tx) => comboSpendToData({ kind: "Take", outIx: tx.output(label), taker: plutusAddressFromBech32(taker.address) }) },
      datum: "inline",
      label: comboLabel(qb!.utxo),
    });
    const failures = await w.reject(taker, { ...a, parts: [...a.parts, second] });
    expect(failures.map((f) => f.label)).toEqual([comboLabel(qb!.utxo)]);
  });

  it("A51 (CB4): taking a quote whose settle_by leaves less than the settle window after a leg is final is rejected", async () => {
    const w = await fork();
    const { maker, taker } = parties(w);
    const ids = await legs(w, 1);
    const md = (await market(w, ids[0]!)).datum;
    const a = await quoteAction(w, ids, ["Yes"]);
    // The maker writes a settle_by that would open the refund before the leg is surely final.
    const early: ComboDatum = { ...a.datum, settleBy: md.resolutionTimeout + 2 * md.challengeWindow + WINDOW - 1 };
    const q = output({ label: "comboQuote", address: w.combo.address, value: { lovelace: early.deposit, [assetUnit(early.stake)]: MAKER_STAKE }, datum: { type: "inline", data: comboDatumToData(early) } });
    const built = await w.send(maker, swap(a, "comboQuote", [q]));
    const quoteUtxo = w.em.utxos({ address: w.combo.address }).find((u) => u.input.txHash === built.txHash)!;
    const ticket: ComboDatum = { ...early, taken: { taker: plutusAddressFromBech32(taker.address), quote: quoteUtxo.input } };
    const bad = rawTake(w, quoteUtxo, ticket, [(await market(w, ids[0]!)).utxo], { until: w.now() + TTL });
    expect((await w.reject(taker, bad)).map((f) => f.label)).toContain(comboLabel(quoteUtxo));
    // The same hand-built take of a quote with the default settle_by is accepted.
    const ok = await quote(w, ids, ["Yes"]);
    const okTicket: ComboDatum = { ...ok.datum, taken: { taker: plutusAddressFromBech32(taker.address), quote: ok.utxo.input } };
    await w.send(taker, rawTake(w, ok.utxo, okTicket, [(await market(w, ids[0]!)).utxo], { until: w.now() + TTL }));
  });

  it("A52 (CB6): cancelling a ticket after it was taken is rejected", async () => {
    const w = await fork();
    const { maker } = parties(w);
    const ids = await legs(w, 1);
    const t = await take(w, await quote(w, ids, ["Yes"]));
    expect(() => cancelComboParts(w.ctx, w.combo, { quotes: t })).toThrow(/was taken/);
    const cancel: Action = {
      window: {},
      parts: [
        spend.plutus({ utxo: t.utxo, script: w.combo.script, redeemer: { data: comboSpendToData({ kind: "Cancel" }) }, datum: "inline", label: comboLabel(t.utxo) }),
        authParts(w.ctx, { kind: "key", keyHash: maker.pkh }),
      ],
    };
    expect((await w.reject(maker, cancel)).map((f) => f.label)).toContain(comboLabel(t.utxo));
  });

  it("A53 (CB8, CB9): settling before the legs are final is rejected", async () => {
    const w = await fork();
    const ids = await legs(w, 2);
    const t = await take(w, await quote(w, ids, ["Yes", "Yes"]));
    await propose(w, ids[0]!, "Yes");
    await propose(w, ids[1]!, "Yes");
    // Both proposals are still in their challenge windows.
    const refs = (await legMarkets(w, t.datum)).map((m) => m.utxo);
    const early = settleAs(w, t, "TakerWins", refs, { from: w.now() - 1000, until: w.now() + TTL });
    expect((await w.reject(parties(w).settler, early, "CB9: both legs in their challenge windows")).map((f) => f.label)).toContain(comboLabel(t.utxo));
    // Without a lower bound no proposal is final at all.
    const unbounded = settleAs(w, t, "TakerWins", refs, { until: w.now() + TTL });
    expect((await w.reject(parties(w).settler, unbounded, "CB8: no lower bound")).map((f) => f.label)).toContain(comboLabel(t.utxo));
    // Once both challenge windows are over, the same settlement is accepted.
    w.advance(TTL + 61_000);
    const later = (await legMarkets(w, t.datum)).map((m) => m.utxo);
    await w.send(parties(w).settler, settleAs(w, t, "TakerWins", later, { from: w.now() - 1000, until: w.now() + TTL }));
  });

  it("A54 (CB9, CB10): paying the pot to the wrong side is rejected", async () => {
    const w = await fork();
    const ids = await legs(w, 2);
    const t = await take(w, await quote(w, ids, ["Yes", "Yes"]));
    await propose(w, ids[0]!, "Yes");
    const f = await propose(w, ids[1]!, "No");
    w.advanceTo(f + 1000);
    const refs = (await legMarkets(w, t.datum)).map((m) => m.utxo);
    const window = { from: w.now() - 1000, until: w.now() + TTL };
    expect((await w.reject(parties(w).settler, settleAs(w, t, "TakerWins", refs, window), "CB9: a leg missed, the pot paid to the taker")).map((x) => x.label)).toContain(comboLabel(t.utxo));
    expect((await w.reject(parties(w).settler, settleAs(w, t, "Refund", refs, window), "CB9: a leg missed, both stakes refunded")).map((x) => x.label)).toContain(comboLabel(t.utxo));
    await w.send(parties(w).settler, settleAs(w, t, "MakerWins", refs, window));
  });

  it("A55 (CB8): settling on a forged leg result is rejected", async () => {
    const w = await fork();
    const { settler } = parties(w);
    const ids = await legs(w, 2);
    const t = await take(w, await quote(w, ids, ["Yes", "Yes"]));
    const f = await propose(w, ids[0]!, "Yes");
    w.advanceTo(f + 1000);
    // Leg 2 is still Open; a look-alike without its beacon claims it was decided Yes.
    const [m1, m2] = await Promise.all(ids.map((id) => market(w, id)));
    const fake = await lookalike(w, settler, { ...m2!.datum, status: { kind: "Decided", outcome: "Yes" } });
    const forged = settleAs(w, t, "TakerWins", [m1!.utxo, fake], { from: w.now() - 1000, until: w.now() + TTL });
    expect((await w.reject(settler, forged)).map((x) => x.label)).toContain(comboLabel(t.utxo));
  });

  it("A56 (CB10, I11): two tickets settled with one pair of payments are rejected", async () => {
    const w = await fork();
    const { maker, taker, settler } = parties(w);
    const ids = await legs(w, 1);
    const built = await w.send(maker, [await quoteAction(w, ids, ["Yes"], { label: "one" }), await quoteAction(w, ids, ["Yes"], { label: "two" })]);
    const [qa, qb] = (await listCombos(w.em, w.combo)).filter((c) => c.utxo.input.txHash === built.txHash);
    const ta = await take(w, qa!, taker);
    const tb = await take(w, qb!, taker);
    const f = await propose(w, ids[0]!, "Yes");
    w.advanceTo(f + 1000);
    const a = settleComboParts(w.ctx, w.combo, { ticket: ta, markets: await legMarkets(w, ta.datum), now: w.now(), ttlMs: TTL });
    const labels = { maker: payLabel(ta.utxo, "Maker"), taker: payLabel(ta.utxo, "Taker") };
    const second = spend.plutus({
      utxo: tb.utxo,
      script: w.combo.script,
      redeemer: { data: (tx) => comboSpendToData({ kind: "Settle", makerIx: tx.output(labels.maker), takerIx: tx.output(labels.taker) }) },
      datum: "inline",
      label: comboLabel(tb.utxo),
    });
    const failures = await w.reject(settler, { ...a, parts: [...a.parts, second] });
    expect(failures.map((x) => x.label)).toEqual([comboLabel(tb.utxo)]);
  });

  it("A57 (CB10): paying the winnings to another address than the ticket's is rejected", async () => {
    const w = await fork();
    const { settler } = parties(w);
    const ids = await legs(w, 1);
    const t = await take(w, await quote(w, ids, ["Yes"]));
    const f = await propose(w, ids[0]!, "Yes");
    w.advanceTo(f + 1000);
    const a = settleComboParts(w.ctx, w.combo, { ticket: t, markets: await legMarkets(w, t.datum), now: w.now(), ttlMs: TTL });
    expect(a.decision).toBe("TakerWins");
    const toSettler = pay(w, t, "Taker", plutusAddressFromBech32(settler.address), POT);
    expect((await w.reject(settler, swap(a, payLabel(t.utxo, "Taker"), [toSettler]))).map((x) => x.label)).toContain(comboLabel(t.utxo));
    const toTaker = pay(w, t, "Taker", t.datum.taken!.taker, POT);
    await w.send(settler, swap(a, payLabel(t.utxo, "Taker"), [toTaker]));
  });

  it("A58 (CB7, CB11): refunding before settle_by, or settling after it, is rejected", async () => {
    const w = await fork();
    const { settler } = parties(w);
    const ids = await legs(w, 1);
    const t = await take(w, await quote(w, ids, ["Yes"]));
    const f = await propose(w, ids[0]!, "No");
    w.advanceTo(f + 1000);
    // The legs decide for the maker; the taker would rather have its stake back.
    const refund = expireComboParts(w.ctx, w.combo, { ticket: t, now: t.datum.settleBy + 1000, ttlMs: TTL });
    const early = { ...refund, window: { from: w.now() - 1000, until: w.now() + TTL } };
    expect((await w.reject(settler, early, "CB11: a refund before settle_by")).map((x) => x.label)).toContain(comboLabel(t.utxo));
    const settle = settleComboParts(w.ctx, w.combo, { ticket: t, markets: await legMarkets(w, t.datum), now: w.now(), ttlMs: TTL });
    const late = { ...settle, window: { from: settle.window.from, until: t.datum.settleBy + 60_000 } };
    expect((await w.reject(settler, late, "CB7: a settlement whose window runs past settle_by")).map((x) => x.label)).toContain(comboLabel(t.utxo));
    await w.send(settler, settle);
  });

  afterAll(() => writeAttackReport("combo", "off-chain/src/verdict/combo.test.ts"));
});
