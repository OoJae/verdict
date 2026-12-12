// The committed results of the live attack checks: reports/live-attacks/
// <network>.json (each attack built against a live market and evaluated by
// the chain) and <network>.proof.json (the same transactions evaluated by the
// practice ledger and by the chain), both written by off-chain's
// `just live-attacks`. Pure parsing; the files are bundled by the page that
// shows them.

import type { LiveAttackRow } from "verdict-off-chain";

export type LiveReportRow = LiveAttackRow & {
  /** When this row was evaluated (ISO), when it differs from the run's. */
  at?: string;
};

export interface LiveReport {
  network: string;
  evaluator: string;
  at: string;
  note: string;
  results: LiveReportRow[];
}

/** One transaction of the proof, evaluated by the practice ledger and by the chain. */
export interface ProofTx {
  txHash: string;
  tx: string;
  practice: { refusedBy: string[] };
  chain: { refusedBy: string[]; answer: unknown };
}

/** An attack of the proof and its honest twin (`control`), each evaluated by both. */
export interface ProofCase extends ProofTx {
  attack: string;
  id: string;
  title: string;
  marketId: string;
  recorded: string[];
  /** What the attack changed in its honest twin. */
  changed: string[];
  control: ProofTx;
}

export interface ProofReport {
  network: string;
  snapshot: { block: number; time: string };
  at: string;
  evaluator: string;
  note: string;
  cases: ProofCase[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

function isRow(v: unknown): v is LiveReportRow {
  return isObj(v) && typeof v.attack === "string" && typeof v.marketId === "string" && strings(v.refusedBy) && strings(v.recorded) && typeof v.matches === "boolean";
}

/** A live attack report, or null when the file is not one. */
export function parseLiveReport(raw: unknown): LiveReport | null {
  if (!isObj(raw) || typeof raw.network !== "string" || !Array.isArray(raw.results) || !raw.results.every(isRow)) return null;
  return {
    network: raw.network,
    evaluator: String(raw.evaluator ?? ""),
    at: String(raw.at ?? ""),
    note: String(raw.note ?? ""),
    results: raw.results,
  };
}

function isTx(v: unknown): v is ProofTx {
  return isObj(v) && typeof v.tx === "string" && isObj(v.practice) && strings(v.practice.refusedBy) && isObj(v.chain) && strings(v.chain.refusedBy);
}

function isCase(v: unknown): v is ProofCase {
  return isObj(v) && typeof v.attack === "string" && strings(v.changed) && isTx(v) && isTx(v.control);
}

/** A proof file, or null when the file is not one. */
export function parseProof(raw: unknown): ProofReport | null {
  if (!isObj(raw) || typeof raw.network !== "string" || !Array.isArray(raw.cases) || !raw.cases.every(isCase)) return null;
  const snap = isObj(raw.snapshot) ? raw.snapshot : {};
  return {
    network: raw.network,
    snapshot: { block: Number(snap.block ?? 0), time: String(snap.time ?? "") },
    at: String(raw.at ?? ""),
    evaluator: String(raw.evaluator ?? ""),
    note: String(raw.note ?? ""),
    cases: raw.cases,
  };
}
