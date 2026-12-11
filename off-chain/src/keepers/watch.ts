// Resolution as a service: the resolver keeper and the guardian's watch.
//
// Both read a market's question document (published in
// deployments/<network>.questions.json and committed on chain by
// question_hash), recompute the answer from the sources it names, and act:
//   - the resolver proposes the answer once `resolve_after` has passed, with
//     the evidence (both closes and the rule applied) in a CIP-20 message;
//   - the guardian's watch checks every live proposal against its own
//     answer and, when they differ, vetoes inside the challenge window (and,
//     if asked, decides a disputed market with its own answer).
// Neither trusts the other: each fetches the sources itself.

import { createHash } from "node:crypto";

import { message } from "@meshsdk/core";

import type { Role, VerdictRuntime } from "../deploy-node.js";
import {
  type Action,
  arbitrateParts,
  guardianAuth,
  listMarkets,
  type MarketUtxo,
  type Outcome,
  proposeResolutionParts,
  type QuestionDoc,
  questionText,
  vetoParts,
} from "../verdict/index.js";
import { answer, type Observation, observe, VOID_RULE } from "./ada-usd.js";

const MIN = 60_000;

/** An ADA/USD threshold question in the form `adaUsdQuestion` writes. */
export type AdaUsdTerms = { threshold: string; observeAt: number };

const TITLE = /^Will ADA\/USD be at or above ([0-9]+(?:\.[0-9]+)?) USD at (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC\?$/;

/** The terms of an ADA/USD threshold question, or null for any other question. */
export function adaUsdTerms(q: QuestionDoc): AdaUsdTerms | null {
  const m = TITLE.exec(q.title);
  if (!m || q.voidRule !== VOID_RULE) return null;
  const observeAt = Date.parse(`${m[2]}T${m[3]}:00Z`);
  return Number.isFinite(observeAt) ? { threshold: m[1]!, observeAt } : null;
}

/** Question documents by question hash (SHA-256 of their canonical text). */
export function questionsByHash(entries: (string | QuestionDoc)[]): Map<string, QuestionDoc> {
  const out = new Map<string, QuestionDoc>();
  for (const e of entries) {
    if (typeof e === "string") continue;
    out.set(createHash("sha256").update(questionText(e)).digest("hex"), e);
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
};

/** Recompute a market's answer from its question document's sources. */
export async function assess(
  market: MarketUtxo,
  questions: Map<string, QuestionDoc>,
  now: number,
  opts: { observe?: (at: number) => Promise<Observation>; graceMs?: number } = {},
): Promise<Assessment> {
  const question = questions.get(market.datum.questionHash) ?? null;
  if (!question) return { market, question, terms: null, skipped: "no published question document" };
  const terms = adaUsdTerms(question);
  if (!terms) return { market, question, terms, skipped: "not an ADA/USD threshold question" };
  if (now < terms.observeAt + MIN) return { market, question, terms, skipped: "the observation time has not passed" };
  const observation = await (opts.observe ?? observe)(terms.observeAt);
  const complete = observation.kraken !== null && observation.coinbase !== null;
  if (!complete && now < terms.observeAt + (opts.graceMs ?? 10 * MIN)) {
    return { market, question, terms, observation, skipped: "a source has not answered yet" };
  }
  return { market, question, terms, observation, answer: answer(observation, terms.threshold) };
}

/** The CIP-20 lines a proposal or decision carries as its evidence. */
export function evidence(a: Assessment, action: string): string[] {
  const o = a.observation!;
  return [
    `verdict ${action} ${a.answer}`,
    `market ${a.market.datum.marketId}`,
    `question ${a.market.datum.questionHash}`,
    `kraken ${o.kraken ?? "none"} coinbase ${o.coinbase ?? "none"}`,
    `threshold ${a.terms!.threshold} at ${new Date(a.terms!.observeAt).toISOString()}`,
  ];
}

/** The same action, with a CIP-20 message (its validity window is kept). */
export function withMessage<A extends Action>(action: A, lines: string[]): A {
  return { ...action, parts: [...action.parts, message({ text: lines })] };
}

export type KeeperEvent = { marketId: string; action: string; outcome?: Outcome; txHash?: string; note?: string };

/**
 * One resolver round: propose the answer on every Open market this resolver
 * key serves whose resolution window is open. Returns what it did.
 */
export async function resolverRound(
  rt: VerdictRuntime,
  questions: Map<string, QuestionDoc>,
  opts: { as?: Role; dryRun?: boolean; ttlMs?: number; observe?: (at: number) => Promise<Observation> } = {},
): Promise<KeeperEvent[]> {
  const role = opts.as ?? "resolver";
  const key = rt.wallets[role].pkh;
  const now = await rt.now();
  const events: KeeperEvent[] = [];
  for (const m of await listMarkets(rt.provider, rt.scripts)) {
    const md = m.datum;
    const serves = md.resolver.kind === "single" && md.resolver.credential.kind === "key" && md.resolver.credential.hash === key;
    if (!serves || md.status.kind !== "Open") continue;
    if (now < md.resolveAfter || now >= md.resolutionTimeout - 30_000) continue;
    const a = await assess(m, questions, now, { observe: opts.observe });
    if (a.answer === undefined) {
      events.push({ marketId: md.marketId, action: "wait", note: a.skipped });
      continue;
    }
    if (opts.dryRun) {
      events.push({ marketId: md.marketId, action: "would propose", outcome: a.answer });
      continue;
    }
    const action = proposeResolutionParts(rt.ctx, {
      market: m,
      outcome: a.answer,
      auth: { kind: "key", keyHash: key },
      now,
      ttlMs: opts.ttlMs ?? 120_000,
    });
    const built = await rt.send(role, withMessage(action, evidence(a, "propose")));
    events.push({ marketId: md.marketId, action: "propose", outcome: a.answer, txHash: built.txHash });
  }
  return events;
}

/**
 * One guardian round: check every live proposal against the guardian's own
 * answer. A proposal that differs is vetoed (when `veto`), and a disputed
 * market is decided with the guardian's answer (when `arbitrate`).
 * Without those flags it only reports.
 */
export async function guardianRound(
  rt: VerdictRuntime,
  questions: Map<string, QuestionDoc>,
  opts: {
    veto?: boolean;
    arbitrate?: boolean;
    signers?: [Role, Role];
    ttlMs?: number;
    observe?: (at: number) => Promise<Observation>;
  } = {},
): Promise<KeeperEvent[]> {
  const [s1, s2] = opts.signers ?? ["g1", "g2"];
  const auth = guardianAuth(rt.ctx, [rt.wallets[s1].pkh, rt.wallets[s2].pkh]);
  const now = await rt.now();
  const events: KeeperEvent[] = [];
  for (const m of await listMarkets(rt.provider, rt.scripts)) {
    const md = m.datum;
    const st = md.status;
    if (st.kind === "Proposed" && now < st.finalizeAfter - 30_000) {
      const a = await assess(m, questions, now, { observe: opts.observe });
      if (a.answer === undefined) {
        events.push({ marketId: md.marketId, action: "cannot check", note: a.skipped });
      } else if (a.answer === st.outcome) {
        events.push({ marketId: md.marketId, action: "agrees", outcome: a.answer });
      } else if (!opts.veto) {
        events.push({ marketId: md.marketId, action: "disagrees", outcome: a.answer, note: `proposed ${st.outcome}` });
      } else {
        const action = vetoParts(rt.ctx, { market: m, auth, now, ttlMs: opts.ttlMs ?? 120_000 });
        const built = await rt.send(s1, withMessage(action, evidence(a, "veto")), [s1, s2]);
        events.push({ marketId: md.marketId, action: "veto", outcome: a.answer, txHash: built.txHash, note: `proposed ${st.outcome}` });
      }
    } else if (st.kind === "Disputed" && now < st.decideBy - 30_000 && opts.arbitrate) {
      const a = await assess(m, questions, now, { observe: opts.observe });
      if (a.answer === undefined) {
        events.push({ marketId: md.marketId, action: "cannot decide", note: a.skipped });
        continue;
      }
      const action = arbitrateParts(rt.ctx, { market: m, outcome: a.answer, auth, now, ttlMs: opts.ttlMs ?? 120_000 });
      const built = await rt.send(s1, withMessage(action, evidence(a, "decide")), [s1, s2]);
      events.push({ marketId: md.marketId, action: "decide", outcome: a.answer, txHash: built.txHash });
    }
  }
  return events;
}
