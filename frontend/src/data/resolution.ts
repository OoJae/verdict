// Re-checking an ADA/USD market's resolution in the browser: the question
// document's rule (the SDK's `answer`) applied to closes fetched now, next to
// what the chain says and the evidence the resolution steps stated. Pure:
// the caller fetches (client.observe, client.evidenceOf) and passes `now`.
//
// Kraken serves 1-minute candles for about the last 12 hours only. An older
// observation reads Kraken as null, and `answer` would then say Void; that is
// never presented as a contradiction. The check says Kraken's history no
// longer covers the minute and compares what can still be checked.

import { answer, parseEvidence } from "verdict-off-chain";

import type { Evidence, Observation, Outcome, PosixMs, Status, TxHash } from "./types";

const MIN = 60_000;

/** How far back Kraken serves 1-minute candles (720 of them). */
export const KRAKEN_HISTORY_MS = 12 * 60 * MIN;

/**
 * Whether Kraken can still serve the candles an observation needs (the 10
 * minutes before it), with a margin for "about 12 hours".
 */
export function krakenCovers(observeAt: PosixMs, now: PosixMs): boolean {
  return now - observeAt <= KRAKEN_HISTORY_MS - 15 * MIN;
}

// ------------------------------------------------------------------ CIP-20 evidence

/** Most bytes one CIP-20 line (a metadata string) holds; Mesh splits longer texts. */
export const CIP20_LINE_BYTES = 64;

const bytes = (s: string) => new TextEncoder().encode(s).length;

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

/**
 * The lines a CIP-20 message of `texts` holds on chain: each text cut into
 * lines of at most 64 bytes at character boundaries, as Mesh's `message` part
 * writes them. (Demo evidence is stored this way.)
 */
export function splitCip20(texts: string[]): string[] {
  const out: string[] = [];
  for (const t of texts) {
    if (bytes(t) <= CIP20_LINE_BYTES) {
      out.push(t);
      continue;
    }
    let line = "";
    for (const ch of t) {
      if (bytes(line + ch) > CIP20_LINE_BYTES) {
        out.push(line);
        line = "";
      }
      line += ch;
    }
    out.push(line);
  }
  return out;
}

/**
 * Undo the 64-byte split a CIP-20 message is written with: a line of exactly
 * 64 bytes continues on the next one. (Evidence lines such as `market <64 hex>`
 * are longer than a metadata string may be, so they arrive in two pieces.)
 */
export function rejoinCip20(lines: string[]): string[] {
  const out: string[] = [];
  let cur: string | null = null;
  for (const l of lines) {
    cur = cur === null ? l : cur + l;
    if (bytes(l) !== CIP20_LINE_BYTES) {
      out.push(cur);
      cur = null;
    }
  }
  if (cur !== null) out.push(cur);
  return out;
}

/** Verdict evidence in a CIP-20 message, as written or as split on chain; null when it is not evidence. */
export function evidenceFromLines(lines: string[], txHash: TxHash | null): Evidence | null {
  const e = parseEvidence(lines) ?? parseEvidence(rejoinCip20(lines));
  if (!e) return null;
  return {
    action: e.action,
    outcome: e.outcome,
    marketId: e.marketId,
    observation: { kraken: e.observation.kraken, coinbase: e.observation.coinbase },
    source: "metadata",
    txHash,
    threshold: e.threshold,
    observeAt: e.observeAt,
  };
}

/** The evidence a check compares the closes with: the proposal's, any other on chain, else the stage record. */
export function pickEvidence(set: { onChain: Evidence[]; stage: Evidence | null }): Evidence | null {
  return set.onChain.find((e) => e.action === "propose") ?? set.onChain[0] ?? set.stage ?? null;
}

// ------------------------------------------------------------------ the check

export interface ChainOutcome {
  outcome: Outcome;
  /** Who stated it, as a sentence subject: "the resolver proposed". */
  by: string;
  kind: "proposed" | "vetoed" | "decided";
}

/** The outcome the market's status states (decided over proposed), or null when nothing was proposed. */
export function chainOutcomeOf(status: Status): ChainOutcome | null {
  switch (status.type) {
    case "Open":
      return null;
    case "Proposed":
      return { outcome: status.outcome, by: "the resolver proposed", kind: "proposed" };
    case "Disputed":
      return { outcome: status.proposed, by: "the resolver proposed", kind: "vetoed" };
    case "Decided":
      return { outcome: status.outcome, by: "the guardian decided", kind: "decided" };
  }
}

export type SourceName = "Kraken" | "Coinbase";

export type SourceStatus = "match" | "differs" | "expired" | "missing" | "unstated";

export interface SourceCheck {
  name: SourceName;
  /** The close fetched now (null: none). */
  fresh: number | null;
  /** The close the evidence states (null: "none"; undefined: no evidence). */
  stated: number | null | undefined;
  status: SourceStatus;
  text: string;
}

export type CheckVerdict = "matches" | "differs" | "partial" | "unavailable" | "unproposed";

export interface ResolutionCheck {
  verdict: CheckVerdict;
  /** The plain verdict, one sentence. */
  headline: string;
  /** The rule applied to the closes fetched now; null when they are incomplete. */
  computed: Outcome | null;
  /** Mean of the two closes fetched now, when both are there. */
  mean: number | null;
  chain: ChainOutcome | null;
  sources: SourceCheck[];
  notes: string[];
}

export interface CheckInput {
  threshold: string;
  observeAt: PosixMs;
  /** When the closes were fetched. */
  now: PosixMs;
  fresh: Observation;
  status: Status;
  /** The evidence to compare closes with (see `pickEvidence`), or null. */
  evidence: Evidence | null;
}

/** Closes are decimals from the same API strings; a relative 1e-9 absorbs float noise only. */
export function sameClose(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

const fmt = (v: number | null | undefined) => (v === null || v === undefined ? "none" : String(v));

function sourceCheck(name: SourceName, fresh: number | null, stated: number | null | undefined, expired: boolean): SourceCheck {
  if (fresh === null) {
    if (expired) {
      return { name, fresh, stated, status: "expired", text: "Kraken's 1-minute history no longer covers that minute" };
    }
    if (stated === null) return { name, fresh, stated, status: "match", text: "no close for that minute, as the evidence states" };
    return { name, fresh, stated, status: "missing", text: "returned no close for that minute" };
  }
  if (stated === undefined) return { name, fresh, stated, status: "unstated", text: "no stated close to compare with" };
  if (stated === null) return { name, fresh, stated, status: "differs", text: `the evidence states none, the source gives ${fresh}` };
  if (sameClose(fresh, stated)) return { name, fresh, stated, status: "match", text: "matches the stated close" };
  return { name, fresh, stated, status: "differs", text: `differs from the stated ${stated}` };
}

/**
 * The plain verdict of a re-check: "matches" or "differs" when both closes
 * are known now; "partial" when one is missing (never a contradiction: Kraken
 * history expiring is said as such); "unproposed" when nothing was proposed.
 */
export function checkResolution(input: CheckInput): ResolutionCheck {
  const { fresh, threshold, status, evidence } = input;
  const chain = chainOutcomeOf(status);
  const stated = evidence?.observation;
  const krakenExpired = fresh.kraken === null && !krakenCovers(input.observeAt, input.now);
  const sources = [
    sourceCheck("Kraken", fresh.kraken, stated ? stated.kraken : undefined, krakenExpired),
    sourceCheck("Coinbase", fresh.coinbase, stated ? stated.coinbase : undefined, false),
  ];
  const notes: string[] = [];
  const mean = fresh.kraken !== null && fresh.coinbase !== null ? (fresh.kraken + fresh.coinbase) / 2 : null;

  if (status.type === "Disputed") {
    notes.push(
      input.now >= status.decideBy
        ? "The guardian vetoed the proposal and did not decide before decide_by, so the market resolved Void: every token pays half a unit."
        : "The guardian vetoed the proposal; it may still decide the outcome before decide_by.",
    );
  }

  // Known now: both closes, or a missing one the evidence also states as missing.
  const known = sources.every((s) => s.fresh !== null || (s.status === "match" && s.stated === null));
  if (known) {
    const computed = answer({ kraken: fresh.kraken, coinbase: fresh.coinbase }, threshold);
    for (const s of sources) {
      if (s.status === "differs") notes.push(`The evidence states ${s.name} ${fmt(s.stated)}, but ${s.name} now gives ${fmt(s.fresh)}.`);
    }
    if (!chain) {
      return { verdict: "unproposed", headline: `The sources give ${computed}. Nothing has been proposed.`, computed, mean, chain, sources, notes };
    }
    const same = computed === chain.outcome;
    const headline = same
      ? `Matches: the sources give ${computed}, and ${chain.by} ${chain.outcome}.`
      : `Differs: the sources give ${computed}, but ${chain.by} ${chain.outcome}.`;
    return { verdict: same ? "matches" : "differs", headline, computed, mean, chain, sources, notes };
  }

  const [k, c] = sources as [SourceCheck, SourceCheck];
  if (fresh.kraken === null && fresh.coinbase === null) {
    const why = krakenExpired ? "Kraken history expired and Coinbase returned no close" : "neither source returned a close for that minute";
    return { verdict: "unavailable", headline: `Can't re-check: ${why}.`, computed: null, mean, chain, sources, notes };
  }

  const missing = fresh.kraken === null ? k : c;
  const present = fresh.kraken === null ? c : k;
  const reason = missing.status === "expired" ? "Kraken history expired" : `${missing.name} returned no close for that minute`;
  const compared =
    present.status === "match"
      ? `${present.name} close matches the stated evidence`
      : present.status === "differs"
        ? `${present.name} close differs from the stated evidence`
        : `there is no stated evidence to compare the ${present.name} close with`;
  if (missing.status === "expired") {
    notes.unshift(
      "Kraken serves 1-minute candles for about the last 12 hours only, so it can no longer be read for this minute. That is not a contradiction of the evidence.",
    );
  }
  if (present.status === "differs") {
    notes.push(`The evidence states ${present.name} ${fmt(present.stated)}, but ${present.name} now gives ${fmt(present.fresh)}.`);
  }
  if (typeof missing.stated === "number") {
    const sub: Observation =
      missing.name === "Kraken"
        ? { kraken: missing.stated, coinbase: fresh.coinbase }
        : { kraken: fresh.kraken, coinbase: missing.stated };
    const a = answer(sub, threshold);
    const vs = chain ? (a === chain.outcome ? `, the outcome ${chain.by}` : `, not the ${chain.outcome} ${chain.by}`) : "";
    notes.push(`With the stated ${missing.name} close (${missing.stated}) and the ${present.name} close fetched now, the rule gives ${a}${vs}.`);
  }
  return { verdict: "partial", headline: `Can't fully re-check: ${reason}; ${compared}.`, computed: null, mean, chain, sources, notes };
}
