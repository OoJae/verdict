// ADA/USD threshold questions and how they resolve. The question document
// names two public sources and a void rule; `answer` applies exactly that
// rule, so anyone (the resolver, the guardian, or a browser) can recompute a
// proposal from the same public data. Browser-safe: plain `fetch`, no Node
// built-ins, no custom headers in the browser (both sources allow CORS).

import type { Outcome } from "./types.js";
import { type QuestionDoc, questionText } from "./question.js";

export const SOURCES = [
  "Kraken: GET https://api.kraken.com/0/public/OHLC?pair=ADAUSD&interval=1 (1-minute candles)",
  "Coinbase Exchange: GET https://api.exchange.coinbase.com/products/ADA-USD/candles?granularity=60",
];

const PRICE_RULE =
  "The price is the mean of the two sources' closes of their latest 1-minute candle that opens " +
  "before the observation time and at most 10 minutes before it.";

export const VOID_RULE =
  "Void if either source has no such candle, or the two closes differ by more than 0.5% of the lower one.";

/**
 * How a wrong proposal can be stopped, as the question states it. "veto": the
 * guardian is a key multisig that vetoes (the original version of the text, which
 * every market opened before open disputes hashed). "dispute": the guardian is
 * the dispute script, so anyone can dispute by locking a bond and the arbiter
 * decides (the second version). Only the last sentence differs.
 */
export type Challenge = "veto" | "dispute";

/** Every version of the question text, from the oldest. */
export const CHALLENGES: readonly Challenge[] = ["veto", "dispute"];

const CHALLENGE_RULE: Record<Challenge, string> = {
  veto: "The resolver proposes; a 2-of-3 guardian may veto a wrong proposal within the challenge window.",
  dispute:
    "The resolver proposes; within the challenge window anyone may dispute a wrong proposal by locking a bond, and the arbiter decides.",
};

/**
 * A threshold question on ADA/USD at `observeAt` (POSIX ms, on a minute).
 * `challenge` says how a wrong proposal is stopped; it must match the
 * guardian the market snapshots, so pass "dispute" when the config's guardian
 * is the dispute script. The default writes the text of markets opened before
 * open disputes, so their hashes still verify.
 */
export function adaUsdQuestion(threshold: string, observeAt: number, challenge: Challenge = "veto"): QuestionDoc {
  const when = new Date(observeAt).toISOString().replace(":00.000Z", " UTC").replace("T", " ");
  return {
    title: `Will ADA/USD be at or above ${threshold} USD at ${when}?`,
    description:
      `Resolves Yes if the ADA/USD price at ${when} is at or above ${threshold} USD, otherwise No. ` +
      `${PRICE_RULE} ${CHALLENGE_RULE[challenge]}`,
    sources: SOURCES,
    voidRule: VOID_RULE,
  };
}

/** Every version of an ADA/USD question for these terms, from the oldest: one of them is the text a market hashed. */
export function adaUsdQuestions(threshold: string, observeAt: number): QuestionDoc[] {
  return CHALLENGES.map((c) => adaUsdQuestion(threshold, observeAt, c));
}

export type AdaUsdTerms = { threshold: string; observeAt: number };

const TITLE = /^Will ADA\/USD be at or above ([0-9]+(?:\.[0-9]+)?) USD at (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC\?$/;

/**
 * The terms of an ADA/USD threshold question exactly as `adaUsdQuestion`
 * writes it, in either version, or null for any other question: the rules
 * applied must be the rules committed, so a document whose description,
 * sources or void rule differ in any way is not this question. A threshold
 * finer than the 10^-12 that `answer` compares in is refused too.
 */
export function adaUsdTerms(q: QuestionDoc): AdaUsdTerms | null {
  const m = TITLE.exec(q.title);
  if (!m) return null;
  const threshold = m[1]!;
  if ((threshold.split(".")[1] ?? "").length > DECIMALS) return null;
  const observeAt = Date.parse(`${m[2]}T${m[3]}:00Z`);
  if (!Number.isFinite(observeAt)) return null;
  const text = questionText(q);
  if (!adaUsdQuestions(threshold, observeAt).some((v) => questionText(v) === text)) return null;
  return { threshold, observeAt };
}

/**
 * Each source's close (USD per ADA) for an observation time, or null when the
 * source answered and has no such candle. A source that did not answer (an
 * HTTP error, a refusal such as a rate limit, a timeout, a reply that is not
 * candles) is named in `errors`, with why: its close reads null too, but that
 * is not "no candle", and the void rule must not be applied to it.
 */
export type Observation = {
  kraken: number | null;
  coinbase: number | null;
  errors?: { kraken?: string; coinbase?: string };
};

/** How far before the observation time a candle may open (seconds). */
export const OBSERVATION_WINDOW_S = 600;

/** How long one price request may take before it counts as not answered. */
export const FETCH_TIMEOUT_MS = 10_000;

/** How far back Kraken serves 1-minute candles (720 of them). */
export const KRAKEN_HISTORY_MS = 12 * 60 * 60_000;

/**
 * Whether Kraken can still serve the candles an observation needs (the 10
 * minutes before it), with a margin for "about 12 hours". Past that, Kraken
 * answers with no candle for the minute: missing data, not the rule's "none".
 */
export function krakenCovers(observeAt: number, now: number): boolean {
  return now - observeAt <= KRAKEN_HISTORY_MS - 15 * 60_000;
}

const inBrowser = typeof (globalThis as { window?: unknown }).window !== "undefined";
const HEADERS: Record<string, string> = inBrowser ? {} : { "User-Agent": "verdict-resolver" };

/** Close of the latest candle with open time in [obs − 10 min, obs). */
function latestBefore(candles: { t: number; close: number }[], obsS: number): number | null {
  const ok = candles.filter((c) => c.t < obsS && c.t >= obsS - OBSERVATION_WINDOW_S).sort((a, b) => b.t - a.t);
  const close = ok[0]?.close;
  if (close === undefined) return null;
  // A candle whose close is not a number is a broken reply, not a missing candle.
  if (!Number.isFinite(close)) throw new Error("a candle's close is not a number");
  return close;
}

export function krakenUrl(obsS: number): string {
  return `https://api.kraken.com/0/public/OHLC?pair=ADAUSD&interval=1&since=${obsS - OBSERVATION_WINDOW_S - 60}`;
}

export function coinbaseUrl(obsS: number): string {
  const start = new Date((obsS - OBSERVATION_WINDOW_S - 60) * 1000).toISOString();
  const end = new Date(obsS * 1000).toISOString();
  return `https://api.exchange.coinbase.com/products/ADA-USD/candles?granularity=60&start=${start}&end=${end}`;
}

// Each source reader returns the close, or null when the source answered with
// no candle in the window, and throws when the source did not answer.

async function kraken(obsS: number, timeoutMs: number): Promise<number | null> {
  const r = await fetch(krakenUrl(obsS), { headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = (await r.json()) as { error?: unknown[]; result?: Record<string, unknown> };
  // Kraken refuses (a rate limit, an outage) with HTTP 200 and an error list.
  if (j.error?.length) throw new Error(j.error.map(String).join("; "));
  const rows = Object.entries(j.result ?? {}).find(([k]) => k !== "last")?.[1];
  if (!Array.isArray(rows)) throw new Error("the reply holds no candles");
  // [time, open, high, low, close, vwap, volume, count]; the last row may still be open.
  const closed = rows.filter((x: unknown[]) => Number(x[0]) + 60 <= obsS);
  return latestBefore(closed.map((x: unknown[]) => ({ t: Number(x[0]), close: Number(x[4]) })), obsS);
}

async function coinbase(obsS: number, timeoutMs: number): Promise<number | null> {
  const r = await fetch(coinbaseUrl(obsS), { headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const rows = (await r.json()) as unknown;
  if (!Array.isArray(rows)) throw new Error("the reply holds no candles");
  // [time, low, high, open, close, volume]
  return latestBefore(rows.map((x: unknown[]) => ({ t: Number(x[0]), close: Number(x[4]) })), obsS);
}

/**
 * Both sources' closes for an observation time: a close, null where a source
 * answered with no candle in the window, or an entry in `errors` where it did
 * not answer (each request gives up after `timeoutMs`). Kraken serves
 * 1-minute candles for about the last 12 hours only (`krakenCovers`), so an
 * observation older than that reads Kraken as null: check old resolutions
 * against the evidence the proposal carries on chain.
 */
export async function observe(observeAt: number, opts: { timeoutMs?: number } = {}): Promise<Observation> {
  const obsS = Math.floor(observeAt / 1000);
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
  const errors: { kraken?: string; coinbase?: string } = {};
  const read = (name: "kraken" | "coinbase", p: Promise<number | null>) =>
    p.catch((e: unknown) => {
      errors[name] = e instanceof Error ? e.message : String(e);
      return null;
    });
  const [k, c] = await Promise.all([read("kraken", kraken(obsS, timeoutMs)), read("coinbase", coinbase(obsS, timeoutMs))]);
  return errors.kraken !== undefined || errors.coinbase !== undefined ? { kraken: k, coinbase: c, errors } : { kraken: k, coinbase: c };
}

const DECIMALS = 12;

/** A non-negative decimal as an integer of 10^-12 units (exact for API prices and thresholds). */
function scaled(x: number | string): bigint {
  let s = typeof x === "number" ? String(x) : x.trim();
  if (/e/i.test(s)) s = Number(s).toFixed(DECIMALS);
  const m = /^(\d+)(?:\.(\d*))?$/.exec(s);
  if (!m) throw new Error(`Not a non-negative decimal: ${x}`);
  const frac = (m[2] ?? "").slice(0, DECIMALS).padEnd(DECIMALS, "0");
  return BigInt(m[1]!) * 10n ** BigInt(DECIMALS) + BigInt(frac);
}

/**
 * The outcome the question document's rules give for an observation, in
 * exact decimal arithmetic: Void when a close is missing or the closes differ
 * by more than 0.5% of the lower; otherwise Yes when their mean is at or
 * above the threshold. A source named in `obs.errors` did not answer, so the
 * rule has nothing to apply to it: do not call this until it has.
 */
export function answer(obs: Observation, threshold: string): Outcome {
  const { kraken: k, coinbase: c } = obs;
  if (k === null || c === null || !(k > 0) || !(c > 0)) return "Void";
  const K = scaled(k);
  const C = scaled(c);
  const lo = K < C ? K : C;
  const diff = K > C ? K - C : C - K;
  if (diff * 1000n > 5n * lo) return "Void";
  return K + C >= 2n * scaled(threshold) ? "Yes" : "No";
}

/** The current price (mean of both sources' latest closes), for choosing thresholds. */
export async function spot(now: number): Promise<number | null> {
  const o = await observe(now);
  if (o.kraken === null && o.coinbase === null) return null;
  if (o.kraken === null) return o.coinbase;
  if (o.coinbase === null) return o.kraken;
  return (o.kraken + o.coinbase) / 2;
}

/**
 * The evidence lines a resolver's proposal (or a guardian's decision) carries
 * in its CIP-20 message (metadata label 674), and their parser: anyone can
 * compare the proposal's stated closes with the sources. CIP-20 lines hold at
 * most 64 bytes, so each id stands alone on the line after its label.
 */
export function evidenceLines(p: {
  action: string;
  outcome: Outcome;
  marketId: string;
  questionHash: string;
  observation: Observation;
  terms: AdaUsdTerms;
}): string[] {
  const o = p.observation;
  return [
    `verdict ${p.action} ${p.outcome}`,
    "market",
    p.marketId,
    "question",
    p.questionHash,
    `kraken ${o.kraken ?? "none"} coinbase ${o.coinbase ?? "none"}`,
    `threshold ${p.terms.threshold} at ${new Date(p.terms.observeAt).toISOString()}`,
  ];
}

/**
 * The `msg` lines of a transaction's CIP-20 message (label 674), from the
 * metadata shapes providers serve: `{ "674": { msg } }` (Koios `metadata`,
 * or a plain label map) and `[{ label: "674", json_metadata: { msg } }]`
 * (Blockfrost). Null when there is none.
 */
export function cip20Lines(meta: unknown): string[] | null {
  let body: unknown = null;
  if (Array.isArray(meta)) {
    const row = meta.find((r) => r && typeof r === "object" && String((r as { label?: unknown }).label) === "674");
    body = row ? ((row as { json_metadata?: unknown }).json_metadata ?? null) : null;
  } else if (meta && typeof meta === "object") {
    body = (meta as Record<string, unknown>)["674"] ?? null;
  }
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return null;
    }
  }
  const msg = body && typeof body === "object" ? (body as { msg?: unknown }).msg : null;
  if (typeof msg === "string") return [msg];
  if (!Array.isArray(msg) || !msg.every((x) => typeof x === "string")) return null;
  return msg as string[];
}

/** The most bytes a CIP-20 message line may hold. */
export const CIP20_LINE_BYTES = 64;

export type Evidence = {
  action: string;
  outcome: Outcome;
  marketId: string;
  questionHash: string;
  observation: Observation;
  threshold: string;
  observeAt: number;
};

/** Parse `evidenceLines` back (null when the lines are not Verdict evidence). */
export function parseEvidence(lines: string[]): Evidence | null {
  const [head, marketLabel, market, questionLabel, question, closes, when] = lines;
  const h = /^verdict (\S+) (Yes|No|Void)$/.exec(head ?? "");
  const hex64 = /^[0-9a-f]{64}$/;
  const c = /^kraken (\S+) coinbase (\S+)$/.exec(closes ?? "");
  const w = /^threshold ([0-9]+(?:\.[0-9]+)?) at (\S+)$/.exec(when ?? "");
  if (!h || marketLabel !== "market" || !hex64.test(market ?? "") || questionLabel !== "question") return null;
  if (!hex64.test(question ?? "") || !c || !w) return null;
  const num = (s: string) => (s === "none" ? null : Number.isFinite(Number(s)) ? Number(s) : null);
  const observeAt = Date.parse(w[2]!);
  if (!Number.isFinite(observeAt)) return null;
  return {
    action: h[1]!,
    outcome: h[2] as Outcome,
    marketId: market!,
    questionHash: question!,
    observation: { kraken: num(c[1]!), coinbase: num(c[2]!) },
    threshold: w[1]!,
    observeAt,
  };
}

/**
 * The CIP-20 message a CreateMarket carries for an ADA/USD question: its
 * terms, so that anyone can rebuild the question (each version of
 * `adaUsdQuestion` is a function of the threshold and the observation time)
 * and check it against the market's `question_hash` without a list of
 * question documents. Same
 * layout as `evidenceLines`, with "create" for the action and no closes.
 */
export function creationLines(p: { marketId: string; questionHash: string; terms: AdaUsdTerms }): string[] {
  return [
    "verdict create ada-usd",
    "market",
    p.marketId,
    "question",
    p.questionHash,
    `threshold ${p.terms.threshold} at ${new Date(p.terms.observeAt).toISOString()}`,
  ];
}

/**
 * The ADA/USD question a Verdict message names: a creation message
 * (`creationLines`) or resolution evidence (`evidenceLines`), both of which
 * state the market, its question hash and the terms. The question is rebuilt
 * from the terms, in every version (`adaUsdQuestions`), since the message does
 * not say which one the market hashed. One of them is the market's only if
 * its text (`questionText`) hashes to the market's `question_hash`, which the
 * caller must check, since this SDK leaves hashing to the caller.
 */
export function questionInLines(lines: string[]): { marketId: string; questionHash: string; questions: QuestionDoc[] } | null {
  const [head, marketLabel, market, questionLabel, question] = lines;
  const hex64 = /^[0-9a-f]{64}$/;
  if (!/^verdict \S+/.test(head ?? "") || marketLabel !== "market" || questionLabel !== "question") return null;
  if (!hex64.test(market ?? "") || !hex64.test(question ?? "")) return null;
  for (const line of lines.slice(5)) {
    const w = /^threshold ([0-9]+(?:\.[0-9]+)?) at (\S+)$/.exec(line);
    if (!w) continue;
    const observeAt = Date.parse(w[2]!);
    // adaUsdQuestion states the time to the minute.
    if (!Number.isFinite(observeAt) || observeAt % 60_000 !== 0) return null;
    return { marketId: market!, questionHash: question!, questions: adaUsdQuestions(w[1]!, observeAt) };
  }
  return null;
}
