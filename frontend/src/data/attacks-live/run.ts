// Run the attack report's attacks live: each built against a real market as
// it is now and handed to a script evaluator, which answers which script
// refused it. Nothing is signed and nothing is submitted.
//
// On the chain, the evaluator is the provider's: a Blockfrost-compatible
// POST /utils/txs/evaluate/utxos (this site's /chain proxy forwards it with
// its key; Blockfrost and Demeter answer it), or Ogmios's evaluateTransaction
// through Koios. In practice mode it is the practice ledger, which runs the
// same compiled validators. Each row is set next to what the attack report
// recorded for the same attack.
//
// Loaded lazily (see ./index.ts), with the page that shows it.

import { type IFetcher, TxBuilder } from "@meshsdk/core";
import {
  type AttackEvaluator,
  attackRow,
  blockfrostEvaluator,
  type DeploymentRecord,
  disputeScripts,
  LIVE_ATTACKS,
  type LiveAttackRow,
  ogmiosEvaluator,
  onePerAttack,
  withDetail,
  refsFromRecord,
  runLiveAttacks,
  scriptsFromRecord,
  type VerdictContext,
  verdictsOf,
} from "verdict-off-chain";

import { deployment as appDeployment } from "../../deployments";
import { KOIOS_PROXY, NETWORK } from "../../env";
import { chainTime } from "../chain/ChainClient";
import { type LoadedDispute, loadDispute } from "../chain/dispute";
import type { PracticeSession } from "../practice/session";
import type { ProviderChoice } from "../../provider/resolve";
import { sameSet } from "./compare";

export { type ComparedRow, compareWithReport } from "./compare";

type Network = "preprod" | "preview" | "mainnet";

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; text(): Promise<string> }>;

/** A run of the live attacks. */
export interface LiveAttackRun {
  where: "chain" | "practice";
  /** Who evaluated the scripts, in words. */
  evaluator: string;
  /** The chain (or practice) time the attacks were built at (ms). */
  at: number;
  rows: LiveAttackRow[];
}

/** What to run: every attack against every market it applies to, or one market per attack (default). */
export interface RunScope {
  all?: boolean;
  /** Only the attacks with these keys ("A9", "A23", ...). */
  only?: string[];
  /** Only these markets. */
  marketIds?: string[];
}

/** The keys of the catalogue, in its order. */
export const LIVE_ATTACK_KEYS: string[] = LIVE_ATTACKS.map((a) => a.key);

/**
 * The chain's evaluator for a provider choice: Blockfrost-compatible APIs
 * (this site's /chain proxy among them) answer POST
 * <base>/utils/txs/evaluate/utxos; Koios serves Ogmios at <koios>/ogmios.
 */
export function evaluatorFor(
  choice: ProviderChoice,
  opts: { fetch?: Fetch; koiosProxyBase?: string | null; origin?: string } = {},
): { evaluate: AttackEvaluator; label: string } {
  const f = opts.fetch ?? (globalThis.fetch.bind(globalThis) as unknown as Fetch);
  switch (choice.kind) {
    case "blockfrost-url": {
      const at = new URL(choice.url, opts.origin ?? globalThis.location?.origin ?? "http://localhost");
      const own = at.pathname.startsWith("/chain");
      const primary = blockfrostEvaluator(choice.url, f);
      if (!own) return { evaluate: primary, label: "the Blockfrost-compatible API (utils/txs/evaluate)" };
      // This site's provider may refuse without naming a script (Demeter does): then ask Koios's Ogmios, through this site.
      const net = choice.network === "mainnet" ? "api" : choice.network;
      const koios = opts.koiosProxyBase ? `${opts.koiosProxyBase}/${net}/api/v1/ogmios` : `${at.origin}/koios/${net}/api/v1/ogmios`;
      return {
        evaluate: withDetail(primary, ogmiosEvaluator(koios, f)),
        label: "this site's /chain proxy (utils/txs/evaluate), and Ogmios through Koios when it names no script",
      };
    }
    case "blockfrost":
      return {
        evaluate: blockfrostEvaluator(`https://cardano-${choice.network}.blockfrost.io/api/v0`, f, { project_id: choice.projectId }),
        label: "Blockfrost (utils/txs/evaluate)",
      };
    case "koios": {
      const net = choice.network === "mainnet" ? "api" : choice.network;
      const base = opts.koiosProxyBase ? `${opts.koiosProxyBase}/${net}/api/v1` : `https://${net}.koios.rest/api/v1`;
      return { evaluate: ogmiosEvaluator(`${base}/ogmios`, f), label: "Ogmios through Koios (evaluateTransaction)" };
    }
  }
}

async function contextOf(provider: IFetcher, network: Network, deployment: DeploymentRecord): Promise<VerdictContext> {
  const scripts = scriptsFromRecord(deployment);
  return { scripts, clock: new TxBuilder({ network, provider }), refs: await refsFromRecord(provider, deployment) };
}

async function run(
  p: { provider: IFetcher; network: Network; deployment: DeploymentRecord; dispute: LoadedDispute | null; now: number; evaluate: AttackEvaluator },
  scope: RunScope,
): Promise<LiveAttackRow[]> {
  const ctx = await contextOf(p.provider, p.network, p.deployment);
  const dispute = p.dispute ? disputeScripts(ctx, { arbiter: p.dispute.record.arbiter, bond: p.dispute.record.bond }) : null;
  const unknown = (scope.only ?? []).filter((k) => !LIVE_ATTACK_KEYS.includes(k));
  if (unknown.length) throw new Error(`No live attack is named ${unknown.join(", ")}.`);
  const results = await runLiveAttacks({
    provider: p.provider,
    network: p.network,
    ctx,
    now: p.now,
    dispute,
    evaluate: p.evaluate,
    attacks: scope.only ? LIVE_ATTACKS.filter((a) => scope.only!.includes(a.key)) : LIVE_ATTACKS,
    ...(scope.marketIds && { marketIds: scope.marketIds }),
    ...(!scope.all && { onePerAttack: true }),
  });
  return (scope.all ? results : onePerAttack(results, (r) => r.key)).map(attackRow);
}

/**
 * Put the attacks to the live deployment through the app's provider. The
 * transactions are built from the chain's state as the provider reads it,
 * and evaluated by the chain's evaluator (`evaluatorFor`).
 */
export async function runChainAttacks(
  p: {
    provider: IFetcher;
    choice: ProviderChoice;
    deployment: DeploymentRecord;
    dispute: LoadedDispute | null;
    /** The chain's time (ms); read from the provider when left out. */
    now?: number;
    fetch?: Fetch;
    koiosProxyBase?: string | null;
  } & RunScope,
): Promise<LiveAttackRun> {
  const network = p.choice.network;
  const now = p.now ?? (await chainTime(p.provider as Parameters<typeof chainTime>[0]));
  const { evaluate, label } = evaluatorFor(p.choice, { ...(p.fetch && { fetch: p.fetch }), koiosProxyBase: p.koiosProxyBase ?? null });
  const rows = await run({ provider: p.provider, network, deployment: p.deployment, dispute: p.dispute, now, evaluate }, p);
  return { where: "chain", evaluator: label, at: now, rows };
}

const disputeFiles = import.meta.glob<unknown>("../../../../deployments/*.dispute.json", { eager: true, import: "default" });

/**
 * `runChainAttacks` for this app: its deployment record, its dispute record
 * (when it checks out), and its Koios proxy in the dev server.
 */
export async function runAppChainAttacks(p: { provider: IFetcher; choice: ProviderChoice; fetch?: Fetch } & RunScope): Promise<LiveAttackRun> {
  if (!appDeployment) throw new Error(`No Verdict deployment is recorded for ${NETWORK}.`);
  const dispute = loadDispute(disputeFiles[`../../../../deployments/${NETWORK}.dispute.json`], NETWORK, appDeployment.hashes.outcome);
  const koiosProxyBase = KOIOS_PROXY && globalThis.location ? `${globalThis.location.origin}/koios` : null;
  return runChainAttacks({ ...p, deployment: appDeployment, dispute, koiosProxyBase });
}

/**
 * Put the attacks to a practice session's ledger, at its clock: built the
 * same way, evaluated by the same compiled validators, in this tab.
 */
export async function runPracticeAttacks(session: PracticeSession, scope: RunScope = {}): Promise<LiveAttackRun> {
  const network = session.snapshot.network;
  const deployment = session.deployment;
  const r = session.records;
  const dispute = r.dispute ? loadDispute(r.dispute, network, deployment.hashes.outcome) : null;
  const now = session.now();
  const rows = await run({ provider: session.ledger, network, deployment, dispute, now, evaluate: verdictsOf(session.ledger) }, scope);
  return { where: "practice", evaluator: "the practice ledger (Scalus, the same compiled validators)", at: now, rows };
}

/**
 * Where a chain run and a practice run of the same attacks against the same
 * markets agree: for every attack both evaluated, both accepted its honest
 * twin and the same scripts refused it.
 */
export function sameRefusals(chain: LiveAttackRow[], practice: LiveAttackRow[]): { attack: string; marketId: string; chain: string[]; practice: string[]; same: boolean }[] {
  const out = [];
  for (const c of chain) {
    if (c.verdict !== "refused") continue;
    const p = practice.find((x) => x.attack === c.attack && x.marketId === c.marketId && x.verdict !== undefined);
    if (!p) continue;
    const twins = c.control?.verdict === "accepted" && p.control?.verdict === "accepted";
    out.push({ attack: c.attack, marketId: c.marketId, chain: c.refusedBy, practice: p.refusedBy, same: twins && p.verdict === "refused" && sameSet(p.refusedBy, c.refusedBy) });
  }
  return out;
}
