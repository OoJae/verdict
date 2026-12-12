// The hosted keeper's jobs (see keepers/hosted.ts for the contract a job
// keeps). Each entry is one step the keeper takes when it is due. Order
// matters: a pass runs them in this order and the caps can stop it early, so
// the steps with the nearest deadlines come earliest.
//
// What is here, and why the rest is not, is in docs/keeper.md ("What it does"). In
// short, every job is a step anyone may take (the validators check no key
// for it), except `propose`, which the keeper's own key authorizes and only
// on markets that name the hosted resolver. Steps that need a guardian,
// arbiter, committee, admin, attestor, creator, holder or the deployment's
// key are not hosted.
//
// Anyone may open a market that names the hosted resolver, so `propose` and
// `sweep` serve the markets the operator recorded for the keeper
// (ctx.recorded) ahead of others, and look at no more than ctx.caps.maxOthers other
// markets per pass. A recorded market that waits too long for its answer, or
// times out with no proposal, raises an alert; a stranger's does not.
//
// To add a job: write a KeeperJob and append it to KEEPER_JOBS.

import { existsSync, readFileSync } from "node:fs";

import { deserializeAddress, guard as required } from "@meshsdk/core";

import { DEPLOYMENTS_DIR, questionsPath } from "../deploy-node.js";
import { loadDaoRecord, requireDao, daoRound } from "../dao-node.js";
import { disputeOrNull, disputeRound } from "../dispute-node.js";
import {
  hostedResolverAuth,
  hostedResolverCredential,
  isCanonicalPool,
  listPools,
  type MarketUtxo,
  type PoolUtxo,
  type QuestionDoc,
  readConfig,
  registerNativeParts,
  registration,
  resolvedBy,
  retiredPoolGroups,
  sweepParts,
} from "../verdict/index.js";
import { adaUsdTerms } from "./ada-usd.js";
import { type KeeperContext, type KeeperJob, MARK, type PassEvent } from "./hosted.js";
import { beaconMintTx, txMessage, txPayers, withChainQuestions } from "./questions.js";
import { type KeeperEvent, questionsByHash, resolverRound } from "./watch.js";

const MIN = 60_000;

/** A recorded market whose answer has not come this long after its observation time raises an alert. */
export const LATE_MS = 30 * MIN;

/** A recorded market that timed out with no proposal raises an alert for this long after its timeout (six passes). */
export const TIMED_OUT_ALERT_MS = 60 * MIN;

/** Recorded markets, then the others, each in order of `key`, soonest at the head; the others cut to `max`. */
function share<T>(items: T[], recorded: (t: T) => boolean, key: (t: T) => number, max: number): { picked: T[]; waiting: number } {
  const by = (a: T, b: T) => key(a) - key(b);
  const ours = items.filter(recorded).sort(by);
  const others = items.filter((t) => !recorded(t)).sort(by);
  return { picked: [...ours, ...others.slice(0, Math.max(0, max))], waiting: Math.max(0, others.length - Math.max(0, max)) };
}

const waitingEvent = (n: number, max: number): PassEvent => ({
  action: "not looked at",
  note: `${n} more market(s) that the operator did not record wait for a later pass (at most ${max} per pass)`,
  level: "skip",
});

const UNKNOWN_REGISTRATION = "the provider did not say whether the hosted resolver's reward address is registered; asked again next pass";

const NO_IDENTITY =
  "no keeper identity: KEEPER_MNEMONIC is not set and the deployment record (deployments/<network>.keeper.json) holds the placeholder";

/** Open markets that name the hosted resolver and can still take a proposal. */
async function keeperMarkets(ctx: KeeperContext, now: number): Promise<MarketUtxo[]> {
  const h = ctx.keeper!.resolver;
  return (await ctx.markets()).filter((m) => resolvedBy(m.datum, h) && m.datum.status.kind === "Open" && now < m.datum.resolutionTimeout);
}

/** The question documents of `markets`: the published ones, else the ones their transactions' messages name. */
async function questionsOf(ctx: KeeperContext, markets: MarketUtxo[]): Promise<Map<string, QuestionDoc>> {
  const path = questionsPath(ctx.network, ctx.dir ?? DEPLOYMENTS_DIR);
  const known = existsSync(path) ? questionsByHash(JSON.parse(readFileSync(path, "utf-8")) as (string | QuestionDoc)[]) : new Map();
  const { provider, scripts } = ctx.rt;
  return withChainQuestions(markets, known, (h) => txMessage(provider, h), {
    mintTx: (m) => beaconMintTx(provider, scripts.outcome.hash + m.datum.marketId),
  });
}

/** Register the hosted resolver's reward address, once, before any proposal. */
const register: KeeperJob = {
  name: "register",
  may: "register the hosted resolver's reward address (a 2 tADA deposit, refunded to whoever deregisters it with the keeper's key), once, when a market names it",
  applies: (ctx) => (ctx.keeper ? null : NO_IDENTITY),
  async run(ctx) {
    const h = ctx.keeper!.resolver;
    const waiting = await keeperMarkets(ctx, await ctx.rt.now());
    if (waiting.length === 0) return [];
    const target = h.rewardAddress;
    const state = await registration(ctx.rt.provider, h.rewardAddress);
    if (state === "registered") return [];
    if (state === "unknown") return [{ target, action: "not checked", note: UNKNOWN_REGISTRATION, level: "skip" }];
    if (ctx.dryRun) return [{ target, action: "would register the hosted resolver", note: `${waiting.length} market(s) name it` }];
    const built = await ctx.rt.send(ctx.payer, {
      window: {},
      // The native script's certificate needs its one key's signature; naming it lets the fee count it.
      parts: [registerNativeParts(h.script, h.hash), required.pubKey({ keyHash: h.keyHash })],
    });
    return [{ target, action: "registered the hosted resolver", txHash: built.txHash }];
  },
};

/** Whether a recorded market's wait for its answer has gone on too long: an operator should look. */
function late(m: MarketUtxo, q: QuestionDoc | undefined, now: number): boolean {
  const md = m.datum;
  const terms = q ? adaUsdTerms(q) : null;
  const lastThird = md.resolveAfter + (2 * (md.resolutionTimeout - md.resolveAfter)) / 3;
  return now >= lastThird || (terms !== null && now > terms.observeAt + LATE_MS);
}

/** Propose on markets whose resolver is the hosted resolver (resolver-run's logic, keepers/watch.ts). */
const propose: KeeperJob = {
  name: "propose",
  may: "propose on markets whose resolver is the hosted resolver, the operator's recorded markets ahead of others: Yes or No from the Kraken and Coinbase closes the question names, Void where its void rule says (a close missing, or the two more than 0.5% apart), and nothing while a source does not answer or when the question is observed before trading closes",
  async applies(ctx) {
    if (!ctx.keeper) return NO_IDENTITY;
    if (ctx.dryRun) return null;
    // Its withdrawal needs the registration; the register job, earlier in the pass, does it.
    if ((await keeperMarkets(ctx, await ctx.rt.now())).length === 0) return null;
    const state = await registration(ctx.rt.provider, ctx.keeper.resolver.rewardAddress);
    if (state === "unknown") return UNKNOWN_REGISTRATION;
    return state === "unregistered" ? "the hosted resolver's reward address is not registered yet (the register job comes before this one)" : null;
  },
  async run(ctx) {
    const h = ctx.keeper!.resolver;
    const now = await ctx.rt.now();
    const mine = (m: MarketUtxo) => ctx.recorded.has(m.datum.marketId);
    const events: PassEvent[] = [];
    const named = (await ctx.markets()).filter((m) => resolvedBy(m.datum, h) && m.datum.status.kind === "Open");
    // What the chain's state says an operator should look at fails a live pass; a dry run (CI's) only warns.
    const loud = ctx.dryRun ? "warn" : "alert";
    // A recorded market that timed out with no proposal: holders now redeem at half a unit per token.
    for (const m of named.filter(mine)) {
      const md = m.datum;
      if (now >= md.resolutionTimeout - 30_000 && now < Math.min(md.resolutionTimeout + TIMED_OUT_ALERT_MS, md.claimDeadline)) {
        events.push({
          target: md.marketId,
          action: "timed out with no proposal",
          note: `a market the operator recorded reached its resolution timeout (${new Date(md.resolutionTimeout).toISOString()}) unproposed; it now resolves as TimedOut`,
          level: loud,
        });
      }
    }
    const due = named.filter((m) => now >= m.datum.resolveAfter && now < m.datum.resolutionTimeout - 30_000);
    const { picked, waiting } = share(due, mine, (m) => m.datum.resolutionTimeout, ctx.caps.maxOthers);
    if (waiting > 0) events.push(waitingEvent(waiting, ctx.caps.maxOthers));
    if (picked.length === 0) return events;
    const questions = await questionsOf(ctx, picked);
    const round = await resolverRound(ctx.rt, questions, {
      as: ctx.payer,
      serve: { credential: hostedResolverCredential(h), auth: hostedResolverAuth(h) },
      markets: picked,
      dryRun: ctx.dryRun,
      ttlMs: ctx.ttlMs,
      observe: ctx.observe,
    });
    const byId = new Map(picked.map((m) => [m.datum.marketId, m]));
    for (const e of round) events.push(proposeEvent(e, byId.get(e.marketId), questions, now, ctx.recorded, loud));
    return events;
  },
};

/** A resolver round's event as the pass reports it: a recorded market that waits too long, or that the cap leaves out, is an alert. */
function proposeEvent(
  e: KeeperEvent,
  m: MarketUtxo | undefined,
  questions: Map<string, QuestionDoc>,
  now: number,
  recorded: ReadonlySet<string>,
  loud: "alert" | "warn",
): PassEvent {
  const base: PassEvent = { target: e.marketId, action: e.outcome ? `${e.action} ${e.outcome}` : e.action, txHash: e.txHash, note: e.note };
  const ours = recorded.has(e.marketId);
  if (e.action === "skip") return { ...base, level: "skip" };
  if (e.action === "wait") {
    if (ours && m && late(m, questions.get(m.datum.questionHash), now)) {
      const by = new Date(m.datum.resolutionTimeout).toISOString();
      return { ...base, note: `${e.note ?? "no answer yet"}; a market the operator recorded, which times out at ${by} unless a proposal lands`, level: loud };
    }
    return { ...base, level: "skip" };
  }
  if (ours && e.note?.includes(MARK.cap)) {
    return { ...base, action: "not submitted (cap reached)", note: "the pass reached its cap before this market, which the operator recorded", level: "alert" };
  }
  return { ...base, level: e.level };
}

const noDispute = (ctx: KeeperContext) => (disputeOrNull(ctx.rt, ctx.dir) ? null : `no open-dispute guardian on ${ctx.network}`);

const disputeEvents = (events: { marketId: string; action: string; txHash?: string; note?: string }[]): PassEvent[] =>
  events.map((e) => ({ target: e.marketId, action: e.action, txHash: e.txHash, note: e.note }));

/** Let a disputed proposal stand once its arbiter has stayed silent into the last third of the window (DG3). */
const standDisputes: KeeperJob = {
  name: "dispute-stand",
  may: "let a disputed proposal stand when its arbiter has not decided by the last third of the decision window, returning the bond to its challenger (DG3: anyone may)",
  applies: noDispute,
  async run(ctx) {
    const d = disputeOrNull(ctx.rt, ctx.dir)!;
    return disputeEvents(await disputeRound(ctx.rt, d, { payer: ctx.payer, dryRun: ctx.dryRun, ttlMs: ctx.ttlMs, steps: ["stand"] }));
  },
};

/** Settle every bond whose dispute is over (DB3-DB5). */
const settleBonds: KeeperJob = {
  name: "bond-settle",
  may: "settle each dispute bond whose dispute is over, as its rule says: back to the challenger, or donated to the Cardano treasury less the 2 tADA settler's tip (DB3-DB5: anyone may)",
  applies: noDispute,
  async run(ctx) {
    const d = disputeOrNull(ctx.rt, ctx.dir)!;
    return disputeEvents(await disputeRound(ctx.rt, d, { payer: ctx.payer, dryRun: ctx.dryRun, ttlMs: ctx.ttlMs, steps: ["settle"] }));
  },
};

/** The address a vote's staker paid from, when it pays from the staker's key: its ada goes back there. */
async function stakerAddress(ctx: KeeperContext, owner: { kind: string; hash: string }, voteTx: string): Promise<string | undefined> {
  if (owner.kind !== "key") return undefined;
  return (await txPayers(ctx.rt.provider, voteTx))?.find((a) => {
    try {
      return deserializeAddress(a).pubKeyHash === owner.hash;
    } catch {
      return false;
    }
  });
}

/** Move DAO polls along (dao-advance's logic, dao-node.ts). */
const advancePolls: KeeperJob = {
  name: "dao-advance",
  may: "move each DAO poll on its market along: accept a draft with enough cosigning stake, end voting, tally, then end it and propose its winner or close it (anyone may; a poll's effect is the market's resolver)",
  applies: (ctx) => (loadDaoRecord(ctx.network, ctx.dir) ? null : `no DAO on ${ctx.network}`),
  async run(ctx) {
    const dao = requireDao(ctx.network, ctx.dir);
    const events = await daoRound(ctx.rt, dao, ctx.payer, {
      dryRun: ctx.dryRun,
      refundTo: (owner, vote) => stakerAddress(ctx, owner, vote.utxo.input.txHash),
    });
    return events.map((e) => ({
      target: e.marketId ?? e.pollId,
      action: e.outcome ? `${e.action} ${e.outcome}` : e.action,
      txHash: e.txHash,
      note: e.note ?? `poll ${e.pollId.slice(0, 16)}…`,
      level: e.level,
    }));
  },
};

/** Sweep each market's pools once its claim deadline has passed (K13). */
const sweep: KeeperJob = {
  name: "sweep",
  may: "after a market's claim deadline, sweep its pools, the operator's recorded markets ahead of others: the residual goes to the protocol's fee address and the creator by the pools' snapshot (K13: anyone may); for a retired market, only clean pools that pay this deployment's fee address",
  applies: () => null,
  async run(ctx) {
    const { rt } = ctx;
    const now = await rt.now();
    const [markets, pools, settings] = await Promise.all([ctx.markets(), listPools(rt.provider, rt.scripts), readConfig(rt.provider, rt.scripts)]);
    const byMarket = new Map<string, PoolUtxo[]>();
    for (const p of pools) byMarket.set(p.datum.marketId, [...(byMarket.get(p.datum.marketId) ?? []), p]);
    const due: { marketId: string; pools: PoolUtxo[]; retired: boolean; deadline: number }[] = [];
    for (const [marketId, ps] of byMarket) {
      const m = markets.find((x) => x.datum.marketId === marketId);
      if (m) {
        if (now <= m.datum.claimDeadline) continue;
        const canonical = ps.filter((p) => isCanonicalPool(p, m.datum, rt.scripts));
        if (canonical.length > 0) due.push({ marketId, pools: canonical, retired: false, deadline: m.datum.claimDeadline });
      } else if (settings) {
        // No market datum to check the pools against: only a clean group that pays our fee address.
        const group = retiredPoolGroups(ps, settings.datum.current.feeAddress)[0];
        if (group && now > group[0]!.datum.claimDeadline) due.push({ marketId, pools: group, retired: true, deadline: group[0]!.datum.claimDeadline });
      }
    }
    const events: PassEvent[] = [];
    // Each sweep costs the keeper about 1 tADA, so strangers' markets get a share of each pass, not all of it.
    const { picked, waiting } = share(due, (x) => ctx.recorded.has(x.marketId), (x) => x.deadline, ctx.caps.maxOthers);
    if (waiting > 0) events.push(waitingEvent(waiting, ctx.caps.maxOthers));
    for (const x of picked) {
      const note = `${x.pools.length} pool(s)${x.retired ? ", market retired" : ""}`;
      try {
        const a = sweepParts(rt.ctx, { pools: x.pools, now });
        if (ctx.dryRun) {
          events.push({ target: x.marketId, action: "would sweep", note });
          continue;
        }
        const built = await rt.send(ctx.payer, a);
        events.push({ target: x.marketId, action: "swept", txHash: built.txHash, note: `${note}; ${a.protocol} to the protocol, ${a.creator} to the creator (base units)` });
      } catch (e) {
        events.push({ target: x.marketId, action: "failed", note: `sweep: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200)}` });
      }
    }
    return events;
  },
};

/** Every hosted job, in the order a pass runs them. */
export const KEEPER_JOBS: readonly KeeperJob[] = [standDisputes, register, propose, advancePolls, settleBonds, sweep];

/** The jobs `--jobs a,b` names, in registry order; every name must be one. */
export function selectJobs(names: string | undefined, jobs: readonly KeeperJob[] = KEEPER_JOBS): readonly KeeperJob[] {
  if (names === undefined) return jobs;
  const wanted = names.split(",").map((n) => n.trim()).filter(Boolean);
  const unknown = wanted.filter((n) => !jobs.some((j) => j.name === n));
  if (unknown.length > 0 || wanted.length === 0) {
    throw new Error(`Unknown job${unknown.length === 1 ? "" : "s"} ${unknown.join(", ") || "(none named)"}; the jobs are ${jobs.map((j) => j.name).join(", ")}`);
  }
  return jobs.filter((j) => wanted.includes(j.name));
}
