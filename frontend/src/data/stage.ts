// The stage record (deployments/<network>.stage.json): what `stage-demo` did
// for each staged market, including the closes it observed. The keeper
// rewrites it while it runs, so every field is optional here and anything
// malformed is skipped rather than trusted.

import type { Evidence, Hex, Observation, Outcome, PosixMs } from "./types";

export interface StageMarket {
  label: string | null;
  target: string | null;
  marketId: Hex;
  threshold: string | null;
  questionHash: Hex | null;
  observeAt: PosixMs | null;
  /** The closes the staging run observed, and the outcome its rule gave. */
  observation: (Observation & { outcome: Outcome | null }) | null;
  proposed: Outcome | null;
  decided: Outcome | null;
  /** Transaction hashes by step (e.g. create, propose, veto, arbitrate; dispute, decide, settle for a staged dispute). */
  txs: Record<string, string>;
  /** What became of a staged dispute's bond, in the record's words (dispute-demo.json). */
  bond: string | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const hex32 = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const outcome = (v: unknown): Outcome | null => (v === "Yes" || v === "No" || v === "Void" ? v : null);
const close = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
const time = (v: unknown): PosixMs | null => {
  const t = typeof v === "string" ? Date.parse(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(t) ? t : null;
};

/** The record says "tADA" for test ADA; the app says ADA everywhere, so its text does too. */
const inAda = (s: string | null): string | null => s?.replace(/\btADA\b/g, "ADA") ?? null;

/** The staged markets of a stage record; tolerant of a record still being written. */
export function parseStage(raw: unknown): StageMarket[] {
  if (!isObj(raw) || !Array.isArray(raw.markets)) return [];
  const out: StageMarket[] = [];
  for (const m of raw.markets) {
    if (!isObj(m) || !hex32(m.marketId)) continue;
    const timeline = isObj(m.timeline) ? m.timeline : {};
    const obs = isObj(m.observation) ? m.observation : null;
    const txs: Record<string, string> = {};
    if (isObj(m.txs)) for (const [k, v] of Object.entries(m.txs)) if (typeof v === "string") txs[k] = v;
    out.push({
      label: str(m.label),
      target: str(m.target),
      marketId: m.marketId,
      threshold: str(m.threshold),
      questionHash: hex32(m.questionHash) ? m.questionHash : null,
      observeAt: time(timeline.observeAt),
      observation: obs ? { kraken: close(obs.kraken), coinbase: close(obs.coinbase), outcome: outcome(obs.outcome) } : null,
      proposed: outcome(m.proposed),
      decided: outcome(m.decided),
      txs,
      bond: inAda(str(m.bond)),
    });
  }
  return out;
}

/** A staged dispute's steps in order, with their transactions: empty unless the record has a dispute transaction. */
export function disputeHistory(s: StageMarket): { step: string; tx: string }[] {
  if (!hex32(s.txs.dispute)) return [];
  const steps: [string, string][] = [
    ["propose", s.proposed ? `Proposed ${s.proposed}` : "Proposed"],
    ["dispute", "Disputed with a bond"],
    ["decide", s.decided ? `The arbiter decided ${s.decided}` : "The arbiter decided"],
    ["stand", "The proposal was let stand"],
    ["settle", "Bond settled"],
  ];
  return steps.filter(([k]) => hex32(s.txs[k])).map(([k, step]) => ({ step, tx: s.txs[k]! }));
}

/** Transaction hashes of a staged market's resolution steps (propose, veto, arbitrate/decide). */
export function resolutionTxs(s: StageMarket): string[] {
  return ["propose", "veto", "arbitrate", "decide"].map((k) => s.txs[k]).filter((v): v is string => hex32(v));
}

/** The stage record's observation as evidence, or null when it has none. */
export function stageEvidence(s: StageMarket): Evidence | null {
  if (!s.observation) return null;
  return {
    action: "stage",
    outcome: s.observation.outcome,
    marketId: s.marketId,
    observation: { kraken: s.observation.kraken, coinbase: s.observation.coinbase },
    source: "stage",
    txHash: null,
    threshold: s.threshold,
    observeAt: s.observeAt,
  };
}
