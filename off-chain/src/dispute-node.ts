// Open disputes for the CLI: the record in deployments/<network>.dispute.json,
// registering the dispute guardian, the committee switching new markets to
// it, and the transactions a holder or keeper submits (dispute, let stand,
// settle). See src/verdict/dispute.ts and `dispute` in spec/verdict.md §5.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { DEPLOYMENTS_DIR, type Role, type VerdictRuntime } from "./deploy-node.js";
import { safeErrorText } from "./node.js";
import {
  applyConfigParts,
  bondFate,
  type BondUtxo,
  type Challenge,
  challengeParts,
  type Credential,
  disputeScripts,
  type DisputeScripts,
  getMarket,
  isDisputable,
  listBonds,
  listMarkets,
  type MarketConfig,
  proposeConfigParts,
  readCommittee,
  readConfig,
  registerDisputeParts,
  settleBondParts,
  standFrom,
  standParts,
} from "./verdict/index.js";

export type DisputeRecord = {
  network: string;
  arbiter: Credential;
  /** Lovelace, as a decimal string. */
  bond: string;
  hash: string;
  address: string;
  rewardAddress: string;
  txs: { register?: string; propose?: string; apply?: string };
};

/** 50 ADA on preprod: enough that disputing is a decision, small enough for a test wallet. */
export const DEFAULT_BOND = 50_000_000n;

export function disputePath(network: string, dir = DEPLOYMENTS_DIR): string {
  return join(dir, `${network}.dispute.json`);
}

export function loadDisputeRecord(network: string, dir = DEPLOYMENTS_DIR): DisputeRecord | null {
  const p = disputePath(network, dir);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf-8")) as DisputeRecord) : null;
}

function save(rec: DisputeRecord, dir: string): void {
  const p = disputePath(rec.network, dir);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${JSON.stringify(rec, null, 2)}\n`);
}

/** Rebuild the dispute script from its record, and check it. */
export function disputeFromRecord(rt: VerdictRuntime, rec: DisputeRecord): DisputeScripts {
  const d = disputeScripts(rt.ctx, { arbiter: rec.arbiter, bond: BigInt(rec.bond) });
  if (d.hash !== rec.hash || d.address !== rec.address || d.rewardAddress !== rec.rewardAddress) {
    throw new Error(`${rec.network}.dispute.json does not match this deployment's outcome policy`);
  }
  return d;
}

export function requireDispute(rt: VerdictRuntime, dir = DEPLOYMENTS_DIR): DisputeScripts {
  const rec = loadDisputeRecord(rt.network, dir);
  if (!rec?.txs.register) throw new Error(`No dispute guardian on ${rt.network}: run dispute-deploy before this`);
  return disputeFromRecord(rt, rec);
}

/** The dispute guardian, when this network has one; null otherwise. */
export function disputeOrNull(rt: VerdictRuntime, dir = DEPLOYMENTS_DIR): DisputeScripts | null {
  const rec = loadDisputeRecord(rt.network, dir);
  return rec?.txs.register ? disputeFromRecord(rt, rec) : null;
}

/**
 * The version of the ADA/USD question a new market commits to: open disputes
 * when the config's guardian is this network's dispute script, else the
 * guardian veto. The app's Create page words it the same way
 * (frontend/src/data/guardian.ts), so a market says how it can be challenged.
 */
export function challengeFor(rt: VerdictRuntime, guardian: Credential, dir = DEPLOYMENTS_DIR): Challenge {
  const d = disputeOrNull(rt, dir);
  return d && guardian.kind === "script" && guardian.hash === d.hash ? "dispute" : "veto";
}

/**
 * Register the dispute guardian (the arbiter is the deployment's guardian
 * G_ns), then have the committee make it the guardian of new markets, with
 * `changes` to the rest of the config in the same proposal. Each run takes
 * the next step: register, propose, then (after the apply delay) apply.
 * Live markets keep the guardian they were created with.
 */
export async function deployDispute(
  rt: VerdictRuntime,
  opts: { bond?: bigint; changes?: Partial<MarketConfig>; dir?: string; log?: (m: string) => void } = {},
): Promise<{ record: DisputeRecord; step: "registered" | "proposed" | "waiting" | "applied" | "done"; nextApply?: number }> {
  const dir = opts.dir ?? DEPLOYMENTS_DIR;
  const log = opts.log ?? (() => {});
  let rec = loadDisputeRecord(rt.network, dir);
  if (!rec) {
    const d = disputeScripts(rt.ctx, { arbiter: { kind: "script", hash: rt.scripts.gNs.hash }, bond: opts.bond ?? DEFAULT_BOND });
    rec = { network: rt.network, arbiter: d.params.arbiter, bond: d.params.bond.toString(), hash: d.hash, address: d.address, rewardAddress: d.rewardAddress, txs: {} };
    save(rec, dir);
  }
  const d = disputeFromRecord(rt, rec);
  if (!rec.txs.register) {
    const built = await rt.send("deployer", registerDisputeParts(d));
    rec.txs.register = built.txHash;
    save(rec, dir);
    log(`Registered the dispute guardian's credential: ${built.txHash}`);
    return { record: rec, step: "registered" };
  }
  const [settings, sc] = await Promise.all([readConfig(rt.provider, rt.scripts), readCommittee(rt.provider, rt.scripts)]);
  if (!settings || !sc) throw new Error("S_M or S_C is not on chain");
  const { current, next, nextApply } = settings.datum;
  const wanted: MarketConfig = { ...current, ...opts.changes, guardian: { kind: "script", hash: d.hash } };
  const isWanted = (c: MarketConfig) => c.guardian.kind === "script" && c.guardian.hash === d.hash;
  if (isWanted(current)) return { record: rec, step: "done" };
  const signers = [rt.wallets.c1.pkh, rt.wallets.c2.pkh];
  const now = await rt.now();
  if (next === null) {
    const a = proposeConfigParts(rt.ctx, { settings, next: wanted, scUtxo: sc.utxo, signers, now });
    const built = await rt.send("deployer", a, ["c1", "c2"]);
    rec.txs.propose = built.txHash;
    save(rec, dir);
    log(`The committee proposed the dispute guardian for new markets: ${built.txHash}`);
    return { record: rec, step: "proposed", nextApply: a.nextApply };
  }
  if (!isWanted(next)) throw new Error("S_M has another proposal pending; apply or replace it before proposing another");
  if (nextApply === null || now < nextApply) return { record: rec, step: "waiting", nextApply: nextApply ?? undefined };
  const built = await rt.send("deployer", applyConfigParts(rt.ctx, { settings, scUtxo: sc.utxo, signers, now }), ["c1", "c2"]);
  rec.txs.apply = built.txHash;
  save(rec, dir);
  log(`The committee applied it: new markets are open to disputes. ${built.txHash}`);
  return { record: rec, step: "applied" };
}

/** Dispute `marketId`'s proposed result as `who`, who gets the bond back if the result is overturned. */
export async function disputeMarket(rt: VerdictRuntime, d: DisputeScripts, marketId: string, who: Role, ttlMs?: number) {
  const m = await getMarket(rt.provider, rt.scripts, marketId);
  if (!m) throw new Error(`No market ${marketId}`);
  const a = challengeParts(rt.ctx, d, { market: m, challenger: rt.wallets[who].address, now: await rt.now(), ttlMs });
  const built = await rt.send(who, a);
  return { txHash: built.txHash, decideBy: a.decideBy, standFrom: a.decideBy - Math.floor(m.datum.challengeWindow / 3) };
}

export type DisputeEvent = { marketId: string; action: string; txHash?: string; note?: string };

/**
 * One round for disputes: let stand any dispute whose arbiter stayed silent
 * into the last third of its window, and settle every bond whose dispute is
 * over. Anyone may run it; `payer` pays the fees and keeps the settle tips.
 * Each market is handled on its own, so one failure does not stop the rest.
 * `steps` limits the round to letting stand or to settling (default both).
 */
export async function disputeRound(
  rt: VerdictRuntime,
  d: DisputeScripts,
  opts: { payer: Role; dryRun?: boolean; ttlMs?: number; steps?: readonly ("stand" | "settle")[] },
): Promise<DisputeEvent[]> {
  const stand = opts.steps === undefined || opts.steps.includes("stand");
  const settle = opts.steps === undefined || opts.steps.includes("settle");
  const now = await rt.now();
  const events: DisputeEvent[] = [];
  const bonds = await listBonds(rt.provider, d);
  const markets = new Map((await listMarkets(rt.provider, rt.scripts)).filter((m) => isDisputable(m.datum, d)).map((m) => [m.datum.marketId, m]));
  const byMarket = new Map<string, BondUtxo>(bonds.map((b) => [b.bond.marketId, b]));
  for (const [marketId, b] of byMarket) {
    const m = markets.get(marketId) ?? null;
    try {
      const st = m?.datum.status;
      const from = m ? standFrom(m.datum) : null;
      if (m && st?.kind === "Disputed" && from !== null && now >= from && now < st.decideBy - 30_000) {
        if (!stand) continue;
        if (opts.dryRun) {
          events.push({ marketId, action: "would let stand" });
          continue;
        }
        const built = await rt.send(opts.payer, standParts(rt.ctx, d, { market: m, bond: b, now, ttlMs: opts.ttlMs ?? 120_000 }));
        events.push({ marketId, action: "let stand", txHash: built.txHash, note: "the bond went back" });
        continue;
      }
      const fate = bondFate(b.bond, m?.datum ?? null, now);
      if (fate === "pending" || !settle) continue;
      if (opts.dryRun) {
        events.push({ marketId, action: `would settle (${fate})` });
        continue;
      }
      const a = settleBondParts(rt.ctx, d, { bond: b, market: now > b.bond.claimDeadline ? null : m, now, ttlMs: opts.ttlMs ?? 120_000 });
      const built = await rt.send(opts.payer, a);
      events.push({ marketId, action: `settled (${a.fate})`, txHash: built.txHash });
    } catch (e) {
      events.push({ marketId, action: "failed", note: safeErrorText(e).slice(0, 200) });
    }
  }
  return events;
}
