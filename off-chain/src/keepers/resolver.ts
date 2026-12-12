// The resolver's round, without Node: recompute an ADA/USD market's answer
// from the sources its question names, and propose it (spec §8). The CLI's
// `resolver-run`, the hosted keeper's `propose` job and practice mode's keeper
// all run this round; keepers/watch.ts re-exports it beside the guardian's
// watch, which needs Node to find a derived market's record.
//
// Only a source that answered with no candle counts as "none" for the void
// rule. A source that did not answer (a rate limit, an outage, a timeout) is
// asked again next round, for as long as the step can still be taken; it is
// never read as Void. Nor is Kraken past its 12 hours of 1-minute history:
// then the resolver, which has no evidence to go on, does not propose (the
// guardian's watch applies the rule to the close the market's evidence
// states; see keepers/watch.ts).

import { createHash } from "node:crypto";

import { message } from "@meshsdk/core";

import {
  type Action,
  type AuthSpec,
  type Credential,
  type Evidence,
  evidenceLines,
  krakenCovers,
  listMarkets,
  type MarketDatum,
  type MarketUtxo,
  type Outcome,
  proposeResolutionParts,
  type QuestionDoc,
  questionText,
} from "../verdict/index.js";
import { type AdaUsdTerms, adaUsdTerms, answer, type Observation, observe } from "./ada-usd.js";
import type { KeeperRuntime } from "./pass.js";

const MIN = 60_000;

export { type AdaUsdTerms, adaUsdTerms };

/**
 * Question documents by question hash (SHA-256 of their canonical text). A
 * plain-text question is kept as a document with that title, under the hash
 * of the text itself: no keeper answers it, but the guardian then knows it is
 * not an ADA/USD question.
 */
export function questionsByHash(entries: (string | QuestionDoc)[]): Map<string, QuestionDoc> {
  const out = new Map<string, QuestionDoc>();
  for (const e of entries) {
    const doc = typeof e === "string" ? { title: e, description: "", sources: [], voidRule: "" } : e;
    out.set(createHash("sha256").update(questionText(e)).digest("hex"), doc);
  }
  return out;
}

export type Assessment = {
  market: MarketUtxo;
  question: QuestionDoc | null;
  terms: AdaUsdTerms | null;
  observation?: Observation;
  answer?: Outcome;
  /** Why no answer was computed. */
  skipped?: string;
  /** A line the evidence adds when Kraken no longer serves the minute (how its close was read). */
  caveat?: string;
};

/** The sources an observation names as not answering, with why; null when both answered. */
function failures(o: Observation): string | null {
  const e = o.errors ?? {};
  const named = [e.kraken !== undefined ? `Kraken: ${e.kraken}` : "", e.coinbase !== undefined ? `Coinbase: ${e.coinbase}` : ""];
  return named.filter(Boolean).join("; ") || null;
}

/**
 * Recompute a market's answer from its question document's sources. A
 * source that did not answer gives no answer (ask again later), whatever the
 * time. When Kraken no longer serves the minute, `evidence` (the evidence
 * the market's resolution steps state; see `statedEvidence`) supplies its
 * close.
 */
export async function assess(
  market: MarketUtxo,
  questions: Map<string, QuestionDoc>,
  now: number,
  opts: {
    observe?: (at: number) => Promise<Observation>;
    graceMs?: number;
    evidence?: () => Promise<Evidence | null>;
    /** Why the sources cannot be asked for the observation minute now (practice mode's clock is not theirs), or null. */
    served?: (at: number) => string | null;
  } = {},
): Promise<Assessment> {
  const question = questions.get(market.datum.questionHash) ?? null;
  if (!question) return { market, question, terms: null, skipped: "no published question document" };
  const terms = adaUsdTerms(question);
  if (!terms) return { market, question, terms, skipped: "not an ADA/USD threshold question" };
  // The sources' candle for the observed minute is read a minute after it, so this holds past the observation time too.
  if (now < terms.observeAt + MIN) {
    return { market, question, terms, skipped: `the sources are read from ${new Date(terms.observeAt + MIN).toISOString()}, a minute after the observation time` };
  }
  const unserved = opts.served?.(terms.observeAt) ?? null;
  if (unserved !== null) return { market, question, terms, skipped: unserved };
  const fresh = await (opts.observe ?? observe)(terms.observeAt);
  const failed = failures(fresh);
  if (failed) return { market, question, terms, observation: fresh, skipped: `a source did not answer (${failed})` };
  if (fresh.kraken === null && !krakenCovers(terms.observeAt, now)) {
    const caveat = "kraken past its 12 h of 1-minute candles";
    // Coinbase having no candle gives Void whatever Kraken's close was.
    if (fresh.coinbase === null) return { market, question, terms, observation: fresh, answer: "Void", caveat };
    const e = opts.evidence ? await opts.evidence() : null;
    const d = market.datum;
    const about = e && e.marketId === d.marketId && e.questionHash === d.questionHash && e.threshold === terms.threshold && e.observeAt === terms.observeAt;
    const stated = about ? e.observation.kraken : null;
    if (stated === null) {
      return { market, question, terms, observation: fresh, skipped: "Kraken no longer serves that minute, and no evidence on chain states its close" };
    }
    const observation = { kraken: stated, coinbase: fresh.coinbase };
    return { market, question, terms, observation, answer: answer(observation, terms.threshold), caveat: "kraken close as stated on chain (past its 12 h)" };
  }
  const complete = fresh.kraken !== null && fresh.coinbase !== null;
  if (!complete && now < terms.observeAt + (opts.graceMs ?? 10 * MIN)) {
    return { market, question, terms, observation: fresh, skipped: "a source has no candle for that minute yet" };
  }
  return { market, question, terms, observation: fresh, answer: answer(fresh, terms.threshold) };
}

/** The CIP-20 lines a proposal or decision carries as its evidence (see `parseEvidence`). */
export function evidence(a: Assessment, action: string): string[] {
  const lines = evidenceLines({
    action,
    outcome: a.answer!,
    marketId: a.market.datum.marketId,
    questionHash: a.market.datum.questionHash,
    observation: a.observation!,
    terms: a.terms!,
  });
  return a.caveat ? [...lines, a.caveat] : lines;
}

/** The same action, with a CIP-20 message (its validity window is kept). */
export function withMessage<A extends Action>(action: A, lines: string[]): A {
  return { ...action, parts: [...action.parts, message({ text: lines })] };
}

export type KeeperEvent = {
  marketId: string;
  action: string;
  outcome?: Outcome;
  txHash?: string;
  note?: string;
  /** "alert": something an operator must look at (an ADA/USD proposal the guardian cannot check, a step that failed). */
  level?: "alert";
};

/** A market's step that threw, as an alert event: the round goes on with the next market. */
export function failure(marketId: string, step: string, e: unknown): KeeperEvent {
  const why = (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 300);
  return { marketId, action: "failed", level: "alert", note: `${step}: ${why}` };
}

/**
 * Why a market that names a script resolver without its consent (C11) is
 * not answered: its question is observed before trading closes (the answer
 * is public while the market still trades; the app flags such a market as a
 * trap) or at or after its resolution timeout (no proposal could carry it).
 * Null when the observation time is inside [cutoff, resolution timeout).
 */
export function observedOutside(md: MarketDatum, terms: AdaUsdTerms): string | null {
  if (terms.observeAt < md.cutoff) return "its question is observed before trading closes, so its answer is public while it trades";
  if (terms.observeAt >= md.resolutionTimeout) return "its question is observed at or after its resolution timeout";
  return null;
}

/**
 * One resolver round: propose the answer on every Open market this resolver
 * serves whose resolution window is open, in timeout order, earliest to
 * latest (or in the order `markets` gives). Returns what it did. The resolver
 * is the key of the `as` role, or `serve`: a credential and how it
 * authorizes (the hosted keeper serves its hosted resolver script this way;
 * `as` then only pays). A served credential was named without its consent,
 * so a market whose question is observed outside its trading cutoff and
 * resolution timeout is skipped (`observedOutside`).
 */
export async function resolverRound(
  rt: KeeperRuntime,
  questions: Map<string, QuestionDoc>,
  opts: {
    as?: string;
    serve?: { credential: Credential; auth: AuthSpec };
    /** The markets to look at, in this order (default: every market, soonest timeout at the head). */
    markets?: MarketUtxo[];
    dryRun?: boolean;
    ttlMs?: number;
    observe?: (at: number) => Promise<Observation>;
    served?: (at: number) => string | null;
  } = {},
): Promise<KeeperEvent[]> {
  const role = opts.as ?? "resolver";
  const credential: Credential = opts.serve?.credential ?? { kind: "key", hash: rt.wallets[role]!.pkh };
  const auth: AuthSpec = opts.serve?.auth ?? { kind: "key", keyHash: credential.hash };
  const now = await rt.now();
  const events: KeeperEvent[] = [];
  const markets = opts.markets ?? (await listMarkets(rt.provider, rt.scripts)).sort((a, b) => a.datum.resolutionTimeout - b.datum.resolutionTimeout);
  for (const m of markets) {
    const md = m.datum;
    const serves =
      md.resolver.kind === "single" && md.resolver.credential.kind === credential.kind && md.resolver.credential.hash === credential.hash;
    if (!serves || md.status.kind !== "Open") continue;
    if (now < md.resolveAfter || now >= md.resolutionTimeout) continue;
    // A proposal sent this close to the timeout could land after it: say so rather than stay silent.
    if (now >= md.resolutionTimeout - 30_000) {
      const note = `its resolution window closes at ${new Date(md.resolutionTimeout).toISOString()}, too soon for a proposal to land`;
      events.push({ marketId: md.marketId, action: "pass over", note });
      continue;
    }
    if (opts.serve) {
      const q = questions.get(md.questionHash);
      const terms = q ? adaUsdTerms(q) : null;
      const outside = terms ? observedOutside(md, terms) : null;
      if (outside) {
        events.push({ marketId: md.marketId, action: "skip", note: outside });
        continue;
      }
    }
    try {
      const a = await assess(m, questions, now, { observe: opts.observe, served: opts.served });
      if (a.answer === undefined) {
        // A question that is not an ADA/USD one is never answered here; the guardian says "skip" for the same.
        events.push({ marketId: md.marketId, action: a.question !== null && a.terms === null ? "skip" : "wait", note: a.skipped });
        continue;
      }
      if (opts.dryRun) {
        events.push({ marketId: md.marketId, action: "would propose", outcome: a.answer });
        continue;
      }
      const action = proposeResolutionParts(rt.ctx, {
        market: m,
        outcome: a.answer,
        auth,
        now,
        ttlMs: opts.ttlMs ?? 120_000,
      });
      const built = await rt.send(role, withMessage(action, evidence(a, "propose")));
      events.push({ marketId: md.marketId, action: "propose", outcome: a.answer, txHash: built.txHash });
    } catch (e) {
      events.push(failure(md.marketId, "propose", e));
    }
  }
  return events;
}

