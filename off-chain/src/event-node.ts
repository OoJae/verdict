// Range events for the CLI: the record in deployments/<network>.events.json,
// publishing the event script as a reference script, creating events (an
// ADA/USD range event creates its threshold markets, then the event over
// them), and the holder's transactions. See src/verdict/event.ts and
// `event` in spec/verdict.md §5.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { message, type UTxO } from "@meshsdk/core";

import { requireAttestor } from "./attestor-node.js";
import { requireDao } from "./dao-node.js";
import { DEPLOYMENTS_DIR, questionsPath, recordQuestion, type Role, type VerdictRuntime } from "./deploy-node.js";
import { challengeFor } from "./dispute-node.js";
import {
  adaUsdQuestion,
  adaUsdRangeQuestion,
  adaUsdTerms,
  adaUsdTimeline,
  type AssetClass,
  checkThresholds,
  createAttestedMarketParts,
  createDaoMarketParts,
  createEventParts,
  createMarketParts,
  creationLines,
  eventBurnParts,
  type EventKind,
  EventPendingError,
  eventPositionsOf,
  eventRedeemParts,
  type EventScripts,
  eventScripts,
  type EventUtxo,
  getMarket,
  linkedMarkets,
  listEvents,
  type MarketUtxo,
  publishEventRefParts,
  type QuestionDoc,
  questionText,
  rangeLabels,
  readConfig,
} from "./verdict/index.js";
import { questionsByHash } from "./keepers/watch.js";

export type EventEntry = {
  eventId: string;
  kind: EventKind;
  /** The outcomes, in order. */
  labels: string[];
  title: string;
  markets: string[];
  tx: string;
};

export type EventsRecord = {
  network: string;
  hash: string;
  address: string;
  /** The reference-script UTxO, once `event-deploy` has published it. */
  ref?: { txHash: string; outputIndex: number };
  txs: { ref?: string };
  events: EventEntry[];
};

export function eventsPath(network: string, dir = DEPLOYMENTS_DIR): string {
  return join(dir, `${network}.events.json`);
}

export function loadEventsRecord(network: string, dir = DEPLOYMENTS_DIR): EventsRecord | null {
  const p = eventsPath(network, dir);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf-8")) as EventsRecord) : null;
}

function save(rec: EventsRecord, dir: string): void {
  const p = eventsPath(rec.network, dir);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${JSON.stringify(rec, null, 2)}\n`);
}

/**
 * The deployment's event script, with its reference script when one is
 * recorded and still on chain (otherwise transactions carry the script),
 * and the record, fresh when there is none yet.
 */
export async function eventRuntime(rt: VerdictRuntime, dir = DEPLOYMENTS_DIR): Promise<{ ev: EventScripts; record: EventsRecord }> {
  const plain = eventScripts(rt.ctx);
  const rec = loadEventsRecord(rt.network, dir) ?? { network: rt.network, hash: plain.hash, address: plain.address, txs: {}, events: [] };
  if (rec.hash !== plain.hash || rec.address !== plain.address) {
    throw new Error(`${rt.network}.events.json names another event script than this deployment's (${plain.hash})`);
  }
  let ref: UTxO | undefined;
  if (rec.ref) [ref] = await rt.provider.fetchUTxOs(rec.ref.txHash, rec.ref.outputIndex);
  return { ev: eventScripts(rt.ctx, ref?.output.scriptRef ? ref : undefined), record: rec };
}

/** Publish the event script into the deployment's reference vault, once. Its deposit stays there for good. */
export async function deployEventRef(rt: VerdictRuntime, p: { payer: Role; log: (m: string) => void }, dir = DEPLOYMENTS_DIR): Promise<EventsRecord> {
  const { ev, record } = await eventRuntime(rt, dir);
  if (ev.ref) {
    p.log(`The event script is already published at ${record.ref!.txHash}#${record.ref!.outputIndex}.`);
    save(record, dir);
    return record;
  }
  const built = await rt.send(p.payer, publishEventRefParts(ev, rt.scripts.referenceVault.address));
  const outputIndex = built.outputs.findIndex((o) => o.label === "ref:event");
  record.ref = { txHash: built.txHash, outputIndex };
  record.txs.ref = built.txHash;
  save(record, dir);
  p.log(`Published the event script ${ev.hash} as a reference script in the reference vault.`);
  p.log(`  tx: ${built.txHash}`);
  return record;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function seedOf(rt: VerdictRuntime, who: Role, what: string): Promise<UTxO> {
  const seed = (await rt.wallets[who].wallet.getUtxos()).find((u) => u.output.amount.length === 1 && !u.output.scriptRef);
  if (!seed) throw new Error(`${who} has no ADA-only UTxO to use as the ${what} seed`);
  return seed;
}

export type ResolverChoice = { kind: "key"; role: Role } | { kind: "dao" } | { kind: "attestor" };

/**
 * An ADA/USD range event: one ADA/USD threshold market per threshold, all
 * observed at the same minute, then the event over them. Each market states
 * its terms in a CIP-20 message, as `market-create --ada-usd` does; every
 * question goes to deployments/<network>.questions.json.
 */
export async function createAdaUsdRangeEvent(
  rt: VerdictRuntime,
  p: {
    thresholds: string[];
    creator: Role;
    resolver: ResolverChoice;
    unit: bigint;
    collateral: AssetClass;
    windows: { tradingMs?: number; resolutionMs?: number; claimMs?: number };
    ttlMs: number;
    log: (m: string) => void;
  },
  dir = DEPLOYMENTS_DIR,
): Promise<EventEntry> {
  checkThresholds(p.thresholds);
  const { ev, record } = await eventRuntime(rt, dir);
  const settings = await readConfig(rt.provider, rt.scripts);
  if (!settings) throw new Error("S_M is not on chain: deploy before this");
  const now = await rt.now();
  // Every market is created before the timeline's own create deadline (cutoff - min trading window).
  const timeline = adaUsdTimeline(settings.datum.current, now, { ttlMs: p.ttlMs, ...p.windows });
  const marketIds: string[] = [];
  for (const threshold of p.thresholds) {
    const question = adaUsdQuestion(threshold, timeline.cutoff, challengeFor(rt, settings.datum.current.guardian, dir));
    const questionHash = sha256(questionText(question));
    const create = {
      seed: await seedOf(rt, p.creator, "market"),
      settings: (await readConfig(rt.provider, rt.scripts))!,
      terms: {
        questionHash,
        collateral: p.collateral,
        unit: p.unit,
        ...timeline,
        resolver: { kind: "single" as const, credential: { kind: "key" as const, hash: p.resolver.kind === "key" ? rt.wallets[p.resolver.role].pkh : rt.wallets.resolver.pkh } },
        creator: rt.wallets[p.creator].address,
      },
      now: await rt.now(),
      ttlMs: p.ttlMs,
    };
    const made =
      p.resolver.kind === "dao"
        ? createDaoMarketParts(rt.ctx, requireDao(rt.network, dir), create)
        : p.resolver.kind === "attestor"
          ? createAttestedMarketParts(rt.ctx, requireAttestor(rt, dir), create)
          : createMarketParts(rt.ctx, create);
    const action = { ...made, parts: [...made.parts, message({ text: creationLines({ marketId: made.marketId, questionHash, terms: { threshold, observeAt: timeline.cutoff } }) })] };
    const built = await rt.send(p.creator, action, p.resolver.kind === "key" ? [p.resolver.role] : []);
    recordQuestion(rt.network, question, dir);
    marketIds.push(made.marketId);
    p.log(`Created the market "at or above ${threshold} USD" ${made.marketId}.`);
    p.log(`  tx: ${built.txHash}`);
  }
  const question = adaUsdRangeQuestion(p.thresholds, timeline.cutoff);
  return createOver(rt, ev, record, {
    kind: "Ranges",
    markets: marketIds,
    question,
    labels: rangeLabels(p.thresholds, "USD"),
    thresholds: p.thresholds,
    creator: p.creator,
    unit: p.unit,
    collateral: p.collateral,
    ttlMs: p.ttlMs,
    log: p.log,
  }, dir);
}

/** The ADA/USD thresholds of markets observed at one minute, in order; null if any is another question. */
function adaUsdThresholds(markets: readonly MarketUtxo[], questions: Map<string, QuestionDoc>): string[] | null {
  const terms = markets.map((m) => {
    const q = questions.get(m.datum.questionHash);
    return q ? adaUsdTerms(q) : null;
  });
  if (terms.some((t) => t === null)) return null;
  const at = terms[0]!.observeAt;
  return terms.every((t) => t!.observeAt === at) ? terms.map((t) => t!.threshold) : null;
}

/**
 * An event over markets that already exist. For Ranges over ADA/USD
 * threshold markets whose questions are published, the thresholds are
 * checked to ascend and the question is written from them; otherwise the
 * caller gives the question and the outcome labels.
 */
export async function createLinkedEvent(
  rt: VerdictRuntime,
  p: {
    kind: EventKind;
    marketIds: string[];
    question?: string | QuestionDoc;
    labels?: string[];
    creator: Role;
    unit: bigint;
    collateral: AssetClass;
    ttlMs: number;
    log: (m: string) => void;
  },
  dir = DEPLOYMENTS_DIR,
): Promise<EventEntry> {
  const { ev, record } = await eventRuntime(rt, dir);
  const markets: MarketUtxo[] = [];
  for (const id of p.marketIds) {
    const m = await getMarket(rt.provider, rt.scripts, id);
    if (!m) throw new Error(`No market ${id} on ${rt.network}`);
    markets.push(m);
  }
  const published = existsSync(questionsPath(rt.network, dir))
    ? questionsByHash(JSON.parse(readFileSync(questionsPath(rt.network, dir), "utf-8")) as (string | QuestionDoc)[])
    : new Map<string, QuestionDoc>();
  const thresholds = p.kind === "Ranges" ? adaUsdThresholds(markets, published) : null;
  let question = p.question;
  let labels = p.labels;
  if (thresholds) {
    checkThresholds(thresholds);
    question ??= adaUsdRangeQuestion(thresholds, adaUsdTerms(published.get(markets[0]!.datum.questionHash)!)!.observeAt);
    labels ??= rangeLabels(thresholds, "USD");
  }
  if (question === undefined) throw new Error("Give the event's question (text, or --doc file.json): its markets are not ADA/USD threshold questions on record");
  const n = p.kind === "Ranges" ? markets.length + 1 : markets.length;
  labels ??= Array.from({ length: n }, (_, k) => (p.kind === "Ranges" ? `range ${k}` : `option ${k}`));
  if (labels.length !== n) throw new Error(`${labels.length} labels for ${n} outcomes`);
  return createOver(rt, ev, record, { ...p, markets: p.marketIds, question, labels, thresholds: thresholds ?? undefined }, dir);
}

async function createOver(
  rt: VerdictRuntime,
  ev: EventScripts,
  record: EventsRecord,
  p: {
    kind: EventKind;
    markets: string[];
    question: string | QuestionDoc;
    labels: string[];
    thresholds?: string[];
    creator: Role;
    unit: bigint;
    collateral: AssetClass;
    ttlMs: number;
    log: (m: string) => void;
  },
  dir: string,
): Promise<EventEntry> {
  const settings = await readConfig(rt.provider, rt.scripts);
  if (!settings) throw new Error("S_M is not on chain: deploy before this");
  const markets: MarketUtxo[] = [];
  for (const id of p.markets) {
    const m = await getMarket(rt.provider, rt.scripts, id);
    if (!m) throw new Error(`No market ${id} on ${rt.network}`);
    markets.push(m);
  }
  const action = createEventParts(rt.ctx, ev, {
    seed: await seedOf(rt, p.creator, "event"),
    settings,
    terms: {
      kind: p.kind,
      markets,
      questionHash: sha256(questionText(p.question)),
      collateral: p.collateral,
      unit: p.unit,
      creator: rt.wallets[p.creator].address,
      thresholds: p.thresholds,
    },
    now: await rt.now(),
    ttlMs: p.ttlMs,
  });
  const built = await rt.send(p.creator, action);
  recordQuestion(rt.network, p.question, dir);
  const entry: EventEntry = {
    eventId: action.eventId,
    kind: p.kind,
    labels: p.labels,
    title: typeof p.question === "string" ? p.question : p.question.title,
    markets: p.markets,
    tx: built.txHash,
  };
  record.events = [...record.events.filter((x) => x.eventId !== entry.eventId), entry];
  save(record, dir);
  p.log(`Created the ${p.kind === "Ranges" ? "range" : "options"} event ${action.eventId}.`);
  p.log(`  tx: ${built.txHash}`);
  return entry;
}

/** A live event by its id, or the start of one, 8 hex characters or more. */
export async function eventOf(rt: VerdictRuntime, ev: EventScripts, typed: string): Promise<EventUtxo> {
  const id = typed.trim().toLowerCase();
  if (!/^[0-9a-f]{8,64}$/.test(id)) {
    throw new Error(`${typed} is not an event id: give the 64 hex characters that events prints, or their start, 8 characters or more`);
  }
  const hits = (await listEvents(rt.provider, ev)).filter((e) => e.datum.eventId.startsWith(id));
  if (hits.length !== 1) throw new Error(hits.length === 0 ? `No live event on ${rt.network} has an id starting ${id}` : `${id} starts ${hits.length} event ids: give more of it`);
  return hits[0]!;
}

/**
 * Redeem everything `who` holds of an event: by the result once every linked
 * market is final, or else only the complete sets, which never wait.
 * `waiting`: what is left until the result is in. Only a pending result
 * falls back to the sets; any other error (a market read that failed, a
 * vault short of collateral) is thrown as it is.
 */
export async function redeemHeld(
  rt: VerdictRuntime,
  ev: EventScripts,
  e: EventUtxo,
  who: Role,
  ttlMs: number,
): Promise<{
  action: ReturnType<typeof eventRedeemParts> | ReturnType<typeof eventBurnParts>;
  burnt: bigint[];
  waiting: bigint[];
  /** With something waiting: when every linked market is final, if known. */
  finalFrom?: number | null;
} | null> {
  const held = eventPositionsOf(await rt.wallets[who].wallet.getUtxos(), ev, e.datum);
  if (held.every((q) => q === 0n)) return null;
  const now = await rt.now();
  try {
    const markets = await linkedMarkets(rt.provider, rt.scripts, e.datum);
    const action = eventRedeemParts(rt.ctx, ev, { event: e, markets, burn: held, now, ttlMs });
    return { action, burnt: held, waiting: held.map(() => 0n) };
  } catch (err) {
    if (!(err instanceof EventPendingError)) throw err;
    const sets = held.reduce((a, b) => (b < a ? b : a));
    if (sets === 0n) throw err;
    const action = eventBurnParts(rt.ctx, ev, { event: e, k: sets, now, ttlMs });
    return { action, burnt: held.map(() => sets), waiting: held.map((q) => q - sets), finalFrom: err.finalFrom };
  }
}
