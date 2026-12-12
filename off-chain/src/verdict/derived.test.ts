// Derived markets on the TxEmulator: markets resolved by other markets' final
// results through a `derived` instance (spec §5, DV1-DV5). The lifecycles
// resolve the legs with the resolver's key, propose the derived market from
// them as a trader with no role, let its own challenge window pass and
// redeem: a combo, a range, a conditional, a short-circuit No and Void, and a
// leg that times out. The must-reject cases (A47-A52) force proposals the SDK
// refuses to build: a forged leg, a pending leg, an outcome the formula does
// not give, a leg from another deployment, two markets on one run, and a
// market proposed through another instance than its own. Each ends with the
// honest proposal landing on the same ledger.

import { nftNameFromRef } from "@contracts-library/meshjs";
import { guard, mint, type NativeScript, output, referenceInput, resolveNativeScriptHash, scriptAddress, serializeAddressObj, type UTxO } from "@meshsdk/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { writeAttackReport } from "./attacks.testkit.js";
import { marketDatumToData } from "./codec.js";
import {
  checkDerivedTimeline,
  checkFormula,
  comboFormula,
  createDerivedMarketParts,
  decide,
  derivedProposal,
  derivedProposeParts,
  derivedQuestion,
  derivedResolver,
  derivedScripts,
  type DerivedScripts,
  derivedTimeline,
  derivedWithdrawal,
  type Formula,
  formulaInLines,
  formulaLines,
  formulaMarketIds,
  formulaToData,
  givenFormula,
  legResult,
  legsSettleBy,
  MAX_LEGS,
  rangeFormula,
  registerDerivedParts,
  resultFrom,
} from "./derived.js";
import { setupWorld, type Key, type World } from "./emulator.testkit.js";
import { type Action, arbitrateParts, proposeResolutionParts, redeemParts, vetoParts } from "./parts.js";
import { questionText } from "./question.js";
import type { MarketUtxo } from "./readers.js";
import { adaUsdQuestion } from "./resolution.js";
import {
  createMarket,
  faucet,
  guardians,
  market,
  mintSets,
  pools,
  positions,
  questionHash,
  TTL,
  tusdOf,
  UNIT,
  walletUtxos,
} from "./scenario.testkit.js";
import type { MarketDatum, Outcome } from "./types.js";

const id = (n: number) => n.toString(16).padStart(2, "0").repeat(32);

describe("derived formulas (no chain)", () => {
  const [A, B, C] = [id(0xa1), id(0xb2), id(0xc3)];
  const results = (r: Record<string, Outcome | null>) => (m: string) => r[m] ?? null;

  it("a combo is No once any leg ends on the other side, Yes once all end on their sides, Void when all ended and one is Void", () => {
    const f = comboFormula([
      { marketId: A, side: "Yes" },
      { marketId: B, side: "No" },
    ]);
    expect(decide(f, results({}))).toBeNull();
    expect(decide(f, results({ [A]: "Yes" }))).toBeNull();
    expect(decide(f, results({ [A]: "No" }))).toBe("No");
    expect(decide(f, results({ [B]: "Yes" }))).toBe("No");
    expect(decide(f, results({ [A]: "Yes", [B]: "No" }))).toBe("Yes");
    expect(decide(f, results({ [A]: "Void", [B]: "No" }))).toBe("Void");
    expect(decide(f, results({ [A]: "Void" }))).toBeNull();
    // Monotone: a No found early stays No whatever the rest becomes.
    for (const b of ["Yes", "No", "Void", null] as const) expect(decide(f, results({ [A]: "No", [B]: b }))).toBe("No");
  });

  it("a range is a combo of the low threshold on Yes and the high threshold on No", () => {
    expect(rangeFormula(A, B)).toEqual({ kind: "allOf", legs: [{ marketId: A, side: "Yes" }, { marketId: B, side: "No" }] });
  });

  it("a conditional follows its market when the condition ends on its side, and is Void otherwise", () => {
    const f = givenFormula(A, B);
    expect(decide(f, results({ [B]: "Yes" }))).toBeNull();
    expect(decide(f, results({ [A]: "Yes" }))).toBeNull();
    for (const o of ["Yes", "No", "Void"] as const) expect(decide(f, results({ [A]: "Yes", [B]: o }))).toBe(o);
    expect(decide(f, results({ [A]: "No" }))).toBe("Void");
    expect(decide(f, results({ [A]: "Void" }))).toBe("Void");
    expect(decide(givenFormula(A, B, "No"), results({ [A]: "No", [B]: "Yes" }))).toBe("Yes");
  });

  it("a leg's result: final gives its outcome, timed out gives Void, pending gives none", () => {
    const md = { resolutionTimeout: 1_000, status: { kind: "Open" } } as MarketDatum;
    expect(legResult(md, 1_000)).toBeNull();
    expect(legResult(md, 1_001)).toBe("Void");
    expect(resultFrom(md)).toBe(1_001);
    const proposed = { ...md, status: { kind: "Proposed", outcome: "Yes", finalizeAfter: 900 } } as MarketDatum;
    expect(legResult(proposed, 899)).toBeNull();
    expect(legResult(proposed, 900)).toBe("Yes");
    expect(resultFrom(proposed)).toBe(900);
    const disputed = { ...md, status: { kind: "Disputed", proposed: "Yes", decideBy: 950 } } as MarketDatum;
    expect(legResult(disputed, 949)).toBeNull();
    expect(legResult(disputed, 950)).toBe("Void");
    const decided = { ...md, status: { kind: "Decided", outcome: "No" } } as MarketDatum;
    expect(legResult(decided, null)).toBe("No");
    expect(legResult({ ...md, status: { kind: "Proposed", outcome: "Yes", finalizeAfter: 900 } } as MarketDatum, null)).toBeNull();
  });

  it("refuses what DV4 refuses", () => {
    expect(() => checkFormula(comboFormula([]))).toThrow(/at least one leg/);
    expect(() => checkFormula(comboFormula(Array.from({ length: MAX_LEGS + 1 }, (_, i) => ({ marketId: id(i), side: "Yes" as const }))))).toThrow(/at most 8/);
    expect(() => checkFormula(comboFormula(Array.from({ length: MAX_LEGS }, (_, i) => ({ marketId: id(i), side: "Yes" as const }))))).not.toThrow();
    expect(() => checkFormula(comboFormula([{ marketId: A, side: "Void" as never }]))).toThrow(/Yes or No/);
    expect(() => checkFormula(comboFormula([{ marketId: "ab", side: "Yes" }]))).toThrow(/Not a market id/);
    expect(() => checkFormula(comboFormula([{ marketId: A, side: "Yes" }, { marketId: A, side: "No" }]))).toThrow(/twice/);
    expect(() => checkFormula(givenFormula(A, A))).toThrow(/twice/);
  });

  it("encodes the formula as derive.Formula: AllOf is constructor 0, Given constructor 1", () => {
    expect(formulaToData(comboFormula([{ marketId: A, side: "No" }]))).toEqual({ alternative: 0, fields: [[{ alternative: 0, fields: [A, { alternative: 1, fields: [] }] }]] });
    expect(formulaToData(givenFormula(A, B))).toEqual({ alternative: 1, fields: [{ alternative: 0, fields: [A, { alternative: 0, fields: [] }] }, B] });
  });

  it("states the formula in CIP-20 lines of at most 64 bytes, and reads it back", () => {
    const market = id(0xdd);
    for (const f of [comboFormula([{ marketId: A, side: "Yes" }, { marketId: B, side: "No" }, { marketId: C, side: "Yes" }]), givenFormula(A, B, "No")]) {
      const lines = formulaLines(market, f);
      for (const l of lines) expect(Buffer.byteLength(l)).toBeLessThanOrEqual(64);
      expect(formulaInLines(lines)).toEqual({ marketId: market, formula: f });
    }
    expect(formulaLines(market, givenFormula(A, B))).toEqual(["verdict create derived", "market", market, "formula given", "condition yes", A, "market", B]);
    // Anything else, or a formula DV4 refuses, reads as nothing.
    expect(formulaInLines(["verdict create derived", "market", market, "formula all"])).toBeNull();
    expect(formulaInLines(["verdict create derived", "market", market, "formula all", "leg void", A])).toBeNull();
    expect(formulaInLines(["verdict create derived", "market", market, "formula all", "leg yes", A, "leg no", A])).toBeNull();
    expect(formulaInLines(["verdict create derived", "market", market, "formula given", "condition yes", A, "market", B, "extra"])).toBeNull();
    expect(formulaInLines(["verdict propose", "market", market])).toBeNull();
  });

  it("the question names every leg and its rule, and a range of two ADA/USD thresholds reads as a range", () => {
    const at = Date.parse("2026-12-20T12:00:00Z");
    const lo = adaUsdQuestion("0.11", at);
    const hi = adaUsdQuestion("0.13", at);
    const q = derivedQuestion(rangeFormula(A, B), [{ marketId: A, question: lo }, { marketId: B, question: hi }], "ab".repeat(28));
    expect(q.title).toBe("Will ADA/USD be at or above 0.11 and below 0.13 USD at 2026-12-20 12:00 UTC?");
    expect(q.description).toContain(`Leg 1: market ${A} on Yes. Leg 2: market ${B} on No.`);
    expect(q.description).toContain("ab".repeat(28));
    expect(q.sources).toEqual([`Verdict market ${A}: ${lo.title}`, `Verdict market ${B}: ${hi.title}`]);
    // Thresholds on different minutes are not a range: the legs are stated one by one.
    const other = derivedQuestion(rangeFormula(A, B), [{ marketId: A, question: lo }, { marketId: B, question: adaUsdQuestion("0.13", at + 60_000) }], "ab".repeat(28));
    expect(other.title).toBe(`Will "${lo.title}" end Yes and "${adaUsdQuestion("0.13", at + 60_000).title}" end No?`);
    const combo = derivedQuestion(comboFormula([{ marketId: A, side: "Yes" }, { marketId: B, side: "Yes" }, { marketId: C, side: "No" }]), [], "ab".repeat(28));
    expect(combo.title).toBe(`Will all 3 of these hold: market ${A} ends Yes; market ${B} ends Yes; market ${C} ends No?`);
    const given = derivedQuestion(givenFormula(A, B), [{ marketId: B, question: "Will it rain?" }], "ab".repeat(28));
    expect(given.title).toBe(`If market ${A} ends Yes, will "Will it rain?" end Yes?`);
    expect(given.voidRule).toBe(`Void when market ${A} ends No or Void, and when market ${B} ends Void.`);
    // The document hashes like any other question.
    expect(questionText(given)).toContain("Will it rain?");
  });

  it("the timeline closes trading with the earliest leg and times out only after every leg can have a result", () => {
    const cfg = { minTradingWindow: 10_000, minResolutionWindow: 10_000, challengeWindow: 60_000, minClaimWindow: 30_000 };
    const leg = (cutoff: number, timeout: number) => ({ cutoff, resolutionTimeout: timeout, challengeWindow: 60_000, claimDeadline: timeout + 600_000 }) as MarketDatum;
    const legs = [leg(500_000, 510_000), leg(700_000, 710_000)];
    const t = derivedTimeline(cfg, 0, legs, { ttlMs: 60_000 });
    expect(t.cutoff).toBe(500_000);
    expect(t.resolveAfter).toBe(500_000);
    expect(legsSettleBy(legs)).toBe(830_000);
    expect(t.resolutionTimeout).toBe(840_000);
    expect(t.claimDeadline).toBe(840_000 + 120_000 + 30_000);
    expect(() => checkDerivedTimeline(t, legs)).not.toThrow();
    expect(() => checkDerivedTimeline({ resolutionTimeout: 830_000 }, legs)).toThrow(/every leg has a result/);
    expect(() => checkDerivedTimeline({ resolutionTimeout: 1_200_000 }, legs)).toThrow(/claim deadline/);
  });

  it("the timeline never trades past the earliest leg's cutoff: a trading window may only shorten it, and a leg closing too soon is refused", () => {
    const cfg = { minTradingWindow: 10_000, minResolutionWindow: 10_000, challengeWindow: 60_000, minClaimWindow: 30_000 };
    const leg = (cutoff: number, timeout: number) => ({ cutoff, resolutionTimeout: timeout, challengeWindow: 60_000, claimDeadline: timeout + 600_000 }) as MarketDatum;
    const legs = [leg(500_000, 510_000), leg(700_000, 710_000)];
    // A shorter trading window closes sooner, and resolution waits for the legs all the same.
    const short = derivedTimeline(cfg, 0, legs, { ttlMs: 60_000, tradingMs: 100_000 });
    expect(short.cutoff).toBe(160_000);
    expect(short.resolutionTimeout).toBe(840_000);
    // An hour of trading would go on after leg a closes (and is observed, proposed, final).
    expect(() => derivedTimeline(cfg, 0, legs, { ttlMs: 60_000, tradingMs: 3_600_000 })).toThrow(/Trading must close by 1970-01-01T00:08:20.000Z/);
    // Leg a closes a second from now: this market cannot open and close before it.
    expect(() => derivedTimeline(cfg, 499_000, legs, { ttlMs: 60_000 })).toThrow(/A leg closes at 1970-01-01T00:08:20.000Z, before this market could/);
    // Leg a has closed already.
    expect(() => derivedTimeline(cfg, 505_000, legs, { ttlMs: 60_000 })).toThrow(/A leg closes at .* its answer could be known/);
    // Exactly the soonest this market could close is still allowed.
    expect(derivedTimeline(cfg, 430_000, legs, { ttlMs: 60_000 }).cutoff).toBe(500_000);
  });
});

describe("derived markets on the TxEmulator", () => {
  let base: World;
  beforeAll(async () => {
    base = await setupWorld();
  }, 120_000);

  const resolverKey = (w: World) => ({ kind: "key" as const, keyHash: w.resolver.pkh });

  /** `n` markets resolved by the resolver's key: the legs. */
  async function legs(w: World, n: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push((await createMarket(w)).marketId);
    return ids;
  }

  /** A market resolved by `formula`'s instance, created as the SDK does it, with `k` sets minted by trader 0. */
  async function derivedMarket(w: World, formula: Formula, opts: { k?: bigint; registered?: boolean } = {}) {
    const d = derivedScripts(w.ctx, formula);
    const legUtxos = await Promise.all(formulaMarketIds(formula).map((m) => market(w, m)));
    const settings = await w.config();
    const now = w.now();
    const timeline = derivedTimeline(settings.datum.current, now, legUtxos.map((l) => l.datum), { ttlMs: TTL });
    const question = derivedQuestion(formula, [], d.hash);
    const seed = walletUtxos(w, w.creator).find((u) => u.output.amount.length === 1)!;
    const a = createDerivedMarketParts(w.ctx, d, {
      seed,
      settings,
      terms: { questionHash: questionHash(questionText(question)), collateral: w.tusd, unit: UNIT, ...timeline, resolver: derivedResolver(d.hash), creator: w.creator.address },
      now,
      ttlMs: TTL,
      legs: legUtxos,
      registered: opts.registered,
    });
    // No resolver key signs: the creator alone.
    await w.send(w.creator, a);
    const trader = w.traders[0]!;
    if (opts.k) {
      await faucet(w, trader, 1_000_000_000n);
      await mintSets(w, trader, a.marketId, opts.k);
    }
    return { d, marketId: a.marketId, trader };
  }

  /** The resolver proposes `outcome` on a leg; returns when it is final. */
  async function proposeLeg(w: World, marketId: string, outcome: Outcome): Promise<number> {
    const m = await market(w, marketId);
    w.advanceTo(m.datum.resolveAfter);
    const a = proposeResolutionParts(w.ctx, { market: m, outcome, auth: resolverKey(w), now: w.now(), ttlMs: TTL });
    await w.send(w.resolver, a);
    return a.finalizeAfter;
  }

  const read = (w: World, ids: string[]) => Promise.all(ids.map((m) => market(w, m)));

  /** A proposal of the derived market built without the SDK's checks: `refs` read, the instance run, from `from`. */
  function forcedPropose(w: World, d: DerivedScripts, m: MarketUtxo, outcome: Outcome, refs: UTxO[], from?: number): Action {
    const a = proposeResolutionParts(w.ctx, {
      market: m,
      outcome,
      auth: { kind: "parts", parts: [...refs.map((utxo) => referenceInput({ utxo })), derivedWithdrawal(d)] },
      now: w.now(),
      ttlMs: TTL,
    });
    return from === undefined ? a : { ...a, window: { ...a.window, from } };
  }

  /** Propose with the SDK as `who` (anyone), then let the derived market's own challenge window pass. */
  async function proposeDerived(w: World, d: DerivedScripts, marketId: string, who: Key) {
    const m = await market(w, marketId);
    const a = derivedProposeParts(w.ctx, d, { market: m, legs: await read(w, formulaMarketIds(d.formula)), now: w.now(), ttlMs: TTL });
    await w.send(who, a);
    return a;
  }

  async function redeemAll(w: World, marketId: string, who: Key): Promise<bigint> {
    const m = await market(w, marketId);
    const held = positions(w, who, marketId);
    const before = tusdOf(w, who);
    await w.send(who, redeemParts(w.ctx, { market: m, pools: await pools(w, marketId), yes: held.yes, no: held.no, now: w.now(), ttlMs: TTL }));
    return tusdOf(w, who) - before;
  }

  const rejectedBy = (fs: { label?: string }[]) => fs.map((f) => f.label);

  it("a combo of two legs: both end Yes, anyone proposes Yes, it is final after its own challenge window, and Yes redeems", async () => {
    const w = await base.fork();
    const [a, b] = await legs(w, 2);
    const f = comboFormula([
      { marketId: a!, side: "Yes" },
      { marketId: b!, side: "Yes" },
    ]);
    const { d, marketId, trader } = await derivedMarket(w, f, { k: 5n });
    let m = await market(w, marketId);
    expect(m.datum.resolver).toEqual({ kind: "single", credential: { kind: "script", hash: d.hash } });
    // The legs close trading before it: the derived market's cutoff is theirs.
    expect(m.datum.cutoff).toBe((await market(w, a!)).datum.cutoff);

    // Open legs decide nothing.
    w.advanceTo(m.datum.resolveAfter);
    const open = await read(w, [a!, b!]);
    expect(() => derivedProposeParts(w.ctx, d, { market: m, legs: open, now: w.now() })).toThrow(/do not decide it yet .*open until/);
    // Proposed Yes, but still in their challenge windows.
    const fa = await proposeLeg(w, a!, "Yes");
    const fb = await proposeLeg(w, b!, "Yes");
    const proposed = await read(w, [a!, b!]);
    expect(() => derivedProposeParts(w.ctx, d, { market: m, legs: proposed, now: w.now() })).toThrow(/proposed Yes, final from/);

    w.advanceTo(Math.max(fa, fb) + 1000);
    const p = await proposeDerived(w, d, marketId, w.traders[2]!);
    expect(p.outcome).toBe("Yes");
    m = await market(w, marketId);
    expect(m.datum.status).toEqual({ kind: "Proposed", outcome: "Yes", finalizeAfter: p.finalizeAfter });
    // The derived market has its own challenge window.
    expect(() => redeemParts(w.ctx, { market: m, pools: [], yes: 5n, no: 0n, now: w.now() })).toThrow(/not valid yet|not final/i);

    w.advanceTo(p.finalizeAfter + 1000);
    expect(await redeemAll(w, marketId, trader)).toBe(5n * UNIT);
    expect(positions(w, trader, marketId)).toEqual({ yes: 0n, no: 0n });
  });

  it("a range: the low threshold ends Yes and the high one No, so Yes; the guardian may still veto and decide", async () => {
    const w = await base.fork();
    const [low, high] = await legs(w, 2);
    const { d, marketId, trader } = await derivedMarket(w, rangeFormula(low!, high!), { k: 4n });
    const fl = await proposeLeg(w, low!, "Yes");
    const fh = await proposeLeg(w, high!, "No");
    w.advanceTo(Math.max(fl, fh) + 1000);
    const p = await proposeDerived(w, d, marketId, w.traders[1]!);
    expect(p.outcome).toBe("Yes");

    let m = await market(w, marketId);
    const v = vetoParts(w.ctx, { market: m, auth: guardians(w), now: w.now(), ttlMs: TTL });
    await w.send(w.guardians[0]!, v);
    m = await market(w, marketId);
    expect(m.datum.status).toEqual({ kind: "Disputed", proposed: "Yes", decideBy: v.decideBy });
    await w.send(w.guardians[0]!, arbitrateParts(w.ctx, { market: m, outcome: "Yes", auth: guardians(w), now: w.now(), ttlMs: TTL }));
    expect((await market(w, marketId)).datum.status).toEqual({ kind: "Decided", outcome: "Yes" });
    expect(await redeemAll(w, marketId, trader)).toBe(4n * UNIT);
  });

  it("a range is No as soon as the low threshold ends No, reading that leg alone while the high one is still open", async () => {
    const w = await base.fork();
    const [low, high] = await legs(w, 2);
    const { d, marketId, trader } = await derivedMarket(w, rangeFormula(low!, high!), { k: 3n });
    const fl = await proposeLeg(w, low!, "No");
    w.advanceTo(fl + 1000);
    expect((await market(w, high!)).datum.status.kind).toBe("Open");
    const prop = derivedProposal(d.formula, await read(w, [low!, high!]), w.now());
    expect(prop.outcome).toBe("No");
    expect(prop.outcome !== null && prop.legs.map((l) => l.datum.marketId)).toEqual([low]);
    const p = await proposeDerived(w, d, marketId, w.traders[2]!);
    expect(p.outcome).toBe("No");
    w.advanceTo(p.finalizeAfter + 1000);
    // Trader 0 holds 3 YES and 3 NO: NO pays the unit, YES nothing.
    expect(await redeemAll(w, marketId, trader)).toBe(3n * UNIT);
  });

  it("a conditional: Void when its condition fails, reading the condition alone; otherwise its market's outcome", async () => {
    const w = await base.fork();
    const [cond, then] = await legs(w, 2);
    const { d, marketId, trader } = await derivedMarket(w, givenFormula(cond!, then!), { k: 4n });

    // The condition ends No: Void, before the other market has a result.
    const failed = await w.fork();
    const fc = await proposeLeg(failed, cond!, "No");
    failed.advanceTo(fc + 1000);
    const prop = derivedProposal(d.formula, await read(failed, [cond!, then!]), failed.now());
    expect(prop.outcome === "Void" && prop.legs.map((l) => l.datum.marketId)).toEqual([cond]);
    const pv = await proposeDerived(failed, d, marketId, failed.traders[2]!);
    expect(pv.outcome).toBe("Void");
    failed.advanceTo(pv.finalizeAfter + 1000);
    // Void pays half the unit per token: 8 tokens, 4 units.
    expect(await redeemAll(failed, marketId, trader)).toBe(4n * UNIT);

    // The condition ends Yes: the outcome is the other market's, No.
    const f1 = await proposeLeg(w, cond!, "Yes");
    const f2 = await proposeLeg(w, then!, "No");
    w.advanceTo(Math.max(f1, f2) + 1000);
    const pn = await proposeDerived(w, d, marketId, w.traders[2]!);
    expect(pn.outcome).toBe("No");
    w.advanceTo(pn.finalizeAfter + 1000);
    expect(await redeemAll(w, marketId, trader)).toBe(4n * UNIT);
  });

  it("a leg that times out counts as Void: a combo whose other leg ended Yes is Void", async () => {
    const w = await base.fork();
    const [a, b] = await legs(w, 2);
    const { d, marketId, trader } = await derivedMarket(w, comboFormula([{ marketId: a!, side: "Yes" }, { marketId: b!, side: "Yes" }]), { k: 2n });
    await proposeLeg(w, a!, "Yes");
    const lb = await market(w, b!);
    w.advanceTo(lb.datum.resolutionTimeout + 2 * lb.datum.challengeWindow);
    const p = await proposeDerived(w, d, marketId, w.traders[2]!);
    expect(p.outcome).toBe("Void");
    w.advanceTo(p.finalizeAfter + 1000);
    expect(await redeemAll(w, marketId, trader)).toBe(2n * UNIT);
  });

  it("creation refuses legs that are not markets here, its own id as a leg, legs that already decide it, and a timeline they could outlast", async () => {
    const w = await base.fork();
    const [a, b] = await legs(w, 2);
    const f = comboFormula([{ marketId: a!, side: "Yes" }, { marketId: b!, side: "Yes" }]);
    const d = derivedScripts(w.ctx, f);
    const settings = await w.config();
    const legUtxos = await read(w, [a!, b!]);
    const seed = walletUtxos(w, w.creator).find((u) => u.output.amount.length === 1)!;
    const timeline = derivedTimeline(settings.datum.current, w.now(), legUtxos.map((l) => l.datum), { ttlMs: TTL });
    const terms = { questionHash: questionHash("q"), collateral: w.tusd, unit: UNIT, ...timeline, resolver: derivedResolver(d.hash), creator: w.creator.address };
    const make = (p: Partial<Parameters<typeof createDerivedMarketParts>[2]>, dd: DerivedScripts = d) =>
      createDerivedMarketParts(w.ctx, dd, { seed, settings, terms, now: w.now(), ttlMs: TTL, legs: legUtxos, ...p });
    expect(() => make({ legs: legUtxos.slice(0, 1) })).toThrow(/was not found in this deployment/);
    // A copy of a leg's datum that is not at the outcome address with its beacon.
    const copy = { ...legUtxos[1]!, utxo: { ...legUtxos[1]!.utxo, output: { ...legUtxos[1]!.utxo.output, address: w.creator.address } } };
    expect(() => make({ legs: [legUtxos[0]!, copy] })).toThrow(/is not a market of this deployment/);
    const self = derivedScripts(w.ctx, comboFormula([{ marketId: a!, side: "Yes" }, { marketId: nftNameFromRef(seed.input), side: "Yes" }]));
    expect(() => make({}, self)).toThrow(/its own leg/);
    expect(() => make({ terms: { ...terms, resolutionTimeout: legsSettleBy(legUtxos.map((l) => l.datum)) } })).toThrow(/every leg has a result/);
    const late = Math.min(...legUtxos.map((l) => l.datum.claimDeadline)) + 1;
    expect(() => make({ terms: { ...terms, resolutionTimeout: late, claimDeadline: late + 1_000_000 } })).toThrow(/claim deadline/);
    // Once a leg ends on the other side the combo is decided: nothing to trade.
    const fa = await proposeLeg(w, a!, "No");
    w.advanceTo(fa + 1000);
    const later = await read(w, [a!, b!]);
    const seed2 = walletUtxos(w, w.creator).find((u) => u.output.amount.length === 1)!;
    expect(() => createDerivedMarketParts(w.ctx, d, { seed: seed2, settings, terms, now: w.now(), ttlMs: TTL, legs: later })).toThrow(
      /already decide this market \(No\)/,
    );
    // The SDK refuses to propose for a market that names another resolver.
    const plain = await market(w, b!);
    expect(() => derivedProposeParts(w.ctx, d, { market: plain, legs: later, now: w.now() })).toThrow(/not resolved by this formula/);
  });

  it("creation refuses a cutoff after the earliest leg's and a leg that has closed, so the market never trades on a known answer", async () => {
    const w = await base.fork();
    const [a, b] = await legs(w, 2);
    const f = comboFormula([{ marketId: a!, side: "Yes" }, { marketId: b!, side: "Yes" }]);
    const d = derivedScripts(w.ctx, f);
    const settings = await w.config();
    const seedOf = () => walletUtxos(w, w.creator).find((u) => u.output.amount.length === 1)!;
    const termsAt = (t: ReturnType<typeof derivedTimeline>) => ({ questionHash: questionHash("q"), collateral: w.tusd, unit: UNIT, ...t, resolver: derivedResolver(d.hash), creator: w.creator.address });
    let legUtxos = await read(w, [a!, b!]);
    const la = legUtxos[0]!.datum;
    // An hour of trading: the SDK's timeline refuses it, and so does creation given such terms.
    expect(() => derivedTimeline(settings.datum.current, w.now(), legUtxos.map((l) => l.datum), { ttlMs: TTL, tradingMs: 3_600_000 })).toThrow(/Trading must close by/);
    const t = derivedTimeline(settings.datum.current, w.now(), legUtxos.map((l) => l.datum), { ttlMs: TTL });
    const hour = { ...t, cutoff: la.cutoff + 3_600_000, resolveAfter: la.cutoff + 3_600_000 };
    expect(() => createDerivedMarketParts(w.ctx, d, { seed: seedOf(), settings, terms: termsAt(hour), now: w.now(), ttlMs: TTL, legs: legUtxos })).toThrow(
      /Trading must close by the earliest leg's cutoff/,
    );
    // One second before leg a closes: no timeline, and the leg's own terms cannot be reused.
    w.advanceTo(la.cutoff - 1_000);
    legUtxos = await read(w, [a!, b!]);
    expect(() => derivedTimeline(settings.datum.current, w.now(), legUtxos.map((l) => l.datum), { ttlMs: TTL })).toThrow(/A leg closes at .* before this market could/);
    expect(() => createDerivedMarketParts(w.ctx, d, { seed: seedOf(), settings, terms: termsAt(t), now: w.now(), ttlMs: TTL, legs: legUtxos })).toThrow(/Window closed/);
    // Five seconds after leg a closed, while it is still Open (observed, not yet proposed).
    w.advanceTo(la.cutoff + 5_000);
    legUtxos = await read(w, [a!, b!]);
    expect(legUtxos[0]!.datum.status.kind).toBe("Open");
    expect(() => derivedTimeline(settings.datum.current, w.now(), legUtxos.map((l) => l.datum), { ttlMs: TTL })).toThrow(/A leg closes at/);
    expect(() => createDerivedMarketParts(w.ctx, d, { seed: seedOf(), settings, terms: termsAt(t), now: w.now(), ttlMs: TTL, legs: legUtxos })).toThrow(/A leg closed at/);
  });

  it("A47 (DV2): a forged leg, the leg's datum without its beacon at the outcome address or at a key address, gives no result", async () => {
    const w = await base.fork();
    const [a, b] = await legs(w, 2);
    const { d, marketId } = await derivedMarket(w, comboFormula([{ marketId: a!, side: "Yes" }, { marketId: b!, side: "Yes" }]));
    // Leg b ends No, so the combo is No; a forger writes b's datum as decided Yes.
    const fa = Math.max(await proposeLeg(w, a!, "Yes"), await proposeLeg(w, b!, "No"));
    const lb = (await market(w, b!)).datum;
    const forged = marketDatumToData({ ...lb, status: { kind: "Decided", outcome: "Yes" } });
    const attacker = w.traders[1]!;
    const sent = await w.send(attacker, {
      window: {},
      parts: [
        output({ label: "atOutcome", address: w.scripts.outcome.address, value: { lovelace: 3_000_000n }, datum: { type: "inline", data: forged } }),
        output({ label: "atKey", address: attacker.address, value: { lovelace: 3_000_000n }, datum: { type: "inline", data: forged } }),
      ],
    });
    const fakes = [...w.em.utxos({ address: w.scripts.outcome.address }), ...walletUtxos(w, attacker)].filter((u) => u.input.txHash === sent.txHash && u.output.plutusData);
    expect(fakes).toHaveLength(2);
    w.advanceTo(fa + 1000);
    const m = await market(w, marketId);
    const la = (await market(w, a!)).utxo;
    for (const fake of fakes) {
      const where = fake.output.address === attacker.address ? "at a key address" : "at the outcome address";
      expect(rejectedBy(await w.reject(attacker, forcedPropose(w, d, m, "Yes", [la, fake]), `DV2: leg b's datum decided Yes without its beacon, ${where}`))).toContain("derived");
    }
    // The SDK takes only authentic legs.
    const withFake = [...(await read(w, [a!])), { utxo: fakes[0]!, datum: { ...lb, status: { kind: "Decided" as const, outcome: "Yes" as const } } }];
    expect(() => derivedProposeParts(w.ctx, d, { market: m, legs: withFake, now: w.now() })).toThrow(/is not a market of this deployment/);
    // Control: with b's real result the proposal lands, and it is No.
    expect((await proposeDerived(w, d, marketId, attacker)).outcome).toBe("No");
  });

  it("A48 (DV2): a leg still open, or proposed but in its challenge window, gives no result", async () => {
    const w = await base.fork();
    const [a, b] = await legs(w, 2);
    const { d, marketId } = await derivedMarket(w, comboFormula([{ marketId: a!, side: "Yes" }, { marketId: b!, side: "Yes" }]));
    w.advanceTo((await market(w, a!)).datum.resolveAfter);
    const who = w.traders[1]!;
    const forced = async (from?: number) => {
      const [la, lb] = await read(w, [a!, b!]);
      return forcedPropose(w, d, await market(w, marketId), "Yes", [la!.utxo, lb!.utxo], from);
    };
    expect(rejectedBy(await w.reject(who, await forced(), "DV2: proposing Yes while both legs are still open"))).toContain("derived");
    const fa = await proposeLeg(w, a!, "Yes");
    expect(rejectedBy(await w.reject(who, await forced(), "DV2: proposing Yes while leg a's proposal can still be vetoed and leg b is open"))).toContain("derived");
    const fb = await proposeLeg(w, b!, "Yes");
    expect(rejectedBy(await w.reject(who, await forced(), "DV2: proposing Yes while both legs' proposals can still be vetoed"))).toContain("derived");
    // The lower bound is what counts: one inside b's challenge window is refused even once the window has passed.
    w.advanceTo(Math.max(fa, fb) + 1000);
    expect(rejectedBy(await w.reject(who, await forced(fb - 1000), "DV2: a lower bound inside leg b's challenge window"))).toContain("derived");
    expect((await proposeDerived(w, d, marketId, who)).outcome).toBe("Yes");
  });

  it("A49 (DV3): an outcome the formula does not give from its legs is refused", async () => {
    const w = await base.fork();
    const [a, b, c] = await legs(w, 3);
    const combo = await derivedMarket(w, comboFormula([{ marketId: a!, side: "Yes" }, { marketId: b!, side: "Yes" }]));
    const given = await derivedMarket(w, givenFormula(a!, c!));
    const f = Math.max(await proposeLeg(w, a!, "Yes"), await proposeLeg(w, b!, "Yes"), await proposeLeg(w, c!, "No"));
    w.advanceTo(f + 1000);
    const [la, lb, lc] = await read(w, [a!, b!, c!]);
    const who = w.traders[1]!;
    for (const o of ["No", "Void"] as const) {
      expect(rejectedBy(await w.reject(who, forcedPropose(w, combo.d, await market(w, combo.marketId), o, [la!.utxo, lb!.utxo]), `DV3: proposing ${o} for a combo whose legs both ended Yes`))).toContain("derived");
    }
    // A conditional whose condition held follows its market (No), not the condition.
    for (const o of ["Yes", "Void"] as const) {
      expect(rejectedBy(await w.reject(who, forcedPropose(w, given.d, await market(w, given.marketId), o, [la!.utxo, lc!.utxo]), `DV3: proposing ${o} for a conditional whose market ended No`))).toContain("derived");
    }
    // Leaving a leg out does not let a proposer pick: with b unread the combo is undecided.
    expect(rejectedBy(await w.reject(who, forcedPropose(w, combo.d, await market(w, combo.marketId), "Void", [la!.utxo]), "DV3: proposing Void with leg b left unread"))).toContain("derived");
    expect((await proposeDerived(w, combo.d, combo.marketId, who)).outcome).toBe("Yes");
    expect((await proposeDerived(w, given.d, given.marketId, who)).outcome).toBe("No");
  });

  it("A50 (DV2): a leg read from another deployment, under another policy and address, gives no result", async () => {
    const w = await base.fork();
    const [a, b] = await legs(w, 2);
    const { d, marketId } = await derivedMarket(w, comboFormula([{ marketId: a!, side: "Yes" }, { marketId: b!, side: "Yes" }]));
    const fa = Math.max(await proposeLeg(w, a!, "Yes"), await proposeLeg(w, b!, "No"));
    // Leg b ends No. A look-alike deployment: its own policy mints a beacon
    // named like leg b, and its market at its own address says b was decided Yes.
    const attacker = w.traders[1]!;
    const policy: NativeScript = { type: "sig", keyHash: attacker.pkh };
    const other = resolveNativeScriptHash(policy);
    const otherAddress = serializeAddressObj(scriptAddress(other), 0);
    const lb = (await market(w, b!)).datum;
    const forged = marketDatumToData({ ...lb, status: { kind: "Decided", outcome: "Yes" } });
    const sent = await w.send(attacker, {
      window: {},
      parts: [
        mint.native({ script: policy, assets: { [b!]: 2n } }),
        guard.pubKey({ keyHash: attacker.pkh }),
        output({ label: "theirs", address: otherAddress, value: { lovelace: 3_000_000n, [other + b!]: 1n }, datum: { type: "inline", data: forged } }),
        output({ label: "ours", address: w.scripts.outcome.address, value: { lovelace: 3_000_000n, [other + b!]: 1n }, datum: { type: "inline", data: forged } }),
      ],
    });
    const theirs = w.em.utxos({ address: otherAddress }).find((u) => u.input.txHash === sent.txHash)!;
    const ours = w.em.utxos({ address: w.scripts.outcome.address }).find((u) => u.input.txHash === sent.txHash)!;
    w.advanceTo(fa + 1000);
    const m = await market(w, marketId);
    const la = (await market(w, a!)).utxo;
    expect(rejectedBy(await w.reject(attacker, forcedPropose(w, d, m, "Yes", [la, theirs]), "DV2: leg b from another deployment's outcome address and policy"))).toContain("derived");
    expect(rejectedBy(await w.reject(attacker, forcedPropose(w, d, m, "Yes", [la, ours]), "DV2: another policy's beacon for leg b at this outcome address"))).toContain("derived");
    expect((await proposeDerived(w, d, marketId, attacker)).outcome).toBe("No");
  });

  it("A51 (DV1): one run of the instance proposes one market, so two markets on the same formula need two transactions", async () => {
    const w = await base.fork();
    const [a, b] = await legs(w, 2);
    const f = comboFormula([{ marketId: a!, side: "Yes" }, { marketId: b!, side: "Yes" }]);
    const one = await derivedMarket(w, f);
    // The instance is registered once, by the earlier creation.
    const other = await derivedMarket(w, f, { registered: true });
    expect(other.d.hash).toBe(one.d.hash);
    const fl = Math.max(await proposeLeg(w, a!, "Yes"), await proposeLeg(w, b!, "Yes"));
    w.advanceTo(fl + 1000);
    const [la, lb] = await read(w, [a!, b!]);
    const m1 = await market(w, one.marketId);
    const m2 = await market(w, other.marketId);
    const who = w.traders[1]!;
    const both: Action[] = [
      forcedPropose(w, one.d, m1, "Yes", [la!.utxo, lb!.utxo]),
      proposeResolutionParts(w.ctx, { market: m2, outcome: "No", auth: { kind: "parts", parts: [] }, now: w.now(), ttlMs: TTL }),
    ];
    expect(rejectedBy(await w.reject(who, both, "DV1: two derived markets proposed in one transaction"))).toContain("derived");
    expect((await proposeDerived(w, one.d, one.marketId, who)).outcome).toBe("Yes");
    expect((await proposeDerived(w, other.d, other.marketId, who)).outcome).toBe("Yes");
  });

  it("A52 (PR3): an instance the attacker registered, whose own leg decides it, cannot propose a market it does not resolve", async () => {
    const w = await base.fork();
    const attacker = w.traders[1]!;
    // The attacker's instance: a combo of leg c alone, which ends Yes.
    const [c] = await legs(w, 1);
    const d2 = derivedScripts(w.ctx, comboFormula([{ marketId: c!, side: "Yes" }]));
    await w.send(attacker, registerDerivedParts(d2));
    w.advanceTo((await proposeLeg(w, c!, "Yes")) + 1000);
    // The market: a combo of a and b, both still open when it can be proposed.
    const [a, b] = await legs(w, 2);
    const { d, marketId } = await derivedMarket(w, comboFormula([{ marketId: a!, side: "Yes" }, { marketId: b!, side: "Yes" }]));
    expect(d2.hash).not.toBe(d.hash);
    const m = await market(w, marketId);
    w.advanceTo(m.datum.resolveAfter);
    const lc = await market(w, c!);
    expect(derivedProposal(d2.formula, [lc], w.now()).outcome).toBe("Yes");
    expect(derivedProposal(d.formula, await read(w, [a!, b!]), w.now()).outcome).toBeNull();
    const failures = await w.reject(attacker, forcedPropose(w, d2, m, "Yes", [lc.utxo]), "PR3: the market proposed Yes through another derived instance, whose own leg ended Yes");
    // The attacker's instance passes; the market refuses, as its resolver did not authorize the proposal.
    expect(rejectedBy(failures)).toEqual(["market"]);
    // Control: once a and b end Yes, the market's own instance proposes it.
    const f = Math.max(await proposeLeg(w, a!, "Yes"), await proposeLeg(w, b!, "Yes"));
    w.advanceTo(f + 1000);
    expect((await proposeDerived(w, d, marketId, attacker)).outcome).toBe("Yes");
  });
});

afterAll(() => writeAttackReport("derived", "off-chain/src/verdict/derived.test.ts"));
