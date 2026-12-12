// Stage the demo markets: one market in each lifecycle phase, with
// every transaction recorded in deployments/<network>.stage.json.
//
// It runs as a keeper. Each round reads the chain, performs the one step that
// is due (time-critical resolution steps before the rest), records it, and otherwise
// waits. It can be stopped and rerun at any point: recorded steps are not
// repeated, and a step that fails 4 times is recorded as failed and skipped.
//
// Every market asks an ADA/USD threshold question, answered from two public
// sources by the rules in its question document (keepers/ada-usd.ts):
//   M-FINAL    the resolver proposes the observed outcome; final after the challenge window
//   M-VOID     the resolver proposes the wrong outcome; the guardian vetoes and never decides: Void
//   M-ARB      the resolver proposes the wrong outcome; the guardian vetoes, then decides the observed one
//   M-TIMEOUT  nobody proposes: TimedOut, every position pays half
//   M-SWEPT    resolved; after the claim deadline one pool is swept, the market retired, the last pool swept
//   M-OPEN     trades until Dec 30 under a 24 h challenge window (committee Propose, then Apply)
//   M-CLOSED   trading closes Dec 13 12:00 UTC; resolves after Dec 16 00:05 UTC
// plus one governance episode: the committee pauses S_M, a burn and a redeem
// still go through while it is paused (exits never read Settings), and the
// committee unpauses it.

import { challengeFor, disputeOrNull } from "./dispute-node.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { DEPLOYMENTS_DIR, recordQuestion, type Role, type VerdictRuntime } from "./deploy-node.js";
import { adaUsdQuestion, answer, type Observation, observe, spot } from "./keepers/ada-usd.js";
import { safeErrorText } from "./node.js";
import {
  applyConfigParts,
  arbitrateParts,
  burnSetParts,
  createMarketParts,
  creatorAuth,
  faucetParts,
  getMarket,
  guardianOf,
  isCanonicalPool,
  listPools,
  type MarketConfig,
  type MarketUtxo,
  mintSetParts,
  type Outcome,
  type PlutusAddress,
  type PoolUtxo,
  positionsOf,
  proposeConfigParts,
  proposeResolutionParts,
  type QuestionDoc,
  questionText,
  readCommittee,
  readConfig,
  redeemLowerBound,
  redeemParts,
  retiredPoolGroups,
  retireParts,
  sweepParts,
  TUSD_NAME,
  vetoParts,
} from "./verdict/index.js";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

/** One complete set per tUSD (6 decimals). */
const UNIT = 1_000_000n;

export type Target = "final" | "void" | "arbitrated" | "timeout" | "swept" | "open" | "closed";

type Mint = { role: Role; k: bigint; freshPool?: boolean };

type Plan = {
  label: string;
  target: Target;
  /** Created under the long challenge window, after governance round 1. */
  long: boolean;
  /** Threshold: offset from the spot price (short markets) or rounding (long ones). */
  threshold: (spot: number) => number;
  mints: Mint[];
  /** Roles that redeem during staging; the others keep their positions for the live demo. */
  redeem: Role[];
};

export const PLANS: Plan[] = [
  {
    label: "M-FINAL",
    target: "final",
    long: false,
    threshold: (p) => p - 0.001,
    mints: [{ role: "alice", k: 10n }, { role: "bob", k: 4n }],
    redeem: ["bob"],
  },
  {
    label: "M-VOID",
    target: "void",
    long: false,
    threshold: (p) => p,
    mints: [{ role: "alice", k: 6n }, { role: "bob", k: 4n }],
    redeem: ["bob"],
  },
  {
    label: "M-ARB",
    target: "arbitrated",
    long: false,
    threshold: (p) => p + 0.0005,
    mints: [{ role: "alice", k: 6n }, { role: "bob", k: 4n }],
    redeem: ["bob"],
  },
  {
    label: "M-TIMEOUT",
    target: "timeout",
    long: false,
    threshold: (p) => p,
    mints: [{ role: "alice", k: 6n }, { role: "bob", k: 4n }],
    // bob redeems while S_M is paused (the governance episode)
    redeem: [],
  },
  {
    label: "M-SWEPT",
    target: "swept",
    long: false,
    threshold: (p) => p - 0.0005,
    mints: [{ role: "alice", k: 4n }, { role: "bob", k: 4n, freshPool: true }],
    redeem: ["bob"],
  },
  {
    label: "M-OPEN",
    target: "open",
    long: true,
    threshold: (p) => Math.ceil(p * 100) / 100,
    mints: [{ role: "mm", k: 50n }, { role: "alice", k: 5n }],
    redeem: [],
  },
  {
    label: "M-CLOSED",
    target: "closed",
    long: true,
    threshold: (p) => Math.floor(p * 100) / 100,
    mints: [{ role: "alice", k: 10n }, { role: "bob", k: 5n }],
    redeem: [],
  },
];

export type Timeline = {
  cutoff: number;
  observeAt: number;
  resolveAfter: number;
  resolutionTimeout: number;
  claimDeadline: number;
};

export type StageProfile = {
  ttlMs: number;
  /** The deployed challenge window, restored after the long markets are created. */
  shortCw: number;
  longCw: number;
  short(start: number, target: Target, cfg: MarketConfig): Timeline;
  long(start: number, target: Target): Timeline;
  idleMs: number;
  /** How long after the observation time to wait for both sources before applying the void rule. */
  observeGraceMs: number;
  faucet: bigint;
};

const at = (iso: string) => Date.parse(iso);
const ceilMinute = (ms: number) => Math.ceil(ms / MIN) * MIN;

/** Preprod: short markets close 45 minutes after the start and settle within about two hours. */
export const PREPROD_STAGE: StageProfile = {
  ttlMs: 120_000,
  shortCw: 15 * MIN,
  longCw: DAY,
  short(start, target, cfg) {
    const cutoff = ceilMinute(start + 45 * MIN);
    const resolution = target === "timeout" ? 5 * MIN : target === "swept" ? 10 * MIN : 30 * MIN;
    const resolutionTimeout = cutoff + resolution;
    const claimDeadline =
      target === "swept"
        ? resolutionTimeout + 2 * cfg.challengeWindow + cfg.minClaimWindow + MIN
        : at("2027-03-31T00:00:00Z");
    return { cutoff, observeAt: cutoff, resolveAfter: cutoff, resolutionTimeout, claimDeadline };
  },
  long(_start, target) {
    return target === "open"
      ? {
          cutoff: at("2026-12-30T00:00:00Z"),
          observeAt: at("2026-12-31T00:00:00Z"),
          resolveAfter: at("2026-12-31T00:05:00Z"),
          resolutionTimeout: at("2027-01-07T00:00:00Z"),
          claimDeadline: at("2027-03-31T00:00:00Z"),
        }
      : {
          cutoff: at("2026-12-13T12:00:00Z"),
          observeAt: at("2026-12-16T00:00:00Z"),
          resolveAfter: at("2026-12-16T00:05:00Z"),
          resolutionTimeout: at("2026-12-20T00:00:00Z"),
          claimDeadline: at("2027-03-31T00:00:00Z"),
        };
  },
  idleMs: 30_000,
  observeGraceMs: 10 * MIN,
  faucet: 2_000_000_000n,
};

/** Devnet (and the emulator test): the devnet profile's 60 s challenge window, minutes instead of hours. */
export const DEVNET_STAGE: StageProfile = {
  ttlMs: 20_000,
  shortCw: MIN,
  longCw: 10 * MIN,
  short(start, target, cfg) {
    const cutoff = ceilMinute(start + 6 * MIN);
    const resolution = target === "timeout" ? MIN : target === "swept" ? 2 * MIN : 5 * MIN;
    const resolutionTimeout = cutoff + resolution;
    const claimDeadline =
      target === "swept" ? resolutionTimeout + 2 * cfg.challengeWindow + cfg.minClaimWindow + MIN : start + 30 * DAY;
    return { cutoff, observeAt: cutoff, resolveAfter: cutoff, resolutionTimeout, claimDeadline };
  },
  long(start, target) {
    const base = ceilMinute(start);
    return target === "open"
      ? {
          cutoff: base + 10 * DAY,
          observeAt: base + 11 * DAY,
          resolveAfter: base + 11 * DAY + 5 * MIN,
          resolutionTimeout: base + 18 * DAY,
          claimDeadline: base + 100 * DAY,
        }
      : {
          cutoff: base + 2 * 60 * MIN,
          observeAt: base + DAY,
          resolveAfter: base + DAY + 5 * MIN,
          resolutionTimeout: base + 3 * DAY,
          claimDeadline: base + 100 * DAY,
        };
  },
  idleMs: 10_000,
  observeGraceMs: 2 * MIN,
  faucet: 2_000_000_000n,
};

export const stageProfileFor = (network: string): StageProfile => (network === "devnet" ? DEVNET_STAGE : PREPROD_STAGE);

// ------------------------------------------------------------------ record

export type StagedMarket = {
  label: string;
  target: Target;
  marketId?: string;
  threshold?: string;
  question?: QuestionDoc;
  questionHash?: string;
  timeline?: Record<keyof Timeline, string>;
  observation?: Observation & { outcome: Outcome };
  proposed?: Outcome;
  decided?: Outcome;
  txs: Record<string, string>;
};

export type StageRecord = {
  network: string;
  start: string;
  /** Faucet top-ups and the transactions made while S_M was paused. */
  txs: Record<string, string>;
  governance: Record<string, string>;
  /** Steps given up on, with the last error. */
  failed: Record<string, string>;
  markets: StagedMarket[];
};

export function stagePath(network: string, dir = DEPLOYMENTS_DIR): string {
  return join(dir, `${network}.stage.json`);
}

export function loadStage(network: string, dir = DEPLOYMENTS_DIR): StageRecord | null {
  const path = stagePath(network, dir);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as StageRecord) : null;
}

export function saveStage(rec: StageRecord, dir = DEPLOYMENTS_DIR): void {
  const path = stagePath(rec.network, dir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(rec, null, 2)}\n`);
}

// ------------------------------------------------------------------ keeper

export type StageDeps = {
  sleep: (ms: number) => Promise<void>;
  observe: (observeAt: number) => Promise<Observation>;
  spot: (now: number) => Promise<number | null>;
  load: () => StageRecord | null;
  save: (rec: StageRecord) => void;
  recordQuestion: (q: QuestionDoc) => void;
  log: (msg: string) => void;
  /** Transaction link for the log. */
  link?: (txHash: string) => string;
  maxRounds?: number;
};

type Step = { name: string; run: () => Promise<string> };

type View = {
  settings: NonNullable<Awaited<ReturnType<typeof readConfig>>>;
  markets: Map<string, MarketUtxo | null>;
};

const planOf = (label: string): Plan => {
  const p = PLANS.find((x) => x.label === label);
  if (!p) throw new Error(`Unknown staged market ${label}`);
  return p;
};

const wrong = (o: Outcome): Outcome => (o === "Yes" ? "No" : "Yes");
const isoTimeline = (t: Timeline) =>
  Object.fromEntries(Object.entries(t).map(([k, v]) => [k, new Date(v).toISOString()])) as Record<keyof Timeline, string>;
const ms = (iso: string | undefined) => (iso === undefined ? Number.NaN : Date.parse(iso));
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
// Logged, and saved to deployments/<network>.stage.json, a tracked file: never
// the raw error, which can carry a provider's URL (and a Demeter key with it).
const errText = (e: unknown) => safeErrorText(e).split("\n").slice(0, 3).join(" | ");

/** Bob's redeem on M-TIMEOUT happens while S_M is paused. */
const PAUSED_BURN = "paused:burn";
const PAUSED_REDEEM = "paused:redeem";

async function canonicalPools(rt: VerdictRuntime, m: MarketUtxo): Promise<PoolUtxo[]> {
  const pools = await listPools(rt.provider, rt.scripts, m.datum.marketId);
  return pools
    .filter((p) => isCanonicalPool(p, m.datum, rt.scripts))
    .sort((a, b) => (b.collateral > a.collateral ? 1 : b.collateral < a.collateral ? -1 : 0));
}

/**
 * The pools of a retired market: the largest group sharing one sane snapshot
 * that pays the protocol share to the deployment's fee address. A planted
 * look-alike pool cannot steer the sweep (review R-2).
 */
async function snapshotPools(rt: VerdictRuntime, marketId: string, feeAddress: PlutusAddress): Promise<PoolUtxo[]> {
  return retiredPoolGroups(await listPools(rt.provider, rt.scripts, marketId), feeAddress)[0] ?? [];
}

export async function stageDemo(rt: VerdictRuntime, profile: StageProfile, deps: StageDeps): Promise<StageRecord> {
  const rec: StageRecord = deps.load() ?? {
    network: rt.network,
    start: new Date(await rt.now()).toISOString(),
    txs: {},
    governance: {},
    failed: {},
    markets: [],
  };
  for (const p of PLANS) {
    if (!rec.markets.some((m) => m.label === p.label)) rec.markets.push({ label: p.label, target: p.target, txs: {} });
  }
  deps.save(rec);

  const fails = new Map<string, number>();
  const maxRounds = deps.maxRounds ?? Number.POSITIVE_INFINITY;
  for (let round = 0; round < maxRounds; round++) {
    let now = 0;
    let step: Step | "done" | null;
    try {
      now = await rt.now();
      step = await nextStep(rt, profile, deps, rec, await readView(rt, rec), now);
    } catch (err) {
      deps.log(`  could not read the chain: ${errText(err)}`);
      await deps.sleep(profile.idleMs);
      continue;
    }
    if (step === "done") {
      // The last round can give up on a step without running one (a redeem past its claim deadline): save it too.
      deps.save(rec);
      deps.log("All demo markets are staged.");
      return rec;
    }
    if (step === null) {
      await deps.sleep(profile.idleMs);
      continue;
    }
    deps.log(`${new Date(now).toISOString()}  ${step.name}`);
    try {
      const tx = await step.run();
      deps.save(rec);
      deps.log(`  tx ${deps.link ? deps.link(tx) : tx}`);
      fails.delete(step.name);
    } catch (err) {
      const n = (fails.get(step.name) ?? 0) + 1;
      fails.set(step.name, n);
      deps.log(`  failed (${n}/4): ${errText(err)}`);
      if (n >= 4) {
        rec.failed[step.name] = errText(err);
        deps.save(rec);
      }
      await deps.sleep(profile.idleMs);
    }
  }
  throw new Error(`stage-demo stopped after ${maxRounds} rounds`);
}

async function readView(rt: VerdictRuntime, rec: StageRecord): Promise<View> {
  const settings = await readConfig(rt.provider, rt.scripts);
  if (!settings) throw new Error("S_M is not on chain");
  const markets = new Map<string, MarketUtxo | null>();
  for (const sm of rec.markets) {
    markets.set(sm.label, sm.marketId ? await getMarket(rt.provider, rt.scripts, sm.marketId) : null);
  }
  return { settings, markets };
}

async function nextStep(
  rt: VerdictRuntime,
  profile: StageProfile,
  deps: StageDeps,
  rec: StageRecord,
  view: View,
  now: number,
): Promise<Step | "done" | null> {
  const settled = (txs: Record<string, string>, key: string, failKey = key) => key in txs || failKey in rec.failed;
  const cfg = view.settings.datum.current;
  const ttlMs = profile.ttlMs;
  const step = (name: string, run: () => Promise<string>): Step | null => (name in rec.failed ? null : { name, run });

  // 1. Test collateral for the position holders.
  for (const role of ["alice", "bob", "mm"] as Role[]) {
    const key = `faucet:${role}`;
    if (settled(rec.txs, key)) continue;
    return step(key, async () => {
      const b = await rt.send("deployer", faucetParts(rt.ctx, { amount: profile.faucet, to: rt.wallets[role].address }));
      return (rec.txs[key] = b.txHash);
    });
  }

  // 2. Resolution: propose, veto, arbitrate (each has a deadline).
  for (const sm of rec.markets) {
    const m = view.markets.get(sm.label);
    if (!m) continue;
    const plan = planOf(sm.label);
    const md = m.datum;
    const proposes = plan.target === "final" || plan.target === "void" || plan.target === "arbitrated" || plan.target === "swept";
    const disputes = plan.target === "void" || plan.target === "arbitrated";
    const proposeKey = `${sm.label}:propose`;
    // Steps that landed but were not recorded (a run stopped mid-step).
    const outside = "(not recorded by this run)";
    if (proposes && md.status.kind !== "Open" && !("propose" in sm.txs)) sm.txs.propose = outside;
    if (disputes && (md.status.kind === "Disputed" || md.status.kind === "Decided") && !("veto" in sm.txs)) sm.txs.veto = outside;
    if (plan.target === "arbitrated" && md.status.kind === "Decided" && !("arbitrate" in sm.txs)) sm.txs.arbitrate = outside;
    if (
      proposes &&
      md.status.kind === "Open" &&
      !settled(sm.txs, "propose", proposeKey) &&
      now >= md.resolveAfter &&
      now < md.resolutionTimeout - 30_000
    ) {
      const observeAt = ms(sm.timeline?.observeAt);
      if (!sm.observation) {
        if (now < observeAt + MIN) continue;
        const obs = await deps.observe(observeAt);
        // A source that did not answer is not "no candle": try again next round.
        if (obs.errors) continue;
        const complete = obs.kraken !== null && obs.coinbase !== null;
        if (!complete && now < observeAt + profile.observeGraceMs) continue;
        sm.observation = { ...obs, outcome: answer(obs, sm.threshold ?? "0") };
        deps.save(rec);
      }
      const truth = sm.observation.outcome;
      const outcome = disputes ? wrong(truth) : truth;
      const s = step(proposeKey, async () => {
        const a = proposeResolutionParts(rt.ctx, {
          market: m,
          outcome,
          auth: { kind: "key", keyHash: rt.wallets.resolver.pkh },
          now,
          ttlMs,
        });
        const b = await rt.send("resolver", a);
        sm.proposed = outcome;
        return (sm.txs.propose = b.txHash);
      });
      if (s) return s;
    }
    // The market's own guardian: G_ns, or the dispute script acting for its arbiter (G_ns).
    const auth = () => guardianOf(rt.ctx, disputeOrNull(rt), md, [rt.wallets.g1.pkh, rt.wallets.g2.pkh]);
    if (disputes && md.status.kind === "Proposed" && now < md.status.finalizeAfter - 30_000 && !("veto" in sm.txs)) {
      const s = step(`${sm.label}:veto`, async () => {
        const b = await rt.send("g1", vetoParts(rt.ctx, { market: m, auth: auth(), now, ttlMs }), ["g1", "g2"]);
        return (sm.txs.veto = b.txHash);
      });
      if (s) return s;
    }
    if (
      plan.target === "arbitrated" &&
      md.status.kind === "Disputed" &&
      now < md.status.decideBy - 30_000 &&
      !("arbitrate" in sm.txs) &&
      sm.observation
    ) {
      const truth = sm.observation.outcome;
      const s = step(`${sm.label}:arbitrate`, async () => {
        const b = await rt.send("g1", arbitrateParts(rt.ctx, { market: m, outcome: truth, auth: auth(), now, ttlMs }), [
          "g1",
          "g2",
        ]);
        sm.decided = truth;
        return (sm.txs.arbitrate = b.txHash);
      });
      if (s) return s;
    }
  }

  // 3. Create the short markets (under the deployed challenge window).
  const start = ms(rec.start);
  const create = (sm: StagedMarket, plan: Plan, tl: Timeline) =>
    step(`${sm.label}:create`, async () => {
      if (sm.threshold === undefined) {
        const p = await deps.spot(now);
        if (p === null) throw new Error("Neither price source answered");
        sm.threshold = plan.threshold(p).toFixed(4);
      }
      // The challenge sentence names the guardian the market takes: the dispute script once it is the config's.
      const question = adaUsdQuestion(sm.threshold, tl.observeAt, challengeFor(rt, view.settings.datum.current.guardian));
      const questionHash = sha256(questionText(question));
      const seed = (await rt.wallets.creator.wallet.getUtxos()).find(
        (u) => u.output.amount.length === 1 && !u.output.scriptRef,
      );
      if (!seed) throw new Error("The creator has no ADA-only UTxO to use as the market seed");
      const a = createMarketParts(rt.ctx, {
        seed,
        settings: view.settings,
        terms: {
          questionHash,
          collateral: { policy: rt.scripts.testUsd.hash, name: TUSD_NAME },
          unit: UNIT,
          cutoff: tl.cutoff,
          resolveAfter: tl.resolveAfter,
          resolutionTimeout: tl.resolutionTimeout,
          claimDeadline: tl.claimDeadline,
          resolver: { kind: "single", credential: { kind: "key", hash: rt.wallets.resolver.pkh } },
          creator: rt.wallets.creator.address,
        },
        now,
        ttlMs,
      });
      const b = await rt.send("creator", a, ["resolver"]);
      deps.recordQuestion(question);
      Object.assign(sm, { marketId: a.marketId, question, questionHash, timeline: isoTimeline(tl) });
      return (sm.txs.create = b.txHash);
    });
  const created = (sm: StagedMarket) => sm.marketId !== undefined || `${sm.label}:create` in rec.failed;
  for (const sm of rec.markets) {
    const plan = planOf(sm.label);
    if (plan.long || created(sm) || cfg.paused || cfg.challengeWindow !== profile.shortCw) continue;
    const s = create(sm, plan, profile.short(start, plan.target, cfg));
    if (s) return s;
  }

  // 4. Positions: every holder mints before the cutoff.
  const mintKey = (sm: StagedMarket, r: Role) => `${sm.label}:mint:${r}`;
  const minted = (sm: StagedMarket) => planOf(sm.label).mints.every((x) => settled(sm.txs, `mint:${x.role}`, mintKey(sm, x.role)));
  for (const sm of rec.markets) {
    const m = view.markets.get(sm.label);
    if (!m || cfg.paused) continue;
    for (const x of planOf(sm.label).mints) {
      if (settled(sm.txs, `mint:${x.role}`, mintKey(sm, x.role))) continue;
      if (now > m.datum.cutoff - 2 * MIN) {
        rec.failed[mintKey(sm, x.role)] = "trading closed before this mint";
        continue;
      }
      const s = step(mintKey(sm, x.role), async () => {
        const pools = x.freshPool ? [] : await canonicalPools(rt, m);
        const a = mintSetParts(rt.ctx, { market: m, settings: view.settings.utxo, pools, k: x.k, now, ttlMs });
        const b = await rt.send(x.role, a);
        return (sm.txs[`mint:${x.role}`] = b.txHash);
      });
      if (s) return s;
    }
  }

  // 5. Governance: committee Propose, then Apply after the delay.
  const govern = async (name: string, wanted: (c: MarketConfig) => boolean, next: MarketConfig): Promise<Step | null | "ok"> => {
    if (wanted(cfg)) return "ok";
    const pending = view.settings.datum.next;
    const signers = [rt.wallets.c1.pkh, rt.wallets.c2.pkh];
    if (pending !== null && !wanted(pending)) throw new Error(`S_M has a pending proposal stage-demo did not make`);
    const sc = await readCommittee(rt.provider, rt.scripts);
    if (!sc) throw new Error("S_C is not on chain");
    if (pending === null) {
      return step(`gov:${name}:propose`, async () => {
        const a = proposeConfigParts(rt.ctx, { settings: view.settings, next, scUtxo: sc.utxo, signers, now });
        const b = await rt.send("deployer", a, ["c1", "c2"]);
        return (rec.governance[`${name}:propose`] = b.txHash);
      });
    }
    const due = view.settings.datum.nextApply;
    if (due === null || now < due) return null;
    return step(`gov:${name}:apply`, async () => {
      const a = applyConfigParts(rt.ctx, { settings: view.settings, scUtxo: sc.utxo, signers, now });
      const b = await rt.send("deployer", a, ["c1", "c2"]);
      return (rec.governance[`${name}:apply`] = b.txHash);
    });
  };
  const shortAll = rec.markets.filter((sm) => !planOf(sm.label).long);
  const longAll = rec.markets.filter((sm) => planOf(sm.label).long);
  const pausedDone = settled(rec.txs, PAUSED_BURN) && settled(rec.txs, PAUSED_REDEEM);
  let waiting = false;

  // Round 1: a 24 h challenge window for the long markets.
  if (shortAll.every(created) && !longAll.every(created) && !("gov:long-cw:propose" in rec.failed)) {
    const g = await govern("long-cw", (c) => c.challengeWindow === profile.longCw && !c.paused, {
      ...cfg,
      challengeWindow: profile.longCw,
    });
    if (g === "ok") {
      for (const sm of longAll) {
        if (created(sm)) continue;
        const s = create(sm, planOf(sm.label), profile.long(start, sm.target));
        if (s) return s;
      }
    } else if (g !== null) return g;
    else waiting = true;
  }

  // Round 2: restore the short window and pause S_M; then exits while paused; round 3 unpauses.
  const allCreated = rec.markets.every(created);
  const allMinted = rec.markets.every((sm) => !sm.marketId || minted(sm));
  if (allCreated && allMinted && !pausedDone) {
    const g = await govern("pause", (c) => c.paused && c.challengeWindow === profile.shortCw, {
      ...cfg,
      challengeWindow: profile.shortCw,
      paused: true,
    });
    if (g === "ok") {
      const closed = rec.markets.find((x) => x.target === "closed");
      const cm = closed ? view.markets.get(closed.label) : null;
      if (!settled(rec.txs, PAUSED_BURN) && cm) {
        const s = step(PAUSED_BURN, async () => {
          const a = burnSetParts(rt.ctx, { market: cm, pools: await canonicalPools(rt, cm), k: 1n, now, ttlMs });
          const b = await rt.send("bob", a);
          return (rec.txs[PAUSED_BURN] = b.txHash);
        });
        if (s) return s;
      }
      const timeout = rec.markets.find((x) => x.target === "timeout");
      const tm = timeout ? view.markets.get(timeout.label) : null;
      if (!settled(rec.txs, PAUSED_REDEEM) && tm && timeout) {
        const lb = redeemLowerBound(tm.datum);
        if (lb === null || now >= lb) {
          const s = step(PAUSED_REDEEM, async () => {
            const tx = await redeem(rt, tm, "bob", now, ttlMs);
            timeout.txs["redeem:bob"] = tx;
            return (rec.txs[PAUSED_REDEEM] = tx);
          });
          if (s) return s;
        } else waiting = true;
      }
    } else if (g !== null) return g;
    else waiting = true;
  }
  if (pausedDone) {
    const g = await govern("unpause", (c) => !c.paused && c.challengeWindow === profile.shortCw, {
      ...cfg,
      challengeWindow: profile.shortCw,
      paused: false,
    });
    if (g !== "ok" && g !== null) return g;
    if (g === null && !(`gov:unpause:propose` in rec.failed) && !(`gov:unpause:apply` in rec.failed)) waiting = true;
  }

  // 6. Redeems by the staging holders once a market is final.
  for (const sm of rec.markets) {
    const m = view.markets.get(sm.label);
    if (!m) continue;
    const lb = redeemLowerBound(m.datum);
    const final = lb === null || now >= lb;
    for (const role of planOf(sm.label).redeem) {
      const key = `${sm.label}:redeem:${role}`;
      if (settled(sm.txs, `redeem:${role}`, key)) continue;
      if (!final) {
        waiting = true;
        continue;
      }
      if (now > m.datum.claimDeadline - MIN) {
        rec.failed[key] = "the claim deadline passed before the redeem ran";
        continue;
      }
      const s = step(key, async () => {
        const tx = await redeem(rt, m, role, now, ttlMs);
        return (sm.txs[`redeem:${role}`] = tx);
      });
      if (s) return s;
    }
  }

  // 7. M-SWEPT after its claim deadline: sweep one pool, retire, sweep the rest.
  for (const sm of rec.markets) {
    if (sm.target !== "swept" || !sm.marketId) continue;
    const deadline = ms(sm.timeline?.claimDeadline);
    const done = ["sweep:1", "retire", "sweep:2"].every((k) => settled(sm.txs, k, `${sm.label}:${k}`));
    if (done) continue;
    if (!(now > deadline + MIN)) {
      waiting = true;
      continue;
    }
    const m = view.markets.get(sm.label);
    if (!settled(sm.txs, "sweep:1", `${sm.label}:sweep:1`)) {
      if (!m) continue;
      const s = step(`${sm.label}:sweep:1`, async () => {
        const pools = await canonicalPools(rt, m);
        if (pools.length === 0) throw new Error("No pools to sweep");
        const a = sweepParts(rt.ctx, { pools: pools.slice(0, 1), now });
        const b = await rt.send("deployer", a);
        return (sm.txs["sweep:1"] = b.txHash);
      });
      if (s) return s;
    } else if (!settled(sm.txs, "retire", `${sm.label}:retire`)) {
      if (!m) continue;
      const s = step(`${sm.label}:retire`, async () => {
        const b = await rt.send("creator", retireParts(rt.ctx, { market: m, auth: creatorAuth(m.datum), now }));
        return (sm.txs.retire = b.txHash);
      });
      if (s) return s;
    } else if (!m) {
      const s = step(`${sm.label}:sweep:2`, async () => {
        const pools = await snapshotPools(rt, sm.marketId!, view.settings.datum.current.feeAddress);
        if (pools.length === 0) return (sm.txs["sweep:2"] = "(nothing left to sweep)");
        const b = await rt.send("deployer", sweepParts(rt.ctx, { pools, now }));
        return (sm.txs["sweep:2"] = b.txHash);
      });
      if (s) return s;
    } else waiting = true;
  }

  // Done once every market reached its phase and S_M is unpaused again.
  const resolvedOk = rec.markets.every((sm) => {
    const t = sm.target;
    const k = (s: string) => settled(sm.txs, s, `${sm.label}:${s}`);
    if (!created(sm) || !minted(sm)) return `${sm.label}:create` in rec.failed;
    if (t === "final") return k("propose") && k("redeem:bob");
    if (t === "void") return k("propose") && k("veto") && k("redeem:bob");
    if (t === "arbitrated") return k("propose") && k("veto") && k("arbitrate") && k("redeem:bob");
    if (t === "timeout") return settled(rec.txs, PAUSED_REDEEM);
    if (t === "swept") return k("propose") && k("redeem:bob") && k("sweep:1") && k("retire") && k("sweep:2");
    if (t === "closed") return settled(rec.txs, PAUSED_BURN);
    return true;
  });
  const unpaused =
    (!cfg.paused && cfg.challengeWindow === profile.shortCw && pausedDone) ||
    "gov:unpause:propose" in rec.failed ||
    "gov:unpause:apply" in rec.failed;
  if (resolvedOk && unpaused && !waiting) return "done";
  return null;
}

async function redeem(rt: VerdictRuntime, m: MarketUtxo, role: Role, now: number, ttlMs: number): Promise<string> {
  const held = positionsOf(await rt.wallets[role].wallet.getUtxos(), rt.scripts, m.datum.marketId);
  if (held.yes + held.no === 0n) throw new Error(`${role} holds no positions`);
  const a = redeemParts(rt.ctx, { market: m, pools: await canonicalPools(rt, m), yes: held.yes, no: held.no, now, ttlMs });
  const b = await rt.send(role, a);
  return b.txHash;
}

/** The node-side dependencies: real sleep, both price sources, deployments/ files. */
export function nodeStageDeps(network: string, log: (msg: string) => void): StageDeps {
  return {
    sleep: (msWait) => new Promise((r) => setTimeout(r, msWait)),
    observe,
    spot,
    load: () => loadStage(network),
    save: (rec) => saveStage(rec),
    recordQuestion: (q) => recordQuestion(network, q),
    log,
    link: network === "preprod" ? (h) => `https://preprod.cardanoscan.io/transaction/${h}` : undefined,
  };
}

