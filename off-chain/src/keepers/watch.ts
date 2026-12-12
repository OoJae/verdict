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
//
// Only a source that answered with no candle counts as "none" for the void
// rule. A source that did not answer (a rate limit, an outage, a timeout) is
// asked again next round, for as long as the step can still be taken; it is
// never read as Void. Nor is Kraken past its 12 hours of 1-minute history:
// then the guardian applies the rule to the Kraken close the market's
// evidence states and the Coinbase close it fetches (spec §8), and the
// resolver, which has no evidence to go on, does not propose.
//
// One market whose step fails is reported (an alert) and the round goes on
// with the next; markets are taken in the order their deadlines fall.
//
// The guardian raises an alert only where it is expected to check: a market
// whose guardian it acts for, asking an ADA/USD question in the form it
// evaluates, or a question it could not look up because the provider did not
// answer (it may be one). A question it knows is of another kind (a DAO's
// "Did CI pass on commit ...?"), or that the market's transactions do not
// name, is reported as plain info.
//
// A derived market (resolved by other markets) is checked against its
// formula instead: the guardian applies it to the legs as they are on chain,
// as the `derived` instance does, and fetches nothing off chain. So it agrees
// with a derived proposal, which the chain has already checked, and as
// arbiter it confirms one that was disputed, which sends the bond to the
// treasury (DB3) instead of letting the market lapse to Void.

import { createHash } from "node:crypto";

import { deserializeAddress, message } from "@meshsdk/core";

import type { Role, VerdictRuntime } from "../deploy-node.js";
import { findDerived } from "../derived-node.js";
import {
  type Action,
  arbitrateParts,
  type AuthSpec,
  type Credential,
  derivedProposal,
  derivedStepLines,
  type DisputeScripts,
  type Evidence,
  formulaMarketIds,
  guardianOf,
  isDisputable,
  krakenCovers,
  listMarkets,
  type MarketDatum,
  type MarketUtxo,
  type Outcome,
  parseEvidence,
  proposeResolutionParts,
  type QuestionDoc,
  evidenceLines,
  questionText,
  vetoParts,
} from "../verdict/index.js";
import { type AdaUsdTerms, adaUsdTerms, answer, type Observation, observe } from "./ada-usd.js";
import { beaconMintTx, type MarketStep, marketStep, txMessage } from "./questions.js";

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
  rt: VerdictRuntime,
  questions: Map<string, QuestionDoc>,
  opts: {
    as?: Role;
    serve?: { credential: Credential; auth: AuthSpec };
    /** The markets to look at, in this order (default: every market, soonest timeout at the head). */
    markets?: MarketUtxo[];
    dryRun?: boolean;
    ttlMs?: number;
    observe?: (at: number) => Promise<Observation>;
  } = {},
): Promise<KeeperEvent[]> {
  const role = opts.as ?? "resolver";
  const credential: Credential = opts.serve?.credential ?? { kind: "key", hash: rt.wallets[role].pkh };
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
      const a = await assess(m, questions, now, { observe: opts.observe });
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

/** How many of a market's transactions the guardian reads back for evidence: a veto or dispute, then the proposal, with room to spare. */
export const EVIDENCE_WALK = 4;

/**
 * The evidence a market's resolution steps state, read back from the
 * transaction that last wrote it: the guardian's own step (`ours` paid for
 * it) or, further back, the proposal (the step that wrote the market Proposed),
 * whichever is reached with evidence. A dispute's message is not read: anyone
 * can open one with a bond, so it speaks for no one the guardian trusts. Null
 * when neither carries evidence within EVIDENCE_WALK transactions, or the
 * provider cannot say.
 */
export async function statedEvidence(
  m: MarketUtxo,
  read: (txHash: string) => Promise<string[] | null | undefined>,
  stepOf: (txHash: string) => Promise<MarketStep | undefined>,
  ours: (address: string) => boolean,
): Promise<Evidence | null> {
  const evidenceIn = async (tx: string) => {
    const lines = await read(tx);
    return lines ? parseEvidence(lines) : null;
  };
  // The last transaction wrote the market as it is now.
  if (m.datum.status.kind === "Proposed") return evidenceIn(m.utxo.input.txHash);
  let tx: string | null = m.utxo.input.txHash;
  for (let i = 0; tx !== null && i < EVIDENCE_WALK; i++) {
    const step = await stepOf(tx);
    if (!step) return null;
    const proposal = step.status === "Proposed";
    if (proposal || step.payers.some(ours)) {
      const e = await evidenceIn(tx);
      if (e) return e;
    }
    // Nothing before the proposal speaks for it.
    if (proposal) return null;
    tx = step.previous;
  }
  return null;
}

/**
 * One guardian round: check every live proposal against the guardian's own
 * answer, in deadline order, earliest to latest. A proposal that differs is
 * vetoed (when `veto`), and a disputed market is decided with the guardian's
 * answer (when `arbitrate`). Without those flags it only reports. A proposal it
 * cannot check is reported, as an alert where it is expected to check (see
 * the note at the top); `unanswered` holds the question hashes the lookup
 * could not settle because the provider did not answer. `messageOf` reads a
 * transaction's CIP-20 lines and `stepOf` one step of a market's history (the
 * evidence, needed once Kraken no longer serves the minute; see
 * `statedEvidence`). A derived market's answer is its formula's, from its
 * legs on chain; its formula is found in the record under `derivedDir` or in
 * its creation's message (`findDerived`, with `messageOf` and `mintTx`).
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
    messageOf?: (txHash: string) => Promise<string[] | null | undefined>;
    stepOf?: (txHash: string, beacon: string) => Promise<MarketStep | undefined>;
    unanswered?: ReadonlySet<string>;
    /** The open-dispute guardian, whose markets G_ns acts on as arbiter. */
    dispute?: DisputeScripts | null;
    /** The transaction that minted a market's beacon (its creation), where a derived market's formula is stated. */
    mintTx?: (m: MarketUtxo) => Promise<string | null | undefined>;
    /** Where the derived record is (deployments/ by default). */
    derivedDir?: string;
  } = {},
): Promise<KeeperEvent[]> {
  const [s1, s2] = opts.signers ?? ["g1", "g2"];
  const keys = [rt.wallets[s1].pkh, rt.wallets[s2].pkh];
  const unanswered = opts.unanswered ?? new Set<string>();
  const dispute = opts.dispute ?? null;
  // Markets this guardian answers for: those naming G_ns, and those naming the
  // dispute script, whose arbiter is G_ns.
  const ours = (md: MarketDatum) =>
    (md.guardian.kind === "script" && md.guardian.hash === rt.scripts.gNs.hash) || (dispute !== null && isDisputable(md, dispute));
  const now = await rt.now();
  const read = opts.messageOf ?? ((h: string) => txMessage(rt.provider, h));
  const history = opts.stepOf ?? ((h: string, beacon: string) => marketStep(rt.provider, h, beacon));
  // A step the guardian paid for: it spent an output of one of its signers' keys.
  const paidByUs = (address: string) => {
    try {
      return keys.includes(deserializeAddress(address).pubKeyHash);
    } catch {
      return false;
    }
  };
  const stated = (m: MarketUtxo) => () =>
    statedEvidence(m, read, (h) => history(h, rt.scripts.outcome.hash + m.datum.marketId), paidByUs);
  const deadline = (m: MarketUtxo): number | null => {
    const st = m.datum.status;
    if (st.kind === "Proposed") return now < st.finalizeAfter - 30_000 ? st.finalizeAfter : null;
    if (st.kind === "Disputed" && opts.arbitrate) return now < st.decideBy - 30_000 ? st.decideBy : null;
    return null;
  };
  const mintTx = opts.mintTx ?? ((m: MarketUtxo) => beaconMintTx(rt.provider, rt.scripts.outcome.hash + m.datum.marketId));
  const markets = await listMarkets(rt.provider, rt.scripts);
  const byId = new Map(markets.map((m) => [m.datum.marketId, m]));
  const live = markets
    .filter((m) => ours(m.datum))
    .map((m) => ({ m, by: deadline(m) }))
    .filter((x): x is { m: MarketUtxo; by: number } => x.by !== null)
    .sort((a, b) => a.by - b.by);
  const events: KeeperEvent[] = [];
  for (const { m } of live) {
    const md = m.datum;
    const st = md.status;
    let step = "check";
    const auth = guardianOf(rt.ctx, dispute, md, keys);
    /**
     * Act on the guardian's own answer (undefined: none, for `why`): report
     * or veto a proposal, decide a dispute. `lines` is the message a veto or
     * decision carries; `from` says where a derived answer came from.
     */
    const act = async (answer: Outcome | undefined, why: string | undefined, lines: (s: "veto" | "decide") => string[], from?: string) => {
      const noted = (note?: string) => [note, from].filter(Boolean).join("; ") || undefined;
      if (st.kind === "Proposed") {
        if (answer === undefined) {
          events.push({ marketId: md.marketId, action: "cannot check", note: why, level: "alert" });
        } else if (answer === st.outcome) {
          events.push({ marketId: md.marketId, action: "agrees", outcome: answer, ...(from ? { note: from } : {}) });
        } else if (!opts.veto) {
          events.push({ marketId: md.marketId, action: "disagrees", outcome: answer, note: noted(`proposed ${st.outcome}`) });
        } else {
          step = "veto";
          const action = vetoParts(rt.ctx, { market: m, auth, now, ttlMs: opts.ttlMs ?? 120_000 });
          const built = await rt.send(s1, withMessage(action, lines("veto")), [s1, s2]);
          events.push({ marketId: md.marketId, action: "veto", outcome: answer, txHash: built.txHash, note: noted(`proposed ${st.outcome}`) });
        }
        return;
      }
      if (answer === undefined) {
        events.push({ marketId: md.marketId, action: "cannot decide", note: why, level: "alert" });
        return;
      }
      step = "decide";
      const action = arbitrateParts(rt.ctx, { market: m, outcome: answer, auth, now, ttlMs: opts.ttlMs ?? 120_000 });
      const built = await rt.send(s1, withMessage(action, lines("decide")), [s1, s2]);
      events.push({ marketId: md.marketId, action: "decide", outcome: answer, txHash: built.txHash, ...(from ? { note: from } : {}) });
    };
    try {
      // A derived market: its formula, applied to its legs as the chain holds them.
      const script = md.resolver.kind === "single" && md.resolver.credential.kind === "script";
      const d = script ? await findDerived(rt, m, { dir: opts.derivedDir, read, mintTx }) : null;
      if (d) {
        const legs = formulaMarketIds(d.formula)
          .map((id) => byId.get(id))
          .filter((l): l is MarketUtxo => l !== undefined);
        const p = derivedProposal(d.formula, legs, now);
        if (p.outcome === null) {
          await act(undefined, `derived market: ${p.reason}`, () => []);
        } else {
          const { outcome } = p;
          const legIds = p.legs.map((l) => l.datum.marketId);
          const n = formulaMarketIds(d.formula).length;
          await act(outcome, undefined, (s) => derivedStepLines(s, md.marketId, outcome, legIds), `derived: from ${legIds.length} of ${n} legs`);
        }
        continue;
      }
      const a = await assess(m, questions, now, { observe: opts.observe, evidence: stated(m) });
      // Expected to check: an ADA/USD question, or one the provider's silence
      // left unknown. A dispute on a market the provider would not say is
      // derived or not is one too: left undecided, it lapses to Void.
      const unsure = d === undefined;
      const expected = a.terms !== null || (a.question === null && unanswered.has(md.questionHash)) || (unsure && st.kind === "Disputed");
      const why = unsure && a.terms === null ? `${a.skipped}; the provider did not say whether it is a derived market` : a.skipped;
      if (a.answer === undefined && !expected) {
        events.push({ marketId: md.marketId, action: "skip", note: why });
        continue;
      }
      await act(a.answer, why, (s) => evidence(a, s));
    } catch (e) {
      events.push(failure(md.marketId, step, e));
    }
  }
  return events;
}
