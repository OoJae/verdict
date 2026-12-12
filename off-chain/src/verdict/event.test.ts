// Range events (`event`) on the TxEmulator: an event split into ranges over
// three threshold markets, or into options over three option markets, from
// creation through minting, burning sets, resolution of the linked markets,
// redemption and the sweep; then the must-reject rows A70-A81 of
// spec/verdict.md Appendix A, each a mutation of a transaction the same test
// shows is accepted.

import {
  guard,
  mint,
  type NativeScript,
  output,
  type PlutusScript,
  referenceInput,
  resolveNativeScriptHash,
  spend,
  type TxPart,
  type UTxO,
} from "@meshsdk/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { writeAttackReport } from "./attacks.testkit.js";
import { decodeTag, marketDatumToData, plutusAddressToBech32, tagToData } from "./codec.js";
import { setupWorld, type Key, type World } from "./emulator.testkit.js";
import {
  adaUsdRangeQuestion,
  checkThresholds,
  createEventParts,
  eventBurnParts,
  type EventDatum,
  eventDatumToData,
  type EventKind,
  eventMintParts,
  eventMintToData,
  eventPayout,
  eventPhaseOf,
  eventPositionsOf,
  eventPureBurnParts,
  eventRedeemParts,
  eventResultAt,
  type EventScripts,
  eventScripts,
  eventSpendToData,
  eventSweepParts,
  type EventUtxo,
  getEvent,
  linkedMarkets,
  listEvents,
  outcomeCount,
  outcomeName,
  outcomeNames,
  publishEventRefParts,
  quoteEventMint,
  rangeLabels,
} from "./event.js";
import { flat, swap } from "./mutate.testkit.js";
import { type Action, applyConfigParts, lowerBound, proposeConfigParts, proposeResolutionParts, upperBound, type Window } from "./parts.js";
import { collateralUnit, type MarketUtxo, quantityOf } from "./readers.js";
import { TUSD_NAME, yesName } from "./scripts.js";
import { createMarket, faucet, market, mintSets, TTL, tusdOf, UNIT, walletUtxos } from "./scenario.testkit.js";
import type { Outcome } from "./types.js";

type EW = World & { ev: EventScripts };

let base: EW;

beforeAll(async () => {
  const w = await setupWorld();
  for (const t of w.traders) await faucet(w, t, 1_000_000_000n);
  // The event script as a reference script in the deployment's reference vault.
  const built = await w.send(w.deployer, publishEventRefParts(eventScripts(w.ctx), w.scripts.referenceVault.address));
  const [ref] = await w.em.fetchUTxOs(built.txHash, built.outputs.findIndex((o) => o.label === "ref:event"));
  base = Object.assign(w, { ev: eventScripts(w.ctx, ref!) });
}, 120_000);

afterAll(() => writeAttackReport("events", "off-chain/src/verdict/event.test.ts"));

const fork = async (w: EW): Promise<EW> => Object.assign(await w.fork(), { ev: w.ev });

// ------------------------------------------------------------------ helpers

async function linked(w: EW, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push((await createMarket(w)).marketId);
  return ids;
}

async function newEvent(w: EW, kind: EventKind, ids: string[], o: { vaultLovelace?: bigint } = {}) {
  const markets = await Promise.all(ids.map((id) => market(w, id)));
  const seed = walletUtxos(w, w.creator).find((u) => u.output.amount.length === 1)!;
  const action = createEventParts(w.ctx, w.ev, {
    seed,
    settings: await w.config(),
    terms: { kind, markets, questionHash: "ab".repeat(32), collateral: w.tusd, unit: UNIT, creator: w.creator.address },
    now: w.now(),
    ttlMs: TTL,
    vaultLovelace: o.vaultLovelace,
  });
  await w.send(w.creator, action);
  return action;
}

async function vault(w: EW, eventId: string): Promise<EventUtxo> {
  const e = await getEvent(w.em, w.ev, eventId);
  if (!e) throw new Error(`event ${eventId} not found`);
  return e;
}

async function mintE(w: EW, who: Key, eventId: string, k: bigint) {
  const action = eventMintParts(w.ctx, w.ev, { event: await vault(w, eventId), settings: (await w.config()).utxo, k, now: w.now(), ttlMs: TTL });
  await w.send(who, action);
  return action;
}

const held = (w: EW, who: Key, d: EventDatum) => eventPositionsOf(walletUtxos(w, who), w.ev, d);

/** Propose `answers` on the linked markets (null: no proposal), then wait until every one is final unless `final` is false. */
async function resolve(w: EW, ids: string[], answers: (Outcome | null)[], o: { final?: boolean } = {}): Promise<number> {
  const ms = await Promise.all(ids.map((id) => market(w, id)));
  w.advanceTo(Math.max(...ms.map((m) => m.datum.resolveAfter)) + 1000);
  let fin = 0;
  for (const [i, a] of answers.entries()) {
    if (a === null) continue;
    const p = proposeResolutionParts(w.ctx, { market: await market(w, ids[i]!), outcome: a, auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL });
    await w.send(w.resolver, p);
    fin = Math.max(fin, p.finalizeAfter);
  }
  const timedOut = answers.includes(null) ? Math.max(...ms.map((m) => m.datum.resolutionTimeout)) + 1 : 0;
  if (o.final !== false) w.advanceTo(Math.max(fin, timedOut) + 1000);
  return Math.max(fin, timedOut);
}

const redeem = async (w: EW, e: EventUtxo, burn: bigint[]) =>
  eventRedeemParts(w.ctx, w.ev, { event: e, markets: await linkedMarkets(w.em, w.scripts, e.datum), burn, now: w.now(), ttlMs: TTL });

const lovelaceOf = (w: EW, k: Key) => walletUtxos(w, k).reduce((s, u) => s + quantityOf(u, "lovelace"), 0n);

// Raw parts, labelled like the builders' own, so `swap` can replace them.

const OUT = "eventVaultOut";
const script = (w: EW) => (w.ev.ref ? { reference: w.ev.ref } : w.ev.script);

function vaultIn(w: EW, utxo: UTxO, out = OUT): TxPart {
  return spend.plutus({
    utxo,
    script: script(w),
    redeemer: { data: (tx) => eventSpendToData({ kind: "EventAccount", outIx: tx.output(out) }) },
    datum: "inline",
    label: "eventVault",
  });
}

type VaultOpts = { lovelace?: bigint; extra?: Record<string, bigint>; address?: string; datum?: EventDatum; scriptRef?: PlutusScript; label?: string; beacon?: boolean };

function vaultOut(w: EW, e: EventUtxo, collateral: bigint, o: VaultOpts = {}): TxPart {
  const value: Record<string, bigint> = { lovelace: o.lovelace ?? e.lovelace, ...o.extra };
  if (o.beacon !== false) value[w.ev.hash + e.datum.eventId] = 1n;
  if (collateral > 0n) value[collateralUnit(e.datum.collateral)] = collateral;
  return output({
    label: o.label ?? OUT,
    address: o.address ?? w.ev.address,
    value,
    datum: { type: "inline", data: eventDatumToData(o.datum ?? e.datum) },
    ...(o.scriptRef ? { scriptRef: o.scriptRef } : {}),
  });
}

function positionsPart(w: EW, eventId: string, assets: Record<string, bigint>): TxPart {
  return mint.plutus({ script: script(w), redeemer: { data: eventMintToData({ kind: "Positions", eventId }) }, assets, label: "eventPositions" });
}

/** Signed amounts per outcome, by position name. */
function byOutcome(d: EventDatum, qs: bigint[]): Record<string, bigint> {
  return Object.fromEntries(
    outcomeNames(d.eventId, outcomeCount(d))
      .map((n, k) => [n, qs[k] ?? 0n] as const)
      .filter(([, q]) => q !== 0n),
  );
}

/** An EventAccount transaction with no checks: the vault, a mint, a continuation, the markets read. */
function account(w: EW, e: EventUtxo, p: { qs: bigint[]; collateral: bigint; refs?: UTxO[]; window: Window }): Action {
  return {
    window: p.window,
    parts: [
      ...(p.refs ?? []).map((utxo) => referenceInput({ utxo })),
      vaultIn(w, e.utxo),
      positionsPart(w, e.datum.eventId, byOutcome(e.datum, p.qs)),
      vaultOut(w, e, p.collateral),
    ],
  };
}

type Failure = Awaited<ReturnType<World["reject"]>>[number];

/** Submit `ok` on a fork (it must be accepted) and evaluate `bad` on `w` (it must fail script evaluation). */
async function pair(w: EW, payer: Key, ok: Action, bad: Action, note: string): Promise<Failure[]> {
  const f = await fork(w);
  await f.send(payer, ok);
  return w.reject(payer, bad, note);
}

/** Native tokens under the payer's own policy: look-alikes of any name. */
async function lookalikes(w: EW, who: Key, assets: Record<string, bigint>): Promise<string> {
  const policy: NativeScript = { type: "sig", keyHash: who.pkh };
  await w.send(who, { window: {}, parts: [mint.native({ script: policy, assets }), guard.pubKey({ keyHash: who.pkh })] });
  return resolveNativeScriptHash(policy);
}

// ------------------------------------------------------------------ lifecycle

describe("range events on the TxEmulator", () => {
  it("a range event over three threshold markets: create, mint, burn sets, resolve, redeem the winning range, sweep the fees", async () => {
    const w = await fork(base);
    const [alice, bob] = w.traders as [Key, Key];
    const ids = await linked(w, 3);
    const made = await newEvent(w, "Ranges", ids);
    let e = await vault(w, made.eventId);
    expect(e.datum).toMatchObject({ kind: "Ranges", markets: ids, unit: UNIT, mintFeeBps: 50, creatorShareBps: 3000 });
    expect(outcomeCount(e.datum)).toBe(4);
    expect((await listEvents(w.em, w.ev)).map((x) => x.datum.eventId)).toEqual([made.eventId]);
    // The creation fee is tagged with the event, which no market shares.
    const fees = w.em.utxos({ address: w.feeKey.address }).filter((u) => u.output.plutusData);
    expect(fees.map((u) => decodeTag(u.output.plutusData!))).toContainEqual({ kind: "CreationFee", marketId: made.eventId });

    const a0 = tusdOf(w, alice);
    const m = await mintE(w, alice, made.eventId, 5n);
    expect(m.deposit).toBe(5n * UNIT + 50_000n);
    expect(a0 - tusdOf(w, alice)).toBe(m.deposit);
    expect(held(w, alice, e.datum)).toEqual([5n, 5n, 5n, 5n]);
    await mintE(w, bob, made.eventId, 2n);
    e = await vault(w, made.eventId);
    expect(e.collateral).toBe(7n * UNIT + 70_000n);
    expect(eventPhaseOf(e.datum, await linkedMarkets(w.em, w.scripts, e.datum), w.now())).toBe("Trading");

    // A complete set burns back for the unit, with no market read.
    const a1 = tusdOf(w, alice);
    await w.send(alice, eventBurnParts(w.ctx, w.ev, { event: e, k: 1n, now: w.now(), ttlMs: TTL }));
    expect(tusdOf(w, alice) - a1).toBe(UNIT);
    expect(held(w, alice, e.datum)).toEqual([4n, 4n, 4n, 4n]);
    // Unpaired positions wait for the result.
    e = await vault(w, made.eventId);
    await expect(redeem(w, e, [0n, 0n, 1n, 0n])).rejects.toThrow(/Not valid yet/);

    // Yes on the two lower thresholds, No on the highest: range 2 won.
    await resolve(w, ids, ["Yes", "Yes", "No"]);
    const ms = await linkedMarkets(w.em, w.scripts, e.datum);
    expect(eventResultAt(e.datum, ms, w.now())).toEqual({ kind: "Winner", outcome: 2 });
    expect(eventPhaseOf(e.datum, ms, w.now())).toBe("Final");
    const win = await redeem(w, e, [0n, 0n, 4n, 0n]);
    expect(win.payout).toBe(4n * UNIT);
    const a2 = tusdOf(w, alice);
    await w.send(alice, win);
    expect(tusdOf(w, alice) - a2).toBe(4n * UNIT);
    // The losing ranges pay nothing; burning them is still accepted.
    e = await vault(w, made.eventId);
    const lose = await redeem(w, e, [4n, 4n, 0n, 4n]);
    expect(lose.payout).toBe(0n);
    await w.send(alice, lose);
    expect(held(w, alice, e.datum)).toEqual([0n, 0n, 0n, 0n]);
    e = await vault(w, made.eventId);
    await w.send(bob, await redeem(w, e, [0n, 0n, 2n, 0n]));
    e = await vault(w, made.eventId);
    // Only the mint fees are left: 50_000 + 20_000.
    expect(e.collateral).toBe(70_000n);

    // After the claim deadline anyone sweeps: 30% to the creator, the rest to the protocol, and the vault's lovelace back to the creator.
    expect(() => eventSweepParts(w.ctx, w.ev, { event: e, now: w.now() })).toThrow(/Not valid yet/);
    w.advanceTo(e.datum.claimDeadline + 1000);
    const sweep = eventSweepParts(w.ctx, w.ev, { event: e, now: w.now(), burn: [0n, 2n, 0n, 0n] });
    expect([sweep.protocol, sweep.creator]).toEqual([49_000n, 21_000n]);
    const c0 = tusdOf(w, w.creator);
    const l0 = lovelaceOf(w, w.creator);
    await w.send(bob, sweep);
    expect(tusdOf(w, w.creator) - c0).toBe(21_000n);
    expect(lovelaceOf(w, w.creator) - l0).toBe(e.lovelace);
    expect(await getEvent(w.em, w.ev, made.eventId)).toBeNull();
    expect(held(w, bob, e.datum)).toEqual([2n, 0n, 0n, 2n]);
  }, 120_000);

  it("an options event with a timed-out market is Void, and each token pays a floor of 1/N of the unit", async () => {
    const w = await fork(base);
    const [alice] = w.traders as [Key];
    const ids = await linked(w, 3);
    const made = await newEvent(w, "Options", ids);
    await mintE(w, alice, made.eventId, 3n);
    // The third option's market never receives a proposal and times out.
    await resolve(w, ids, ["Yes", "No", null]);
    let e = await vault(w, made.eventId);
    expect(eventResultAt(e.datum, await linkedMarkets(w.em, w.scripts, e.datum), w.now())).toEqual({ kind: "Void" });
    const before = tusdOf(w, alice);
    const one = await redeem(w, e, [1n, 0n, 0n]);
    expect(one.payout).toBe(666_666n);
    await w.send(alice, one);
    e = await vault(w, made.eventId);
    const rest = await redeem(w, e, [2n, 3n, 3n]);
    // 8 tokens: floor(8 * 2_000_000 / 3).
    expect(rest.payout).toBe(5_333_333n);
    await w.send(alice, rest);
    expect(tusdOf(w, alice) - before).toBe(5_999_999n);
    // Rounding left one base unit behind; it goes to the sweep with the fees.
    e = await vault(w, made.eventId);
    expect(e.collateral).toBe(quoteEventMint(e.datum, 3n).fee + 1n);
  }, 120_000);

  it("contradicting answers make a range event Void; an options event pays the one option that resolved Yes", async () => {
    const w = await fork(base);
    const [alice] = w.traders as [Key];
    const ids = await linked(w, 3);
    const ranges = await newEvent(w, "Ranges", ids);
    const options = await newEvent(w, "Options", ids);
    await mintE(w, alice, ranges.eventId, 2n);
    await mintE(w, alice, options.eventId, 2n);
    // No on the lowest threshold but Yes above it fits no range.
    await resolve(w, ids, ["No", "Yes", "No"]);
    const r = await vault(w, ranges.eventId);
    const o = await vault(w, options.eventId);
    const ms = await linkedMarkets(w.em, w.scripts, r.datum);
    expect(eventResultAt(r.datum, ms, w.now())).toEqual({ kind: "Void" });
    expect(eventResultAt(o.datum, ms, w.now())).toEqual({ kind: "Winner", outcome: 1 });
    const v = await redeem(w, r, [0n, 0n, 0n, 2n]);
    expect(v.payout).toBe(UNIT / 2n);
    await w.send(alice, v);
    const win = await redeem(w, o, [0n, 2n, 0n]);
    expect(win.payout).toBe(2n * UNIT);
    await w.send(alice, win);
  }, 120_000);

  it("the SDK refuses thresholds that do not ascend, a market linked twice, windows that do not fit, a closed market and a paused config", async () => {
    const w = await fork(base);
    expect(() => checkThresholds(["0.13", "0.12"])).toThrow(/must ascend/);
    expect(() => checkThresholds(["0.12", "0.12"])).toThrow(/must ascend/);
    expect(rangeLabels(["0.12", "0.125", "0.13"], "USD")).toEqual(["below 0.12 USD", "0.12 to below 0.125 USD", "0.125 to below 0.13 USD", "0.13 USD or above"]);
    expect(adaUsdRangeQuestion(["0.12", "0.13"], Date.UTC(2026, 11, 20, 12, 0)).title).toBe("Where will ADA/USD be at 2026-12-20 12:00 UTC?");
    const ids = await linked(w, 2);
    const ms = await Promise.all(ids.map((id) => market(w, id)));
    const settings = await w.config();
    const seed = walletUtxos(w, w.creator).find((u) => u.output.amount.length === 1)!;
    const terms = { kind: "Ranges" as EventKind, markets: ms, questionHash: "ab".repeat(32), collateral: w.tusd, unit: UNIT, creator: w.creator.address };
    const make = (t: Partial<typeof terms> & { thresholds?: string[]; cutoff?: number; claimDeadline?: number }, s = settings) => createEventParts(w.ctx, w.ev, { seed, settings: s, terms: { ...terms, ...t }, now: w.now(), ttlMs: TTL });
    expect(() => make({ thresholds: ["0.13", "0.12"] })).toThrow(/must ascend/);
    expect(() => make({ thresholds: ["0.12"] })).toThrow(/1 thresholds for 2 markets/);
    expect(() => make({ markets: [ms[0]!, ms[0]!] })).toThrow(/linked twice/);
    expect(() => make({ kind: "Options", markets: [ms[0]!] })).toThrow(/2 to 8 outcomes/);
    expect(() => make({ unit: 1n })).toThrow(/unit must be/);
    // Windows the chain refuses too (EC9), refused before building.
    const md = ms[0]!.datum;
    const cfg = settings.datum.current;
    expect(() => make({ cutoff: md.cutoff + 1 })).toThrow(/The cutoff is after market [0-9a-f]{64} stops trading/);
    expect(() => make({ claimDeadline: md.claimDeadline + 1 })).toThrow(/The claim deadline is after market [0-9a-f]{64}'s own/);
    expect(() => make({ claimDeadline: md.resolutionTimeout + 2 * md.challengeWindow + cfg.minClaimWindow - 1 })).toThrow(/less than the claim window/);
    expect(() => make({}, { ...settings, datum: { ...settings.datum, current: { ...settings.datum.current, paused: true } } })).toThrow(/paused/);
    await resolve(w, ids, ["Yes", null], { final: false });
    const proposed = await Promise.all(ids.map((id) => market(w, id)));
    expect(() => make({ markets: proposed })).toThrow(/not Open/);
    expect(eventPayout({ kind: "Pending" }, UNIT, [1n, 0n])).toBeNull();
    expect(outcomeName("ab".repeat(32), 3)).toBe("03" + "ab".repeat(30));
  }, 120_000);

  it("A81 (EK6, EM1, I7, I8): complete sets still burn while S_M is paused and the linked markets are pending, and a pure burn needs no vault", async () => {
    const w = await fork(base);
    const [alice] = w.traders as [Key];
    const ids = await linked(w, 3);
    const made = await newEvent(w, "Ranges", ids);
    await mintE(w, alice, made.eventId, 3n);
    // The committee pauses S_M.
    const signers = w.committee.slice(0, 2).map((k) => k.pkh);
    let settings = await w.config();
    await w.send(w.deployer, proposeConfigParts(w.ctx, { settings, next: { ...settings.datum.current, paused: true }, scUtxo: await w.sc(), signers, now: w.now() }));
    settings = await w.config();
    w.advanceTo(settings.datum.nextApply! + 1000);
    await w.send(w.deployer, applyConfigParts(w.ctx, { settings, scUtxo: await w.sc(), signers, now: w.now() }));
    settings = await w.config();
    expect(settings.datum.current.paused).toBe(true);
    let e = await vault(w, made.eventId);
    await w.reject(alice, eventMintParts(w.ctx, w.ev, { event: e, settings: settings.utxo, k: 1n, now: w.now(), ttlMs: TTL }), "EK4: minting while S_M is paused");
    const before = tusdOf(w, alice);
    await w.send(alice, eventBurnParts(w.ctx, w.ev, { event: e, k: 2n, now: w.now(), ttlMs: TTL }));
    expect(tusdOf(w, alice) - before).toBe(2n * UNIT);
    // Unpaired positions can always be destroyed, without the vault.
    await w.send(alice, eventPureBurnParts(w.ev, { eventId: made.eventId, burn: { 0: 1n } }));
    e = await vault(w, made.eventId);
    expect(held(w, alice, e.datum)).toEqual([0n, 1n, 1n, 1n]);
  }, 120_000);
});

// ------------------------------------------------------------------ must-reject

describe("range events must reject", () => {
  let open: EW;
  let ids: string[];
  let E1: string;
  let E2: string;

  // Two events over the same three threshold markets, E1 and E2; alice holds
  // 5 sets of E1 and 2 of E2, bob 2 of E1, and alice a set of the lowest
  // threshold market itself.
  beforeAll(async () => {
    const w = await fork(base);
    const [alice, bob] = w.traders as [Key, Key];
    ids = await linked(w, 3);
    E1 = (await newEvent(w, "Ranges", ids, { vaultLovelace: 5_000_000n })).eventId;
    E2 = (await newEvent(w, "Ranges", ids, { vaultLovelace: 5_000_000n })).eventId;
    await mintE(w, alice, E1, 5n);
    await mintE(w, bob, E1, 2n);
    await mintE(w, alice, E2, 2n);
    await mintSets(w, alice, ids[0]!, 1n);
    open = w;
  }, 120_000);

  /** Yes, Yes, No: range 2 won, and every linked market is final. */
  const resolved = async () => {
    const w = await fork(open);
    await resolve(w, ids, ["Yes", "Yes", "No"]);
    return w;
  };
  const traders = (w: EW) => w.traders as [Key, Key, Key];

  it("A70 (EK7, ER5, I20): a redeem that pays more than the result is refused: a losing range at the winner's unit, one base unit over a winner or a Void floor, or an option paid as the winner when two answered Yes", async () => {
    const w = await resolved();
    const [alice] = traders(w);
    const e = await vault(w, E1);
    const win = await redeem(w, e, [0n, 0n, 2n, 0n]);
    expect(win.payout).toBe(2n * UNIT);
    const lose = await redeem(w, e, [2n, 0n, 0n, 0n]);
    expect(lose.payout).toBe(0n);
    await pair(w, alice, lose, swap(lose, OUT, [vaultOut(w, e, e.collateral - 2n * UNIT)]), "EK7: a losing range paid at the winner's unit");
    await pair(w, alice, win, swap(win, OUT, [vaultOut(w, e, e.collateral - 2n * UNIT - 1n)]), "EK7: one base unit over the winner's payout");
    // Contradicting answers: Void, a quarter of the unit per token.
    const v = await fork(open);
    await resolve(v, ids, ["Yes", "No", "Yes"]);
    const ve = await vault(v, E1);
    const one = await redeem(v, ve, [1n, 0n, 0n, 0n]);
    expect(one).toMatchObject({ result: { kind: "Void" }, payout: UNIT / 4n });
    await pair(v, alice, one, swap(one, OUT, [vaultOut(v, ve, ve.collateral - UNIT / 4n - 1n)]), "EK7, I20: one base unit over a Void event's floor");
    // Two options answer Yes: the options event is Void, so neither Yes wins, on chain as in the SDK.
    const o = await fork(open);
    const opt = await newEvent(o, "Options", ids);
    await mintE(o, alice, opt.eventId, 1n);
    await resolve(o, ids, ["Yes", "Yes", "No"]);
    const oe = await vault(o, opt.eventId);
    expect(eventResultAt(oe.datum, await linkedMarkets(o.em, o.scripts, oe.datum), o.now())).toEqual({ kind: "Void" });
    const third = await redeem(o, oe, [1n, 0n, 0n]);
    expect(third).toMatchObject({ result: { kind: "Void" }, payout: UNIT / 3n });
    await pair(o, alice, third, swap(third, OUT, [vaultOut(o, oe, oe.collateral - UNIT)]), "ER5, EK7: an option paid the unit when two options answered Yes");
  }, 120_000);

  it("A71 (EK8, ER2): unpaired positions burnt while a linked market is pending are refused", async () => {
    const w = await fork(open);
    const [alice] = traders(w);
    const e = await vault(w, E1);
    const burn = (refs: UTxO[], from?: number) =>
      account(w, e, { qs: [0n, 0n, -1n, 0n], collateral: e.collateral - UNIT, refs, window: { from, until: upperBound(w.ctx, w.now(), TTL, e.datum.claimDeadline) } });
    const refs = async () => (await linkedMarkets(w.em, w.scripts, e.datum)).map((m) => m.utxo);
    await w.reject(alice, burn(await refs(), lowerBound(w.now())), "ER2: every linked market still Open, before its timeout");
    const fin = await resolve(w, ids, ["Yes", "Yes", "No"], { final: false });
    await w.reject(alice, burn(await refs(), lowerBound(w.now())), "EK8: inside the linked markets' challenge windows");
    w.advanceTo(fin + 1000);
    await w.reject(alice, burn(await refs()), "EK8: no lower bound, so no market reads as final");
    // The same burn once every market is final: range 2 won, and it pays the unit.
    await w.send(alice, burn(await refs(), lowerBound(w.now(), fin)));
  }, 120_000);

  it("A72 (ER1): a redeem against a forged boundary market is refused: a look-alike beacon, a planted datum without the beacon, or no market at all", async () => {
    const w = await resolved();
    const [alice] = traders(w);
    const e = await vault(w, E1);
    const ms = await linkedMarkets(w.em, w.scripts, e.datum);
    // The highest threshold resolved No; a forged copy says Yes, which would make range 3 the winner.
    const md = ms[2]!.datum;
    const forged = { type: "inline" as const, data: marketDatumToData({ ...md, status: { kind: "Decided" as const, outcome: "Yes" as const } }) };
    const policy: NativeScript = { type: "sig", keyHash: alice.pkh };
    const fake = resolveNativeScriptHash(policy);
    const built = await w.send(alice, {
      window: {},
      parts: [
        mint.native({ script: policy, assets: { [md.marketId]: 1n } }),
        guard.pubKey({ keyHash: alice.pkh }),
        output({ label: "lookalike", address: w.scripts.outcome.address, value: { lovelace: 3_000_000n, [fake + md.marketId]: 1n }, datum: forged }),
        output({ label: "planted", address: w.scripts.outcome.address, value: { lovelace: 3_000_000n }, datum: forged }),
      ],
    });
    const at = async (label: string) => (await w.em.fetchUTxOs(built.txHash, built.outputs.findIndex((o) => o.label === label)))[0]!;
    const window = { from: lowerBound(w.now()), until: upperBound(w.ctx, w.now(), TTL, e.datum.claimDeadline) };
    const top = (third: UTxO[]) => account(w, e, { qs: [0n, 0n, 0n, -2n], collateral: e.collateral - 2n * UNIT, refs: [ms[0]!.utxo, ms[1]!.utxo, ...third], window });
    const ok = await redeem(w, e, [0n, 0n, 2n, 0n]);
    await pair(w, alice, ok, top([await at("lookalike")]), "ER1: a look-alike beacon under another policy");
    await w.reject(alice, top([await at("planted")]), "ER1: a planted market datum without the beacon");
    await w.reject(alice, top([]), "ER1: the highest threshold's market left out");
  }, 120_000);

  it("A73 (EV2, EV3, I22): two event vaults in one transaction, or another event's positions burnt against this vault, are refused", async () => {
    const w = await resolved();
    const [alice] = traders(w);
    const e1 = await vault(w, E1);
    const e2 = await vault(w, E2);
    const ok = await redeem(w, e1, [0n, 0n, 2n, 0n]);
    const twice: Action = {
      window: ok.window,
      parts: [...flat(ok), vaultIn(w, e2.utxo, "eventVaultOut2"), vaultOut(w, e2, e2.collateral - 2n * UNIT, { label: "eventVaultOut2" })],
    };
    await pair(w, alice, ok, twice, "EV2, I22: one burn paid by two event vaults");
    const other = swap(ok, "eventPositions", [positionsPart(w, E1, { [outcomeName(E2, 2)]: -2n })]);
    await w.reject(alice, other, "EV3: the other event's winning positions burnt against this vault");
  }, 120_000);

  it("A74 (EC6, EV4): an event in a collateral the config does not allow, or a look-alike of the collateral paid into the vault, is refused", async () => {
    const w = await fork(open);
    const [alice] = traders(w);
    const fake = await lookalikes(w, alice, { [TUSD_NAME]: 50_000_000n });
    const ms = await Promise.all(ids.map((id) => market(w, id)));
    const seed = walletUtxos(w, w.creator).find((u) => u.output.amount.length === 1)!;
    const ok = createEventParts(w.ctx, w.ev, {
      seed,
      settings: await w.config(),
      terms: { kind: "Ranges", markets: ms, questionHash: "cd".repeat(32), collateral: w.tusd, unit: UNIT, creator: w.creator.address },
      now: w.now(),
      ttlMs: TTL,
    });
    const withCollateral = (collateral: { policy: string; name: string }) =>
      swap(ok, OUT, [
        output({ label: OUT, address: w.ev.address, value: { lovelace: 5_000_000n, [w.ev.hash + ok.eventId]: 1n }, datum: { type: "inline", data: eventDatumToData({ ...ok.datum, collateral }) } }),
      ]);
    const f = await fork(w);
    await f.send(w.creator, ok);
    await w.reject(w.creator, withCollateral({ policy: fake, name: TUSD_NAME }), "EC6: a look-alike of tUSD under another policy");
    await w.reject(w.creator, withCollateral({ policy: "", name: "" }), "EC6: ADA as collateral");
    // A mint that pays look-alike tUSD into the vault in place of the real one.
    const e = await vault(w, E1);
    const mintOk = eventMintParts(w.ctx, w.ev, { event: e, settings: (await w.config()).utxo, k: 1n, now: w.now(), ttlMs: TTL });
    await pair(w, alice, mintOk, swap(mintOk, OUT, [vaultOut(w, e, e.collateral, { extra: { [fake + TUSD_NAME]: mintOk.deposit } })]), "EV4: look-alike collateral paid into the vault");
  }, 120_000);

  it("A75 (ES1, ES2, ES3): a sweep at the claim deadline, keeping the beacon, minting, or paying a cut short, untagged, mistagged, elsewhere or without the vault's lovelace is refused", async () => {
    const w = await resolved();
    const [alice, bob] = traders(w);
    const e = await vault(w, E1);
    w.advanceTo(e.datum.claimDeadline + 1000);
    const ok = eventSweepParts(w.ctx, w.ev, { event: e, now: w.now() });
    expect(ok.protocol + ok.creator).toBe(e.collateral);
    const unit = collateralUnit(e.datum.collateral);
    const feeAddr = plutusAddressToBech32(e.datum.feeAddress, 0);
    const tag = (eventId: string, role: "Protocol" | "Creator") => ({ type: "inline" as const, data: tagToData({ kind: "SweepTag", marketId: eventId, role }) });
    const protocolOut = (o: { amount?: bigint; address?: string; datum?: ReturnType<typeof tag> | null }) =>
      output({ label: "sweepProtocol", address: o.address ?? feeAddr, value: { [unit]: o.amount ?? ok.protocol }, ...(o.datum === null ? {} : { datum: o.datum ?? tag(E1, "Protocol") }) });
    const creatorOut = (lovelace: bigint, cut: bigint) => output({ label: "sweepCreator", address: w.creator.address, value: { lovelace, [unit]: cut }, datum: tag(E1, "Creator") });
    const f = await fork(w);
    await f.send(bob, ok);
    await w.reject(bob, { ...ok, window: { from: e.datum.claimDeadline } }, "ES1: at the claim deadline");
    await w.reject(bob, { ...ok, window: {} }, "ES1: no lower bound");
    await w.reject(bob, { ...swap(ok, "eventPositions", []), parts: [...flat(swap(ok, "eventPositions", [])), output({ address: bob.address, value: { [w.ev.hash + E1]: 1n } })] }, "ES2: the beacon kept");
    await w.reject(bob, swap(ok, "eventPositions", [positionsPart(w, E1, { [E1]: -1n, [outcomeName(E1, 0)]: 1n })]), "ES2: an outcome minted while sweeping");
    await w.reject(bob, swap(ok, "sweepProtocol", [protocolOut({ amount: ok.protocol - 1n })]), "ES3: the protocol cut one short");
    await w.reject(bob, swap(ok, "sweepProtocol", [protocolOut({ datum: null })]), "ES3: the protocol cut untagged");
    await w.reject(bob, swap(ok, "sweepProtocol", [protocolOut({ datum: tag(E2, "Protocol") })]), "ES3: the protocol cut tagged for another event");
    await w.reject(bob, swap(ok, "sweepProtocol", [protocolOut({ address: alice.address })]), "ES3: the protocol cut paid to another address");
    await w.reject(bob, swap(ok, "sweepCreator", [creatorOut(2_000_000n, ok.creator)]), "ES3: the vault's lovelace kept by the sweeper");
    await w.reject(bob, swap(ok, "sweepCreator", [creatorOut(e.lovelace, ok.creator - 1n)]), "ES3: the creator cut one short");
  }, 120_000);

  it("A76 (EV4): dust and min-ADA tricks on the vault's continuation are refused", async () => {
    const w = await fork(open);
    const [alice] = traders(w);
    const e = await vault(w, E1);
    const ok = eventMintParts(w.ctx, w.ev, { event: e, settings: (await w.config()).utxo, k: 1n, now: w.now(), ttlMs: TTL });
    const coll = e.collateral + ok.deposit;
    const next = (o: VaultOpts) => swap(ok, OUT, [vaultOut(w, e, coll, o)]);
    const staked = plutusAddressToBech32({ payment: { kind: "script", hash: w.ev.hash }, stake: { kind: "key", hash: alice.pkh } }, 0);
    await pair(w, alice, ok, next({ lovelace: e.lovelace - 1_000_000n }), "EV4: 1 ADA of the vault's deposit taken");
    await w.reject(alice, next({ extra: { [w.scripts.pool.hash + yesName(ids[0]!)]: 1n } }), "EV4: a junk token in the continuation");
    await w.reject(alice, next({ address: staked }), "EV4: the continuation with a stake credential");
    await w.reject(alice, next({ scriptRef: w.scripts.testUsd.script }), "EV4: a reference script on the continuation");
    await w.reject(alice, next({ datum: { ...e.datum, claimDeadline: e.datum.claimDeadline + 1 } }), "EV4: a term changed");
  }, 120_000);

  it("A77 (EK2, EK3, EK4, EK5): an unequal, mixed, late or underpaid mint is refused", async () => {
    const w = await fork(open);
    const [alice] = traders(w);
    const e = await vault(w, E1);
    const ok = eventMintParts(w.ctx, w.ev, { event: e, settings: (await w.config()).utxo, k: 2n, now: w.now(), ttlMs: TTL });
    await pair(w, alice, ok, swap(ok, "eventPositions", [positionsPart(w, E1, byOutcome(e.datum, [2n, 2n, 2n, 1n]))]), "EK3: one outcome minted short");
    await w.reject(alice, swap(ok, "eventPositions", [positionsPart(w, E1, byOutcome(e.datum, [2n, -1n, 2n, 2n]))]), "EK2: one outcome burnt while the others are minted");
    await w.reject(alice, { ...ok, window: { until: e.datum.cutoff + 60_000 } }, "EK5: a window that ends after the cutoff");
    await w.reject(alice, swap(ok, OUT, [vaultOut(w, e, e.collateral + 2n * UNIT)]), "EK4: the unit paid without the fee");
  }, 120_000);

  it("A78 (EC1, EC2, EC4): an event created without its seed, with a second token, or with a beacon named freely is refused", async () => {
    const w = await fork(open);
    const [, bob] = traders(w);
    const ms = await Promise.all(ids.map((id) => market(w, id)));
    const seed = walletUtxos(w, w.creator).find((u) => u.output.amount.length === 1)!;
    const ok = createEventParts(w.ctx, w.ev, {
      seed,
      settings: await w.config(),
      terms: { kind: "Ranges", markets: ms, questionHash: "cd".repeat(32), collateral: w.tusd, unit: UNIT, creator: w.creator.address },
      now: w.now(),
      ttlMs: TTL,
    });
    const create = (assets: Record<string, bigint>) =>
      mint.plutus({
        script: script(w),
        redeemer: { data: (tx) => eventMintToData({ kind: "CreateEvent", seed: seed.input, outIx: tx.output(OUT) }) },
        assets,
        label: "eventBeacon",
      });
    const f = await fork(w);
    await f.send(w.creator, ok);
    // bob pays, so the creator's seed is not in the transaction at all.
    await w.reject(bob, swap(ok, "seed", []), "EC1: the seed not spent");
    await w.reject(w.creator, swap(ok, "eventBeacon", [create({ [ok.eventId]: 1n, [outcomeName(ok.eventId, 0)]: 1n })]), "EC2: a second token minted with the beacon");
    const free = "ff".repeat(32);
    const freely = swap(swap(ok, "eventBeacon", [create({ [free]: 1n })]), OUT, [
      output({ label: OUT, address: w.ev.address, value: { lovelace: 5_000_000n, [w.ev.hash + free]: 1n }, datum: { type: "inline", data: eventDatumToData({ ...ok.datum, eventId: free }) } }),
    ]);
    await w.reject(w.creator, freely, "EC2, EC4: the beacon named freely");
  }, 120_000);

  it("A79 (EC4, EC9): an event over a market linked twice, a market not on chain, or markets whose windows do not fit is refused, including a cutoff after they stop trading", async () => {
    const w = await fork(open);
    const ms = await Promise.all(ids.map((id) => market(w, id)));
    const seed = walletUtxos(w, w.creator).find((u) => u.output.amount.length === 1)!;
    const ok = createEventParts(w.ctx, w.ev, {
      seed,
      settings: await w.config(),
      terms: { kind: "Ranges", markets: ms, questionHash: "cd".repeat(32), collateral: w.tusd, unit: UNIT, creator: w.creator.address },
      now: w.now(),
      ttlMs: TTL,
    });
    const datum = (d: Partial<EventDatum>) =>
      swap(ok, OUT, [
        output({ label: OUT, address: w.ev.address, value: { lovelace: 5_000_000n, [w.ev.hash + ok.eventId]: 1n }, datum: { type: "inline", data: eventDatumToData({ ...ok.datum, ...d }) } }),
      ]);
    const f = await fork(w);
    await f.send(w.creator, ok);
    await w.reject(w.creator, datum({ markets: [ids[0]!, ids[0]!, ids[1]!] }), "EC4: a market linked twice");
    await w.reject(w.creator, datum({ markets: [ids[0]!, ids[1]!, "cd".repeat(32)] }), "EC9: a linked market that is not on chain");
    await w.reject(w.creator, datum({ claimDeadline: ms[0]!.datum.claimDeadline + 1 }), "EC9: a claim deadline past a linked market's own");
    await w.reject(w.creator, datum({ cutoff: ms[0]!.datum.resolveAfter + 1 }), "EC9: a cutoff after the linked markets can take proposals");

    // Markets that stop trading an hour before they take proposals (C8 allows it): an event over them mints until they stop trading.
    const l = await fork(open);
    const cfg = (await l.config()).datum.current;
    const cutoff = l.now() + TTL + 600_000;
    const windows = { cutoff, resolveAfter: cutoff + 3_600_000, resolutionTimeout: cutoff + 7_200_000 };
    const late: MarketUtxo[] = [];
    for (let i = 0; i < 2; i++) {
      const claimDeadline = windows.resolutionTimeout + 2 * cfg.challengeWindow + cfg.minClaimWindow;
      late.push(await market(l, (await createMarket(l, { terms: { ...windows, claimDeadline } })).marketId));
    }
    const lateTerms = { kind: "Options" as EventKind, markets: late, questionHash: "ce".repeat(32), collateral: l.tusd, unit: UNIT, creator: l.creator.address };
    const lateSeed = walletUtxos(l, l.creator).find((u) => u.output.amount.length === 1)!;
    const lateSettings = await l.config();
    const lateOk = createEventParts(l.ctx, l.ev, { seed: lateSeed, settings: lateSettings, terms: lateTerms, now: l.now(), ttlMs: TTL });
    expect(lateOk.datum.cutoff).toBe(cutoff);
    expect(() => createEventParts(l.ctx, l.ev, { seed: lateSeed, settings: lateSettings, terms: { ...lateTerms, cutoff: cutoff + 60_000 }, now: l.now(), ttlMs: TTL })).toThrow(
      /The cutoff is after market [0-9a-f]{64} stops trading/,
    );
    const lateDatum = swap(lateOk, OUT, [
      output({ label: OUT, address: l.ev.address, value: { lovelace: 5_000_000n, [l.ev.hash + lateOk.eventId]: 1n }, datum: { type: "inline", data: eventDatumToData({ ...lateOk.datum, cutoff: cutoff + 60_000 }) } }),
    ]);
    await l.reject(l.creator, lateDatum, "EC9: a cutoff after the linked markets stop trading, an hour before they take proposals");
    // The event as the SDK makes it: once the markets stop trading it is Closed, and no longer mints.
    await l.send(l.creator, lateOk);
    l.advanceTo(cutoff + 1_800_000);
    const le = await vault(l, lateOk.eventId);
    expect(eventPhaseOf(le.datum, await linkedMarkets(l.em, l.scripts, le.datum), l.now())).toBe("Closed");
    const settingsNow = (await l.config()).utxo;
    expect(() => eventMintParts(l.ctx, l.ev, { event: le, settings: settingsNow, k: 1n, now: l.now(), ttlMs: TTL })).toThrow(/Window closed/);
  }, 180_000);

  it("A80 (EM2, EV1, I21): positions minted without the vault, or through a UTxO planted at the event address, are refused", async () => {
    const w = await fork(open);
    const [alice] = traders(w);
    const e = await vault(w, E1);
    const ok = eventMintParts(w.ctx, w.ev, { event: e, settings: (await w.config()).utxo, k: 1n, now: w.now(), ttlMs: TTL });
    const bare: Action = { window: ok.window, parts: [positionsPart(w, E1, byOutcome(e.datum, [1n, 1n, 1n, 1n]))] };
    await pair(w, alice, ok, bare, "EM2: positions minted without the vault");
    // A UTxO at the event address with the event's datum and no beacon.
    const built = await w.send(alice, {
      window: {},
      parts: [output({ label: "planted", address: w.ev.address, value: { lovelace: 5_000_000n }, datum: { type: "inline", data: eventDatumToData(e.datum) } })],
    });
    const [planted] = await w.em.fetchUTxOs(built.txHash, built.outputs.findIndex((o) => o.label === "planted"));
    const fakeVault: EventUtxo = { utxo: planted!, datum: e.datum, collateral: 0n, lovelace: 5_000_000n };
    const through: Action = {
      window: ok.window,
      parts: [
        referenceInput({ utxo: (await w.config()).utxo }),
        vaultIn(w, planted!),
        positionsPart(w, E1, byOutcome(e.datum, [1n, 1n, 1n, 1n])),
        vaultOut(w, fakeVault, ok.deposit, { beacon: false }),
      ],
    };
    await w.reject(alice, through, "EV1: a planted UTxO without the beacon used as the vault");
  }, 120_000);
});
