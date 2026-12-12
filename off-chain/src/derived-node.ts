// Derived markets (markets resolved by other markets) for the CLI: the record
// in deployments/<network>.derived.json, finding a market's formula, and
// proposing it.
//
// A derived market's formula is written twice: in the record, when this CLI
// creates the market, and in the CIP-20 message of its CreateMarket
// (`formulaLines`), so a market created elsewhere can be found too. Either
// way a formula is used only when the instance it gives hashes to the
// resolver the market names: a message cannot make the keeper propose for a
// market that did not commit to that formula.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { message } from "@meshsdk/core";

import { DEPLOYMENTS_DIR, type Role, type VerdictRuntime } from "./deploy-node.js";
import {
  derivedProposalLines,
  derivedProposeParts,
  derivedScripts,
  type DerivedScripts,
  type Formula,
  formulaInLines,
  formulaMarketIds,
  isDerivedMarket,
  listMarkets,
  type MarketUtxo,
  type Outcome,
} from "./verdict/index.js";

export type DerivedEntry = {
  marketId: string;
  formula: Formula;
  /** The instance's script hash: the market's resolver. */
  hash: string;
  rewardAddress: string;
  txs: { create: string; propose?: string };
};

export type DerivedRecord = { network: string; markets: DerivedEntry[] };

export function derivedPath(network: string, dir = DEPLOYMENTS_DIR): string {
  return join(dir, `${network}.derived.json`);
}

export function loadDerivedRecord(network: string, dir = DEPLOYMENTS_DIR): DerivedRecord {
  const path = derivedPath(network, dir);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as DerivedRecord) : { network, markets: [] };
}

/** Add or update a market's entry. */
export function recordDerived(network: string, entry: DerivedEntry, dir = DEPLOYMENTS_DIR): void {
  const rec = loadDerivedRecord(network, dir);
  const others = rec.markets.filter((m) => m.marketId !== entry.marketId);
  const path = derivedPath(network, dir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ network, markets: [...others, entry] }, null, 2)}\n`);
}

/** The instance `formula` gives in this deployment, if `m` names it as its resolver; else null. */
export function derivedFor(rt: VerdictRuntime, m: MarketUtxo, formula: Formula): DerivedScripts | null {
  let d: DerivedScripts;
  try {
    d = derivedScripts(rt.ctx, formula);
  } catch {
    return null;
  }
  return isDerivedMarket(m.datum, d) ? d : null;
}

/**
 * Formulas found so far, by market id (null: the market is not derived, as
 * its creation's message showed). A market's terms never change, and neither
 * does its creation, so a definitive answer is kept; one the provider could
 * not yet give is not (see `findDerived`).
 */
const found = new Map<string, DerivedScripts | null>();

export type FormulaSources = {
  dir?: string;
  /** The CIP-20 lines of a transaction (keepers/questions.ts `txMessage`): null when it has none, undefined when the provider cannot say. */
  read?: (txHash: string) => Promise<string[] | null | undefined>;
  /** The transaction that minted a market's beacon (keepers/questions.ts `beaconMintTx`). */
  mintTx?: (m: MarketUtxo) => Promise<string | null | undefined>;
};

/**
 * The derived instance `m` names, from the record or else its CreateMarket's
 * message; null when `m` is not a derived market with a formula found,
 * undefined when the provider could not say. A null kept for later rounds
 * comes only from a creation message that was read: a provider whose asset
 * index has not yet caught up with the beacon's minting transaction, or that
 * serves the creation without its message for now, is asked again next round.
 */
export async function findDerived(rt: VerdictRuntime, m: MarketUtxo, src: FormulaSources = {}): Promise<DerivedScripts | null | undefined> {
  const r = m.datum.resolver;
  if (r.kind !== "single" || r.credential.kind !== "script") return null;
  const id = m.datum.marketId;
  if (found.has(id)) return found.get(id)!;
  const entry = loadDerivedRecord(rt.network, src.dir).markets.find((e) => e.marketId === id);
  const recorded = entry ? derivedFor(rt, m, entry.formula) : null;
  if (recorded) {
    found.set(id, recorded);
    return recorded;
  }
  if (!src.read || !src.mintTx) return null;
  const created = await src.mintTx(m);
  if (created === undefined) return undefined;
  if (created === null) return null;
  const lines = await src.read(created);
  if (lines === undefined) return undefined;
  if (lines === null) return null;
  const parsed = formulaInLines(lines);
  const d = parsed && parsed.marketId === id ? derivedFor(rt, m, parsed.formula) : null;
  found.set(id, d);
  return d;
}

/**
 * Propose `m`'s outcome from its legs as they are on chain now. `payer` pays
 * the fee; it needs no role in the market.
 */
export async function proposeDerived(
  rt: VerdictRuntime,
  d: DerivedScripts,
  m: MarketUtxo,
  opts: { payer?: Role; ttlMs?: number; legs?: MarketUtxo[]; dir?: string } = {},
): Promise<{ txHash: string; outcome: Outcome; finalizeAfter: number; legsRead: string[] }> {
  const ids = new Set(formulaMarketIds(d.formula));
  const legs = opts.legs ?? (await listMarkets(rt.provider, rt.scripts)).filter((l) => ids.has(l.datum.marketId));
  const action = derivedProposeParts(rt.ctx, d, { market: m, legs, now: await rt.now(), ttlMs: opts.ttlMs ?? 120_000 });
  const lines = derivedProposalLines(m.datum.marketId, action.outcome, action.legsRead);
  const built = await rt.send(opts.payer ?? "resolver", { ...action, parts: [...action.parts, message({ text: lines })] });
  const entry = loadDerivedRecord(rt.network, opts.dir).markets.find((e) => e.marketId === m.datum.marketId);
  if (entry) recordDerived(rt.network, { ...entry, txs: { ...entry.txs, propose: built.txHash } }, opts.dir);
  return { txHash: built.txHash, outcome: action.outcome, finalizeAfter: action.finalizeAfter, legsRead: action.legsRead };
}
