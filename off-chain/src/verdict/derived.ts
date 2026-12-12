// Derived markets: markets resolved by other markets' final results.
//
// A derived market names `Single(Script(derived(outcome_policy, formula)))`
// as its resolver. Once its legs decide the formula, anyone may propose the
// outcome it gives: the proposal reads the legs as reference inputs and runs
// the instance as a withdraw-0, which checks the outcome against them
// (DV1-DV4). Nothing off chain is consulted, so the keeper and anyone else
// compute the same outcome here as the script does.
//
//   combo        AllOf: Yes when every leg ends on its side, No as soon as one
//                ends on the other side, otherwise Void
//   range        a combo of two threshold markets: "above low" Yes, "above high" No
//   conditional  Given: if the condition ends on its side, as the market ends;
//                otherwise Void
//
// A leg's result is its effective resolution (`effective`): final gives its
// outcome, timed out gives Void, pending gives none. See `derived` in
// spec/verdict.md §5. Browser-safe.

import { type Data, mConStr0, mConStr1, message, type PlutusScript, referenceInput, withdrawal } from "@meshsdk/core";
import { nftNameFromRef, registerWithdrawalScript } from "@contracts-library/meshjs";

import { outcomeToData } from "./codec.js";
import {
  type Action,
  createMarketParts,
  FROM_SLACK_MS,
  lowerBound,
  marketTimeline,
  proposeResolutionParts,
  type VerdictContext,
} from "./parts.js";
import type { QuestionDoc } from "./question.js";
import { effective, type MarketUtxo, type Side } from "./readers.js";
import { adaUsdTerms } from "./resolution.js";
import { derivedScript } from "./scripts.js";
import type { MarketConfig, MarketDatum, Outcome, Resolver } from "./types.js";

/** A market of this deployment, and the side the formula asks of it. */
export type Leg = { marketId: string; side: Side };

/** How a derived market's outcome follows from its legs (`derive.Formula` on chain). */
export type Formula =
  | { kind: "allOf"; legs: Leg[] }
  | { kind: "given"; condition: Leg; market: string };

/** The most legs a combo may have (DV4). */
export const MAX_LEGS = 8;

const HEX32 = /^[0-9a-f]{64}$/;

/** A combo of legs, each on its side. */
export function comboFormula(legs: Leg[]): Formula {
  return { kind: "allOf", legs: legs.map((l) => ({ marketId: l.marketId.toLowerCase(), side: l.side })) };
}

/** "At or above low and below high": the "above low" market ends Yes and the "above high" market ends No. */
export function rangeFormula(aboveLow: string, aboveHigh: string): Formula {
  return comboFormula([
    { marketId: aboveLow, side: "Yes" },
    { marketId: aboveHigh, side: "No" },
  ]);
}

/** If `condition` ends on `side`, as `market` ends; otherwise Void. */
export function givenFormula(condition: string, market: string, side: Side = "Yes"): Formula {
  return { kind: "given", condition: { marketId: condition.toLowerCase(), side }, market: market.toLowerCase() };
}

/** Every market id the formula names, in order. */
export function formulaMarketIds(f: Formula): string[] {
  return f.kind === "allOf" ? f.legs.map((l) => l.marketId) : [f.condition.marketId, f.market];
}

/** Refuse what DV4 refuses: no legs or more than MAX_LEGS, a side other than Yes or No, a malformed id, a market named twice. */
export function checkFormula(f: Formula): void {
  if (f.kind === "allOf") {
    if (f.legs.length === 0) throw new Error("A combo needs at least one leg");
    if (f.legs.length > MAX_LEGS) throw new Error(`A combo has at most ${MAX_LEGS} legs, not ${f.legs.length}`);
  }
  const sides = f.kind === "allOf" ? f.legs.map((l) => l.side) : [f.condition.side];
  for (const s of sides) if (s !== "Yes" && s !== "No") throw new Error(`A leg's side is Yes or No, not ${String(s)}`);
  const ids = formulaMarketIds(f);
  for (const m of ids) if (!HEX32.test(m)) throw new Error(`Not a market id (32 bytes, lower-case hex): ${m}`);
  if (new Set(ids).size !== ids.length) throw new Error("A market appears twice in the formula");
}

const legData = (l: Leg): Data => mConStr0([l.marketId.toLowerCase(), outcomeToData(l.side)]);

/** The formula as the script parameter: AllOf = Constr 0 [legs], Given = Constr 1 [condition, market]. */
export function formulaToData(f: Formula): Data {
  return f.kind === "allOf" ? mConStr0([f.legs.map(legData)]) : mConStr1([legData(f.condition), f.market.toLowerCase()]);
}

// ------------------------------------------------------------------ the rule (DV2, DV3)

/** A leg's result at `lo` (DV2): final gives its outcome, timed out gives Void, pending gives null. */
export function legResult(md: MarketDatum, lo: number | null): Outcome | null {
  const e = effective(md.status, md.resolutionTimeout, lo);
  if (e.kind === "Final") return e.outcome;
  if (e.kind === "TimedOut") return "Void";
  return null;
}

/**
 * From when a market's present status gives it a result (the lower bound at
 * which `legResult` stops being null): a decision at once, a proposal from
 * the end of its challenge window, a dispute from its deadline, an Open
 * market from just after its timeout. The chain may move a proposal or an
 * Open market before then, which a new read shows.
 */
export function resultFrom(md: MarketDatum): number {
  const s = md.status;
  switch (s.kind) {
    case "Decided":
      return Number.MIN_SAFE_INTEGER;
    case "Proposed":
      return s.finalizeAfter;
    case "Disputed":
      return s.decideBy;
    case "Open":
      return md.resolutionTimeout + 1;
  }
}

const opposite = (s: Side): Side => (s === "Yes" ? "No" : "Yes");

/** The outcome the formula gives from the legs' results (DV3), or null while they do not decide it. */
export function decide(f: Formula, result: (marketId: string) => Outcome | null): Outcome | null {
  if (f.kind === "allOf") {
    const reads = f.legs.map((l) => ({ side: l.side, r: result(l.marketId) }));
    if (reads.some((x) => x.r === opposite(x.side))) return "No";
    if (reads.every((x) => x.r === x.side)) return "Yes";
    if (reads.every((x) => x.r !== null)) return "Void";
    return null;
  }
  const c = result(f.condition.marketId);
  if (c === null) return null;
  return c === f.condition.side ? result(f.market) : "Void";
}

export type DerivedProposal =
  | { outcome: Outcome; legs: MarketUtxo[]; from: number }
  | { outcome: null; reason: string };

/**
 * What can be proposed now: the outcome, the legs the proposal must read (the
 * fewest that decide it) and the lower bound it needs, or why nothing can be.
 * `legs` are the formula's markets as read from this deployment; a missing
 * one is unknown, as on chain.
 */
export function derivedProposal(f: Formula, legs: MarketUtxo[], now: number): DerivedProposal {
  const byId = new Map<string, MarketUtxo>();
  for (const l of legs) byId.set(l.datum.marketId.toLowerCase(), l);
  const at = (t: number) => (id: string) => {
    const l = byId.get(id);
    return l ? legResult(l.datum, t) : null;
  };
  const outcome = decide(f, at(now));
  if (outcome === null) return { outcome: null, reason: explainPending(f, byId, now) };
  // The fewest legs that decide it: one on the other side for a combo's No,
  // the condition alone for a failed conditional, otherwise every leg named.
  let needed: string[];
  if (f.kind === "allOf") {
    const against = f.legs.find((l) => at(now)(l.marketId) === opposite(l.side));
    needed = outcome === "No" && against ? [against.marketId] : f.legs.map((l) => l.marketId);
  } else {
    needed = at(now)(f.condition.marketId) === f.condition.side ? [f.condition.marketId, f.market] : [f.condition.marketId];
  }
  const used = needed.map((id) => byId.get(id)!);
  const from = Math.max(now - FROM_SLACK_MS, ...used.map((l) => resultFrom(l.datum)));
  const only = new Map(used.map((l) => [l.datum.marketId.toLowerCase(), l]));
  const check = decide(f, (id) => {
    const l = only.get(id);
    return l ? legResult(l.datum, from) : null;
  });
  if (check !== outcome) return { outcome: null, reason: `the legs read give ${check ?? "nothing"}, not ${outcome}` };
  return { outcome, legs: used, from };
}

function explainPending(f: Formula, byId: Map<string, MarketUtxo>, now: number): string {
  const parts = formulaMarketIds(f).map((id) => {
    const l = byId.get(id);
    const short = `${id.slice(0, 10)}…`;
    if (!l) return `${short} not found in this deployment`;
    const r = legResult(l.datum, now);
    if (r !== null) return `${short} ended ${r}`;
    const s = l.datum.status;
    if (s.kind === "Proposed") return `${short} proposed ${s.outcome}, final from ${new Date(s.finalizeAfter).toISOString()}`;
    if (s.kind === "Disputed") return `${short} disputed, decided by ${new Date(s.decideBy).toISOString()}`;
    return `${short} open until ${new Date(l.datum.resolutionTimeout).toISOString()}`;
  });
  return `the legs do not decide it yet (${parts.join("; ")})`;
}

// ------------------------------------------------------------------ the credential

export interface DerivedScripts {
  formula: Formula;
  script: PlutusScript;
  hash: string;
  rewardAddress: string;
}

/** The `derived` instance for this deployment's outcome policy and `formula`. */
export function derivedScripts(ctx: VerdictContext, formula: Formula): DerivedScripts {
  checkFormula(formula);
  const s = derivedScript(ctx.scripts.outcome.hash, formulaToData(formula), ctx.scripts.params.networkId);
  return { formula, script: s.script, hash: s.hash, rewardAddress: s.rewardAddress };
}

/** The resolver of a market resolved by the instance `hash`. */
export function derivedResolver(hash: string): Resolver {
  return { kind: "single", credential: { kind: "script", hash: hash.toLowerCase() } };
}

/** Is this market resolved by this instance? */
export function isDerivedMarket(md: MarketDatum, d: Pick<DerivedScripts, "hash">): boolean {
  return md.resolver.kind === "single" && md.resolver.credential.kind === "script" && md.resolver.credential.hash.toLowerCase() === d.hash.toLowerCase();
}

/** Register the instance's withdraw-0 credential (createDerivedMarketParts does this unless told it is done). */
export function registerDerivedParts(d: DerivedScripts): Action {
  return { parts: [registerWithdrawalScript(d.script)], window: {} };
}

// ------------------------------------------------------------------ timeline

type TimelineWindows = Pick<MarketConfig, "minTradingWindow" | "minResolutionWindow" | "challengeWindow" | "minClaimWindow">;
type TimelineOptions = { tradingMs?: number; resolutionMs?: number; claimMs?: number; ttlMs?: number };

/** When every leg has a result whatever happens to it: its timeout plus a veto's two challenge windows. */
export function legsSettleBy(legs: MarketDatum[]): number {
  return Math.max(...legs.map((l) => l.resolutionTimeout + 2 * l.challengeWindow));
}

const iso = (t: number) => new Date(t).toISOString();

/**
 * A derived market's timeline. Trading closes at the earliest leg's cutoff,
 * or sooner with `tradingMs`, never later: once a leg closes its answer may
 * be known (an ADA/USD leg's cutoff is its observation minute), and a market
 * still trading then could be traded on that answer. Refuses legs that close
 * sooner than this market could under the config's minimum trading window.
 * The resolution window opens at the cutoff, since nothing can be proposed
 * before the legs decide, and closes a resolution window after the last leg
 * can still change (`legsSettleBy`).
 */
export function derivedTimeline(cfg: TimelineWindows, now: number, legs: MarketDatum[], opts: TimelineOptions = {}) {
  if (legs.length === 0) throw new Error("A derived market needs its legs");
  const earliest = Math.min(...legs.map((l) => l.cutoff));
  const soonest = marketTimeline(cfg, now, { ...opts, tradingMs: undefined }).cutoff;
  if (earliest < soonest) {
    throw new Error(
      `A leg closes at ${iso(earliest)}, before this market could (${iso(soonest)} at the soonest): its answer could be known while this market trades`,
    );
  }
  let cutoff = earliest;
  if (opts.tradingMs !== undefined) {
    cutoff = marketTimeline(cfg, now, opts).cutoff;
    if (cutoff > earliest) {
      throw new Error(`Trading must close by ${iso(earliest)}, when the earliest leg closes; that trading window ends at ${iso(cutoff)}`);
    }
  }
  const resolveAfter = cutoff;
  const window = Math.max(opts.resolutionMs ?? 0, cfg.minResolutionWindow);
  const resolutionTimeout = Math.max(resolveAfter, legsSettleBy(legs)) + window;
  const claimDeadline = resolutionTimeout + 2 * cfg.challengeWindow + Math.max(opts.claimMs ?? 0, cfg.minClaimWindow);
  return { cutoff, resolveAfter, resolutionTimeout, claimDeadline };
}

/**
 * Refuse a timeline under which the derived market could fail to resolve: a
 * resolution timeout before every leg is settled, or after a leg's claim
 * deadline (from then its creator may retire it, and a retired leg cannot be
 * read).
 */
export function checkDerivedTimeline(t: { resolutionTimeout: number }, legs: MarketDatum[]): void {
  const settled = legsSettleBy(legs);
  if (t.resolutionTimeout <= settled) {
    throw new Error(`The resolution timeout must fall after ${new Date(settled).toISOString()}, when every leg has a result`);
  }
  const retire = Math.min(...legs.map((l) => l.claimDeadline));
  if (t.resolutionTimeout > retire) {
    throw new Error(
      `The resolution timeout falls after a leg's claim deadline (${new Date(retire).toISOString()}), after which that leg may be retired and can no longer be read`,
    );
  }
}

// ------------------------------------------------------------------ create and propose

/**
 * Create a market resolved by `d`: its resolver is the instance, registered
 * in the same transaction (unless `registered`), and the CreateMarket carries
 * the formula as a CIP-20 message (`formulaLines`) so a keeper anywhere can
 * rebuild it. Refuses legs it was not given or that are not markets of this
 * deployment, legs that already decide the formula, a cutoff after the
 * earliest leg's (or a leg already closed), and a timeline the legs could
 * outlast (`checkDerivedTimeline`).
 */
export function createDerivedMarketParts(
  ctx: VerdictContext,
  d: DerivedScripts,
  p: Omit<Parameters<typeof createMarketParts>[1], "knownScriptResolvers" | "allowUnverifiedResolver"> & {
    legs: MarketUtxo[];
    registered?: boolean;
  },
): ReturnType<typeof createMarketParts> {
  const ids = formulaMarketIds(d.formula);
  const marketId = nftNameFromRef(p.seed.input);
  if (ids.includes(marketId)) throw new Error("A derived market cannot be its own leg");
  checkLegs(ctx, p.legs);
  const legs = ids.map((id) => {
    const l = p.legs.find((x) => x.datum.marketId.toLowerCase() === id);
    if (!l) throw new Error(`Leg ${id} was not found in this deployment`);
    return l;
  });
  const already = decide(d.formula, (id) => legResult(legs.find((l) => l.datum.marketId.toLowerCase() === id)!.datum, p.now));
  if (already !== null) throw new Error(`The legs already decide this market (${already}): there would be nothing to trade`);
  const earliest = Math.min(...legs.map((l) => l.datum.cutoff));
  if (earliest <= p.now) throw new Error(`A leg closed at ${iso(earliest)}: its answer may already be known`);
  if (p.terms.cutoff > earliest) {
    throw new Error(`Trading must close by the earliest leg's cutoff (${iso(earliest)}), not at ${iso(p.terms.cutoff)}: its answer could be known while this market trades`);
  }
  checkDerivedTimeline(p.terms, legs.map((l) => l.datum));
  const a = createMarketParts(ctx, { ...p, terms: { ...p.terms, resolver: derivedResolver(d.hash) }, knownScriptResolvers: [d.hash] });
  return {
    ...a,
    parts: [...a.parts, !p.registered && registerWithdrawalScript(d.script), message({ text: formulaLines(a.marketId, d.formula) })],
  };
}

/** Refuse a leg the chain would not read as one (DV2): not at the outcome address, or without exactly one beacon of the market its datum names. */
export function checkLegs(ctx: VerdictContext, legs: MarketUtxo[]): void {
  for (const l of legs) {
    const id = l.datum.marketId.toLowerCase();
    const beacon = ctx.scripts.outcome.hash + id;
    const holds = l.utxo.output.amount.some((a) => a.unit === beacon && a.quantity === "1");
    if (l.utxo.output.address !== ctx.scripts.outcome.address || !holds) throw new Error(`Leg ${id} is not a market of this deployment`);
  }
}

/** The instance's withdraw-0 (the redeemer is unused). */
export function derivedWithdrawal(d: DerivedScripts): ReturnType<typeof withdrawal.plutus> {
  return withdrawal.plutus({ script: d.script, redeemer: { data: mConStr0([]) }, amount: "all", label: "derived" });
}

/**
 * Propose a derived market's outcome: the one its formula gives from `legs`
 * now. Reads only the legs that decide it, and is valid from when they all
 * have a result. Throws, saying which legs are still pending, while the
 * formula is undecided, and on a leg the chain would not read (`checkLegs`).
 */
export function derivedProposeParts(
  ctx: VerdictContext,
  d: DerivedScripts,
  p: { market: MarketUtxo; legs: MarketUtxo[]; now: number; ttlMs?: number },
): ReturnType<typeof proposeResolutionParts> & { outcome: Outcome; legsRead: string[] } {
  if (!isDerivedMarket(p.market.datum, d)) throw new Error("This market is not resolved by this formula's derived credential");
  checkLegs(ctx, p.legs);
  const prop = derivedProposal(d.formula, p.legs, p.now);
  if (prop.outcome === null) throw new Error(`Nothing to propose: ${prop.reason}`);
  const a = proposeResolutionParts(ctx, {
    market: p.market,
    outcome: prop.outcome,
    auth: { kind: "parts", parts: [...prop.legs.map((l) => referenceInput({ utxo: l.utxo })), derivedWithdrawal(d)] },
    now: p.now,
    ttlMs: p.ttlMs,
  });
  const from = Math.max(a.window.from ?? lowerBound(p.now), prop.from);
  if (a.window.until !== undefined && from >= a.window.until) throw new Error("The legs decide it too late for this market's resolution window");
  return { ...a, outcome: prop.outcome, legsRead: prop.legs.map((l) => l.datum.marketId), window: { ...a.window, from } };
}

// ------------------------------------------------------------------ the formula on chain (CIP-20)

/**
 * The CIP-20 message a derived market's CreateMarket carries: its formula, so
 * anyone can rebuild the instance and check it against the market's
 * resolver. Each id stands alone on its line (64 bytes at most).
 */
export function formulaLines(marketId: string, f: Formula): string[] {
  const head = ["verdict create derived", "market", marketId.toLowerCase()];
  if (f.kind === "allOf") {
    return [...head, "formula all", ...f.legs.flatMap((l) => [`leg ${l.side.toLowerCase()}`, l.marketId])];
  }
  return [...head, "formula given", `condition ${f.condition.side.toLowerCase()}`, f.condition.marketId, "market", f.market];
}

/**
 * The CIP-20 message of a step on a derived market, for anyone reading the
 * transaction: the step, the outcome, the market and the legs that decide
 * it. The chain does not need it: on a proposal the instance checks the legs
 * themselves, and a guardian's veto or decision states what it read.
 */
export function derivedStepLines(step: "propose" | "veto" | "decide", marketId: string, outcome: Outcome, legIds: string[]): string[] {
  return [`verdict ${step} derived ${outcome}`, "market", marketId.toLowerCase(), "legs read", ...legIds.map((l) => l.toLowerCase())];
}

/** The CIP-20 message of a derived proposal (`derivedStepLines`). */
export function derivedProposalLines(marketId: string, outcome: Outcome, legIds: string[]): string[] {
  return derivedStepLines("propose", marketId, outcome, legIds);
}

const sideOf = (s: string | undefined): Side | null => (s === "yes" ? "Yes" : s === "no" ? "No" : null);

/** Parse `formulaLines` back; null for any other message, or a formula DV4 refuses. */
export function formulaInLines(lines: string[]): { marketId: string; formula: Formula } | null {
  const [head, marketLabel, marketId, kind, ...rest] = lines;
  if (head !== "verdict create derived" || marketLabel !== "market" || !HEX32.test(marketId ?? "")) return null;
  let formula: Formula;
  if (kind === "formula all") {
    if (rest.length === 0 || rest.length % 2 !== 0) return null;
    const legs: Leg[] = [];
    for (let i = 0; i < rest.length; i += 2) {
      const side = sideOf(/^leg (yes|no)$/.exec(rest[i]!)?.[1]);
      if (!side || !HEX32.test(rest[i + 1]!)) return null;
      legs.push({ marketId: rest[i + 1]!, side });
    }
    formula = { kind: "allOf", legs };
  } else if (kind === "formula given") {
    const [cond, condId, label, market, ...extra] = rest;
    const side = sideOf(/^condition (yes|no)$/.exec(cond ?? "")?.[1]);
    if (!side || !HEX32.test(condId ?? "") || label !== "market" || !HEX32.test(market ?? "") || extra.length > 0) return null;
    formula = { kind: "given", condition: { marketId: condId!, side }, market: market! };
  } else {
    return null;
  }
  try {
    checkFormula(formula);
  } catch {
    return null;
  }
  return { marketId: marketId!, formula };
}

// ------------------------------------------------------------------ the question

/** A leg as the question states it: its market id and, when known, its question. */
export type LegQuestion = { marketId: string; question?: QuestionDoc | string | null };

const titleOf = (q: QuestionDoc | string | null | undefined): string | null => (q == null ? null : typeof q === "string" ? q : q.title);

function named(l: LegQuestion | undefined, id: string): string {
  const t = titleOf(l?.question);
  return t ? `"${t}"` : `market ${id}`;
}

/** "at or above 0.11 and below 0.13 USD at <minute>", when the legs are two ADA/USD thresholds on one minute. */
function adaUsdRange(f: Formula, legs: LegQuestion[]): string | null {
  if (f.kind !== "allOf" || f.legs.length !== 2 || f.legs[0]!.side !== "Yes" || f.legs[1]!.side !== "No") return null;
  const terms = f.legs.map((l) => {
    const q = legs.find((x) => x.marketId.toLowerCase() === l.marketId)?.question;
    return q && typeof q !== "string" ? adaUsdTerms(q) : null;
  });
  const [lo, hi] = terms;
  if (!lo || !hi || lo.observeAt !== hi.observeAt || !(Number(lo.threshold) < Number(hi.threshold))) return null;
  const when = new Date(lo.observeAt).toISOString().replace(":00.000Z", " UTC").replace("T", " ");
  return `at or above ${lo.threshold} and below ${hi.threshold} USD at ${when}`;
}

/**
 * The question document of a derived market: it names every leg by market
 * id (and title, when known), the rule, the void rule and the resolver
 * instance that enforces them, so a trader can check every term on chain.
 */
export function derivedQuestion(f: Formula, legs: LegQuestion[], resolverHash: string): QuestionDoc {
  checkFormula(f);
  const by = (id: string) => legs.find((l) => l.marketId.toLowerCase() === id);
  const enforced =
    `The derived resolver script ${resolverHash.toLowerCase()} accepts only the outcome this rule gives from the markets' final results; ` +
    "anyone may propose it, and the proposal still has the challenge window and the guardian. A market that times out counts as Void.";
  const sources = formulaMarketIds(f).map((id) => `Verdict market ${id}${titleOf(by(id)?.question) ? `: ${titleOf(by(id)?.question)}` : ""}`);
  if (f.kind === "allOf") {
    const range = adaUsdRange(f, legs);
    const will = f.legs.map((l) => `${named(by(l.marketId), l.marketId)} end ${l.side}`);
    const holds = f.legs.map((l) => `${named(by(l.marketId), l.marketId)} ends ${l.side}`);
    const title = range
      ? `Will ADA/USD be ${range}?`
      : f.legs.length <= 2
        ? `Will ${will.join(" and ")}?`
        : `Will all ${f.legs.length} of these hold: ${holds.join("; ")}?`;
    const each = f.legs.map((l, i) => `Leg ${i + 1}: market ${l.marketId} on ${l.side}.`).join(" ");
    return {
      title,
      description: `Resolves from other Verdict markets, by rule. ${each} Yes when every leg ends on its side; No as soon as one leg ends on the other side. ${enforced}`,
      sources,
      voidRule: "Void when every leg has ended, none on the other side, and at least one ended Void.",
    };
  }
  const cond = named(by(f.condition.marketId), f.condition.marketId);
  const market = named(by(f.market), f.market);
  return {
    title: `If ${cond} ends ${f.condition.side}, will ${market} end Yes?`,
    description:
      `Resolves from other Verdict markets, by rule. If market ${f.condition.marketId} ends ${f.condition.side}, ` +
      `this market ends as market ${f.market} ends (Yes, No or Void). ${enforced}`,
    sources,
    voidRule: `Void when market ${f.condition.marketId} ends ${opposite(f.condition.side)} or Void, and when market ${f.market} ends Void.`,
  };
}
