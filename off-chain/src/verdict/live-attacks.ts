// Run the attack report's attacks against live state, without signing or
// submitting anything.
//
// Each entry of LIVE_ATTACKS repeats one rejection the end-to-end suites
// recorded in reports/attacks/<suite>.json, built against a real market as it
// is now: its UTxO, its pools, its order book, the deployment's settings and
// reference scripts. The transaction is built with every script's budget
// stated (no local evaluation, which would refuse it before it is sent), and then handed
// to an evaluator: the chain's (a Blockfrost-compatible /utils/txs/evaluate,
// or Ogmios through Koios) or a practice ledger's. The evaluator says which
// script refused it, if any, and that is set next to what the report recorded.
//
// The attacker is made up: a key hash nobody holds, and two UTxOs of test ADA
// and tUSD that exist only in the evaluation request (the "additional UTxOs"
// both evaluators accept). They pay the fee and the collateral and, where an
// attack buys or mints, the tUSD. No attack here needs someone else's
// signature, since an evaluation checks scripts, not signatures: an attack
// that only fails for want of a signature would look accepted.
//
// Browser-safe.

import {
  type Action as MeshAction,
  core,
  type IEvaluator,
  type IFetcher,
  mConStr0,
  output,
  pubKeyAddress,
  referenceInput,
  ScriptEvaluationError,
  serializeAddressObj,
  spend,
  type TxPart,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";

import { plutusAddressToBech32, sameAssetClass, tagToData } from "./codec.js";
import { bondToData, challengeParts, type BondUtxo, type DisputeScripts, listBonds, standFrom, standParts } from "./dispute.js";
import {
  accountantParts,
  type Action,
  cancelOrderParts,
  compose,
  createMarketParts,
  fillOrderParts,
  mintSetParts,
  orderNextLabel,
  sweepParts,
  type VerdictContext,
} from "./parts.js";
import { orderNext, poolOut, positionsPart, swap } from "./mutate.js";
import {
  collateralUnit,
  inMarket,
  isCanonicalPool,
  listMarkets,
  listOrders,
  listPools,
  type MarketUtxo,
  type OrderUtxo,
  phaseOf,
  type PoolUtxo,
  readConfig,
  saneSnapshot,
} from "./readers.js";
import type { VerdictScripts } from "./scripts.js";
import type { MarketSettingsDatum } from "./types.js";

// ------------------------------------------------------------- script names

/** The script a failing redeemer belongs to, from the label of its part (as the attack report names it). */
const SCRIPTS: [RegExp, string][] = [
  [/^(beacon|market)$/, "outcome"],
  [/^(positions|poolIn|pool|accountant)$/, "pool"],
  [/^order:/, "order"],
  [/^attestor$/, "bls_attestor"],
  [/^(dispute|bond|bondToken)$/, "dispute"],
  [/^when_verdict$/, "when_verdict"],
  [/^effect:/, "resolve_effect"],
  [/^dao:proposal$/, "ContractsLibrary DAO proposal"],
];

const PURPOSES: Record<string, string> = { SPEND: "spend", MINT: "mint", REWARD: "withdraw", CERT: "publish", VOTE: "vote", PROPOSE: "propose" };

/** "pool · withdraw (accountant)": a failing redeemer (or a ledger rule) as the attack report names it. */
export function scriptOf(f: { tag: string; label?: string; part?: string }): string {
  // A ledger rule (phase 1) refused it, not a script: "ledger · MissingKeyHashes".
  if (f.tag === "LEDGER") return `ledger · ${f.part ?? "rule"}`;
  const label = f.label ?? "";
  const script = SCRIPTS.find(([re]) => re.test(label))?.[1] ?? (label || f.part || "unknown");
  const purpose = PURPOSES[f.tag] ?? f.tag.toLowerCase();
  const detail = label === "accountant" ? " (accountant)" : "";
  return `${script} · ${purpose}${detail}`;
}

// ---------------------------------------------------------------- the setup

/** What an attack is built against: one market as it is now. */
export type AttackTarget = {
  market: MarketUtxo;
  /** The market's canonical pools. */
  pools: PoolUtxo[];
  /** The market's book: well-formed orders trading its YES or NO against its collateral. */
  orders: OrderUtxo[];
  /** The dispute bonds of the market. */
  bonds: BondUtxo[];
};

/** The made-up attacker: a key nobody holds, and the address its made-up UTxOs sit at. */
export type Attacker = { pkh: string; address: string };

export type AttackEnv = {
  ctx: VerdictContext;
  settings: { utxo: UTxO; datum: MarketSettingsDatum };
  /** The time the attack is built at (ms): the tip's, or a practice ledger's. */
  now: number;
  attacker: Attacker;
  /** The open-dispute guardian, when the deployment has one. */
  dispute: DisputeScripts | null;
  /**
   * How far past `now` a time bound may lie and still be evaluated (ms). The
   * chain converts bounds to slots only up to its forecast horizon (about 36
   * hours on preprod); an attack that needs a later bound is skipped.
   */
  horizonMs: number;
};

/** 24 hours: well inside the chain's forecast horizon. */
export const DEFAULT_HORIZON_MS = 24 * 3_600_000;

export type LiveAttack = {
  /** Unique within LIVE_ATTACKS. */
  key: string;
  /** The attack catalogue id (spec/verdict.md Appendix A), or the test's id. */
  id: string;
  /** Spec rule ids the refusal enforces. */
  rules: string[];
  /** What the attack does, in a sentence. */
  title: string;
  /** The report row it repeats: reports/attacks/<suite>.json, the case's test name, the rejection's note. */
  report: { suite: string; test: string; note?: string };
  /** What the report recorded as refusing it. */
  expected: string[];
  /** Run against one market of a deployment only (it does not depend on the market). */
  once?: true;
  /** Why it does not apply to this market now, or null when it does. */
  skip(env: AttackEnv, t: AttackTarget): string | null;
  build(env: AttackEnv, t: AttackTarget): Action;
};

const TTL = 10 * 60_000;

/** The attacker's made-up funds hold test ADA and tUSD only: a market in another collateral is left alone. */
const inTusd = (env: AttackEnv, t: AttackTarget) => collateralUnit(t.market.datum.collateral) === env.ctx.scripts.testUsd.unit;

const tradingSkip = (env: AttackEnv, t: AttackTarget): string | null => {
  if (env.settings.datum.current.paused) return "the protocol is paused";
  if (!inTusd(env, t)) return "the market's collateral is not tUSD, which is all the attacker holds";
  if (phaseOf(t.market.datum, env.now) !== "Trading") return "the market is not trading";
  if (t.market.datum.cutoff - env.now < 2 * 60_000) return "trading closes within two minutes";
  return null;
};

/** A spend of a pool UTxO, as the builders make it. */
function poolSpend(env: AttackEnv, p: PoolUtxo): TxPart {
  return spend.plutus({
    utxo: p.utxo,
    script: env.ctx.refs?.pool ? { reference: env.ctx.refs.pool } : env.ctx.scripts.pool.script,
    redeemer: { data: mConStr0([]) },
    datum: "inline",
    label: "poolIn",
  });
}

const marketRef = (t: AttackTarget): TxPart => referenceInput({ utxo: t.market.utxo, label: "market" });

/** An ask the attacker can take with tUSD, open past the next ten minutes. */
function takeableAsk(env: AttackEnv, t: AttackTarget, needsBound = false): OrderUtxo | null {
  return (
    t.orders.find(
      (o) =>
        o.book?.kind === "ask" &&
        o.offered > 0n &&
        (o.datum.validUntil === null ? !needsBound : o.datum.validUntil > env.now + 2 * 60_000),
    ) ?? null
  );
}

function sweepable(env: AttackEnv, t: AttackTarget): string | null {
  if (env.now <= t.market.datum.claimDeadline) return "the claim deadline has not passed";
  if (t.pools.length === 0) return "nothing is left in the market's pools";
  if (!t.pools.every((p) => saneSnapshot(p.datum))) return "its pools carry an unusual snapshot";
  return null;
}

function honestSweep(env: AttackEnv, t: AttackTarget) {
  return sweepParts(env.ctx, { pools: t.pools, now: env.now });
}

const sweepTag = (marketId: string, role: "Protocol" | "Creator") => ({
  type: "inline" as const,
  data: tagToData({ kind: "SweepTag", marketId, role }),
});

/** A key resolver nobody holds (it differs from the attacker's key). */
const STRANGER = "5e".repeat(28);

/**
 * The attacks a live market can be put to, each a rejection the attack report
 * recorded. Those that need positions the attacker does not hold, or a
 * signature only someone else can give, are not here (see spec/verdict.md §9).
 */
export const LIVE_ATTACKS: readonly LiveAttack[] = [
  {
    key: "A9",
    id: "A9",
    rules: ["K2"],
    title: "Mint 10 YES with 9 NO for the deposit of 10 sets",
    report: { suite: "must-reject", test: "minting 10 YES with 9 NO is rejected" },
    expected: ["pool · withdraw (accountant)"],
    skip: tradingSkip,
    build(env, t) {
      const ok = mintSetParts(env.ctx, { market: t.market, settings: env.settings.utxo, pools: [], k: 10n, now: env.now, ttlMs: TTL });
      return swap(ok, "positions", [positionsPart(env.ctx, t.market.datum.marketId, 10n, 9n)]);
    },
  },
  {
    key: "A3-K12",
    id: "A3",
    rules: ["K12"],
    title: "Mint a set with no upper time bound, so the cutoff cannot be checked",
    report: { suite: "must-reject", test: "minting one slot after the cutoff, or with no upper bound, is rejected", note: "K12: a mint with no upper bound" },
    expected: ["pool · withdraw (accountant)"],
    skip: tradingSkip,
    build(env, t) {
      const ok = mintSetParts(env.ctx, { market: t.market, settings: env.settings.utxo, pools: [], k: 1n, now: env.now, ttlMs: TTL });
      return { ...ok, window: {} };
    },
  },
  {
    key: "A3-K11",
    id: "A3",
    rules: ["K11"],
    title: "Mint a set in a window that ends one slot after the cutoff",
    report: {
      suite: "must-reject",
      test: "minting one slot after the cutoff, or with no upper bound, is rejected",
      note: "K11: a mint whose window ends one slot after the cutoff",
    },
    expected: ["pool · withdraw (accountant)"],
    skip(env, t) {
      const s = tradingSkip(env, t);
      if (s) return s;
      return t.market.datum.cutoff + 1000 - env.now > env.horizonMs ? "the cutoff is beyond the chain's forecast horizon" : null;
    },
    build(env, t) {
      const ok = mintSetParts(env.ctx, { market: t.market, settings: env.settings.utxo, pools: [], k: 1n, now: env.now, ttlMs: TTL });
      return { ...ok, window: { until: t.market.datum.cutoff + 1000 } };
    },
  },
  {
    key: "A11-noop",
    id: "A11",
    rules: ["K10x"],
    title: "Run the pool's accountant on the market and change nothing",
    report: {
      suite: "must-reject",
      test: "a no-op accountant run, or spending one pool and recreating it, is rejected",
      note: "K10x: an accountant run that changes nothing",
    },
    expected: ["pool · withdraw (accountant)"],
    skip: (env, t) => (env.now >= t.market.datum.claimDeadline - 2 * 60_000 ? "the claim deadline is near or past" : null),
    build(env, t) {
      const until = Math.min(env.now + TTL, t.market.datum.claimDeadline);
      return { window: { until }, parts: [marketRef(t), accountantParts(env.ctx, t.market.datum.marketId)] };
    },
  },
  {
    key: "A11-touch",
    id: "A11",
    rules: ["K10x"],
    title: "Spend one of the market's pools and put it back as it was",
    report: {
      suite: "must-reject",
      test: "a no-op accountant run, or spending one pool and recreating it, is rejected",
      note: "K10x: one pool spent and recreated as it was",
    },
    expected: ["pool · withdraw (accountant)"],
    skip(env, t) {
      if (t.pools.length === 0) return "the market has no pool";
      return env.now >= t.market.datum.claimDeadline - 2 * 60_000 ? "the claim deadline is near or past" : null;
    },
    build(env, t) {
      const p = t.pools[0]!;
      const until = Math.min(env.now + TTL, t.market.datum.claimDeadline);
      return {
        window: { until },
        parts: [marketRef(t), accountantParts(env.ctx, t.market.datum.marketId), poolSpend(env, p), poolOut(env.ctx, t.market.datum, p.collateral)],
      };
    },
  },
  {
    key: "A23",
    id: "A23",
    rules: ["K15"],
    title: "Spend a pool without the accountant and keep its collateral",
    report: { suite: "must-reject", test: "a pool spend without the accountant withdrawal is rejected" },
    expected: ["pool · spend"],
    skip: (_env, t) => (t.pools.some((p) => p.collateral > 0n) ? null : "no pool of the market holds collateral"),
    build(env, t) {
      const p = t.pools.find((x) => x.collateral > 0n)!;
      return { window: { until: env.now + TTL }, parts: [poolSpend(env, p)] };
    },
  },
  {
    key: "A15-short",
    id: "A15",
    rules: ["K13"],
    title: "Sweep the market after its claim deadline, paying the protocol one base unit short",
    report: { suite: "must-reject", test: "sweeping before D, short, untagged or single-output sweeps are rejected", note: "K13: the protocol's share paid one base unit short" },
    expected: ["pool · withdraw (accountant)"],
    skip(env, t) {
      const s = sweepable(env, t);
      if (s) return s;
      return honestSweep(env, t).protocol > 0n ? null : "the protocol's share is zero";
    },
    build(env, t) {
      const ok = honestSweep(env, t);
      const d = t.market.datum;
      return swap(ok, "sweepProtocol", [
        output({
          label: "sweepProtocol",
          address: plutusAddressToBech32(d.feeAddress, env.ctx.scripts.params.networkId),
          value: { [collateralUnit(d.collateral)]: ok.protocol - 1n },
          datum: sweepTag(d.marketId, "Protocol"),
        }),
      ]);
    },
  },
  {
    key: "A15-untagged",
    id: "A15",
    rules: ["K13"],
    title: "Sweep the market after its claim deadline, paying the protocol's share without its tag",
    report: {
      suite: "must-reject",
      test: "sweeping before D, short, untagged or single-output sweeps are rejected",
      note: "K13: the protocol's share paid without its (market, role) tag",
    },
    expected: ["pool · withdraw (accountant)"],
    skip(env, t) {
      const s = sweepable(env, t);
      if (s) return s;
      return honestSweep(env, t).protocol > 0n ? null : "the protocol's share is zero";
    },
    build(env, t) {
      const ok = honestSweep(env, t);
      const d = t.market.datum;
      return swap(ok, "sweepProtocol", [
        output({
          label: "sweepProtocol",
          address: plutusAddressToBech32(d.feeAddress, env.ctx.scripts.params.networkId),
          value: { [collateralUnit(d.collateral)]: ok.protocol },
        }),
      ]);
    },
  },
  {
    key: "A15-early",
    id: "A15",
    rules: ["K13"],
    title: "Sweep the market's pools at its claim deadline, before it has passed",
    report: { suite: "must-reject", test: "sweeping before D, short, untagged or single-output sweeps are rejected", note: "K13: a sweep before the claim deadline has passed" },
    expected: ["pool · withdraw (accountant)"],
    skip(env, t) {
      const d = t.market.datum.claimDeadline;
      if (t.pools.length === 0) return "the market has no pool";
      if (!t.pools.every((p) => saneSnapshot(p.datum))) return "its pools carry an unusual snapshot";
      if (env.now > d) return "the claim deadline has passed";
      return d - env.now > env.horizonMs ? "the claim deadline is beyond the chain's forecast horizon" : null;
    },
    build(env, t) {
      const ok = sweepParts(env.ctx, { pools: t.pools, now: Math.max(env.now, t.market.datum.claimDeadline + 1) });
      return { ...ok, window: { from: t.market.datum.claimDeadline } };
    },
  },
  {
    key: "A31-F3",
    id: "A31",
    rules: ["F3"],
    title: "Take an ask from the market's book, paying one base unit below its price",
    report: { suite: "must-reject", test: "a fill paying one base unit below the price is rejected" },
    expected: ["order · spend"],
    skip(env, t) {
      if (phaseOf(t.market.datum, env.now) !== "Trading") return "the market is not trading";
      if (!inTusd(env, t)) return "the market's collateral is not tUSD, which is all the attacker holds";
      return takeableAsk(env, t) ? null : "the book has no ask open past the next few minutes";
    },
    build(env, t) {
      const o = takeableAsk(env, t)!;
      const take = o.offered < o.datum.minFill ? o.offered : o.datum.minFill;
      const ok = fillOrderParts(env.ctx, { order: o, take, now: env.now, ttlMs: TTL });
      return swap(ok, orderNextLabel(o.utxo), [orderNext(o, take, ok.give - 1n)]);
    },
  },
  {
    key: "A31c-F5",
    id: "A31c",
    rules: ["F5"],
    title: "Take an ask that expires, in a window with no end",
    report: {
      suite: "must-reject",
      test: "a fill whose window ends after valid_until, or has no end, is rejected; one ending by it lands",
      note: "F5: a fill with no upper bound",
    },
    expected: ["order · spend"],
    skip(env, t) {
      if (phaseOf(t.market.datum, env.now) !== "Trading") return "the market is not trading";
      if (!inTusd(env, t)) return "the market's collateral is not tUSD, which is all the attacker holds";
      return takeableAsk(env, t, true) ? null : "the book has no ask with an expiry";
    },
    build(env, t) {
      const o = takeableAsk(env, t, true)!;
      const take = o.offered < o.datum.minFill ? o.offered : o.datum.minFill;
      return { ...fillOrderParts(env.ctx, { order: o, take, now: env.now, ttlMs: TTL }), window: {} };
    },
  },
  {
    key: "A31-F6",
    id: "A31",
    rules: ["F6"],
    title: "Cancel someone else's order, signed by the attacker's key",
    report: { suite: "must-reject", test: "only the owner cancels" },
    expected: ["order · spend"],
    skip: (env, t) => (t.orders.some((o) => !(o.datum.owner.kind === "key" && o.datum.owner.hash === env.attacker.pkh)) ? null : "the book is empty"),
    build(env, t) {
      const o = t.orders.find((x) => !(x.datum.owner.kind === "key" && x.datum.owner.hash === env.attacker.pkh))!;
      return cancelOrderParts(env.ctx, { orders: o, auth: { kind: "key", keyHash: env.attacker.pkh } });
    },
  },
  {
    key: "E1-C11",
    id: "E1",
    rules: ["C11"],
    title: "Open a market naming a resolver key that did not consent",
    report: { suite: "lifecycle", test: "E1: refuses a create the resolver key does not sign (C11)", note: "C11: a market created without its resolver key's consent" },
    expected: ["outcome · mint"],
    once: true,
    skip: (env) => (env.settings.datum.current.paused ? "the protocol is paused" : null),
    build(env, t) {
      const cfg = env.settings.datum.current;
      const cutoff = env.now + cfg.minTradingWindow + 2 * TTL;
      const resolveAfter = cutoff;
      const resolutionTimeout = resolveAfter + cfg.minResolutionWindow;
      const made = createMarketParts(env.ctx, {
        seed: attackerFunds(env.attacker, env.ctx)[0]!,
        settings: env.settings,
        terms: {
          questionHash: "00".repeat(32),
          collateral: cfg.allowedCollateral[0] ?? t.market.datum.collateral,
          unit: cfg.minUnit % 2n === 0n ? cfg.minUnit : cfg.minUnit + 1n,
          cutoff,
          resolveAfter,
          resolutionTimeout,
          claimDeadline: resolutionTimeout + 2 * cfg.challengeWindow + cfg.minClaimWindow,
          resolver: { kind: "single", credential: { kind: "key", hash: STRANGER } },
          creator: env.attacker.address,
        },
        now: env.now,
        ttlMs: TTL,
      });
      return swap(made, "resolverConsent", []);
    },
  },
  {
    key: "DG2",
    id: "DG2",
    rules: ["DG2"],
    title: "Dispute the proposed result with a bond one lovelace short",
    report: {
      suite: "dispute",
      test: "disputing takes a full bond with its token, and only the challenger can get it back",
      note: "DG2: a bond one lovelace short",
    },
    expected: ["dispute · withdraw"],
    skip(env, t) {
      const d = t.market.datum;
      if (!env.dispute || d.guardian.kind !== "script" || d.guardian.hash !== env.dispute.hash) return "the market does not take disputes from the public";
      if (d.status.kind !== "Proposed") return "no result is proposed";
      return env.now + 2 * 60_000 >= d.status.finalizeAfter ? "the challenge window is closing" : null;
    },
    build(env, t) {
      const d = env.dispute!;
      const c = challengeParts(env.ctx, d, { market: t.market, challenger: env.attacker.address, now: env.now, ttlMs: TTL });
      const label = `bond:${t.market.datum.marketId}`;
      return swap(c, label, [
        output({
          label,
          address: d.address,
          value: { lovelace: d.params.bond - 1n, [d.hash + t.market.datum.marketId]: 1n },
          datum: { type: "inline", data: bondToData(c.bond) },
        }),
      ]);
    },
  },
  {
    key: "DG3",
    id: "DG3",
    rules: ["DG3"],
    title: "Let the disputed proposal stand while the arbiter still has time to decide",
    report: {
      suite: "dispute",
      test: "the arbiter stays silent: in the last third of the window anyone lets the proposal stand, and the bond goes back",
      note: "DG3: letting a proposal stand while the arbiter still has time",
    },
    expected: ["dispute · withdraw"],
    skip(env, t) {
      const d = t.market.datum;
      if (!env.dispute || d.guardian.kind !== "script" || d.guardian.hash !== env.dispute.hash) return "the market does not take disputes from the public";
      if (d.status.kind !== "Disputed") return "the market is not disputed";
      if (t.bonds.length === 0) return "its bond is not there";
      return env.now + 2 * 60_000 >= standFrom(d)! ? "the arbiter's time is nearly up" : null;
    },
    build(env, t) {
      const d = t.market.datum;
      const from = standFrom(d)!;
      if (d.status.kind !== "Disputed") throw new Error("not disputed");
      const stand = standParts(env.ctx, env.dispute!, { market: t.market, bond: t.bonds[0]!, now: from + 1000, ttlMs: TTL });
      return { ...stand, window: { from: env.now - 60_000, until: Math.min(env.now + TTL, d.status.decideBy - 1) } };
    },
  },
];

// --------------------------------------------------------------- building

const ATTACKER_TX = "a77ac4e2" + "00".repeat(28);

/** The attacker of a deployment: the made-up key and its enterprise address. */
export function attackerOf(ctx: VerdictContext): Attacker {
  const pkh = "a7".repeat(28);
  return { pkh, address: serializeAddressObj(pubKeyAddress(pkh), ctx.scripts.params.networkId) };
}

/**
 * The attacker's made-up UTxOs: 5 000 test ADA alone (for the collateral), and
 * 5 000 test ADA with 100 000 tUSD. They exist only in the evaluation request.
 */
export function attackerFunds(a: Attacker, ctx: VerdictContext): UTxO[] {
  return [
    { input: { txHash: ATTACKER_TX, outputIndex: 0 }, output: { address: a.address, amount: [{ unit: "lovelace", quantity: "5000000000" }] } },
    {
      input: { txHash: ATTACKER_TX, outputIndex: 1 },
      output: {
        address: a.address,
        amount: [
          { unit: "lovelace", quantity: "5000000000" },
          { unit: ctx.scripts.testUsd.unit, quantity: "100000000000" },
        ],
      },
    },
  ];
}

const REDEEMER_TAGS: Record<number, MeshAction["tag"]> = { 0: "SPEND", 1: "MINT", 2: "CERT", 3: "REWARD", 4: "VOTE", 5: "PROPOSE" };

/**
 * An evaluator that runs nothing: every redeemer gets an equal share of the
 * transaction's budget, so a transaction a script would refuse still builds.
 */
export function statedBudgets(max: { mem: number; steps: number }): IEvaluator {
  return {
    async evaluateTx(tx: string) {
      const t = core.Serialization.Transaction.fromCbor(core.Serialization.TxCBOR(tx));
      const rs = t.witnessSet().redeemers()?.values() ?? [];
      const n = Math.max(1, rs.length);
      return rs.map((r) => ({
        tag: REDEEMER_TAGS[Number(r.tag())] ?? "SPEND",
        index: Number(r.index()),
        budget: { mem: Math.floor(max.mem / n), steps: Math.floor(max.steps / n) },
      }));
    },
  };
}

export type BuiltAttack = {
  /** The unsigned transaction (CBOR hex). */
  tx: string;
  txHash: string;
  /** Each redeemer's pointer and the label of its part. */
  redeemers: { tag: string; index: number; label?: string }[];
  /** The made-up UTxOs the evaluator must be given. */
  additional: UTxO[];
};

/** Build an attack against a market, without evaluating its scripts. */
export async function buildAttack(provider: IFetcher, network: "preprod" | "preview" | "mainnet", env: AttackEnv, t: AttackTarget, a: LiveAttack): Promise<BuiltAttack> {
  // The current epoch's parameters (Koios reads epoch 0 as epoch 0, so none is named).
  const params = await (provider.fetchProtocolParameters as (epoch?: number) => ReturnType<IFetcher["fetchProtocolParameters"]>).call(provider);
  const builder = new TxBuilder({
    network,
    provider,
    evaluator: statedBudgets({ mem: Number(params.maxTxExMem), steps: Number(params.maxTxExSteps) }),
  });
  const funds = attackerFunds(env.attacker, env.ctx);
  const built = await builder.build(compose(a.build(env, t)), {
    payer: { changeAddress: env.attacker.address, utxos: funds },
    knownUtxos: funds,
  });
  return {
    tx: built.tx,
    txHash: built.txHash,
    redeemers: built.redeemers.map((r) => ({ tag: r.tag, index: r.index, ...(r.label !== undefined && { label: r.label }) })),
    additional: funds,
  };
}

// --------------------------------------------------------------- verdicts

/** What an evaluator said of a transaction's scripts. */
export type ScriptVerdict =
  | { kind: "refused"; failures: { tag: string; index: number; message: string; logs: string[] }[] }
  | { kind: "accepted" }
  /** The evaluator could not judge the scripts: an unknown input, a bound beyond its horizon, an error of its own. */
  | { kind: "inconclusive"; reason: string };

export type AttackEvaluator = (tx: string, additional: UTxO[]) => Promise<ScriptVerdict>;

const V5_TAGS: Record<string, string> = { spend: "SPEND", mint: "MINT", certificate: "CERT", withdrawal: "REWARD", publish: "CERT", withdraw: "REWARD", vote: "VOTE", propose: "PROPOSE" };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const short = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v ?? null)).slice(0, 300);

/**
 * Read an evaluation answer: Ogmios v6 (JSON-RPC, as Koios's /ogmios and a
 * Blockfrost-compatible API asked for version 6 answer), Ogmios v5
 * (JSON-WSP, as Blockfrost's /utils/txs/evaluate answers by default), or an
 * error of the API itself.
 */
export function parseEvaluation(body: unknown): ScriptVerdict {
  if (!isObj(body)) return { kind: "inconclusive", reason: `an answer that is not JSON: ${short(body)}` };
  // Ogmios v6
  if (Array.isArray(body.result)) return { kind: "accepted" };
  if (isObj(body.error)) {
    const err = body.error;
    const data = err.data;
    if (err.code === 3010 && Array.isArray(data)) {
      const failures = [];
      for (const d of data) {
        if (!isObj(d) || !isObj(d.validator) || !isObj(d.error)) continue;
        const purpose = String(d.validator.purpose);
        const inner = d.error;
        if (inner.code !== 3012) {
          return { kind: "inconclusive", reason: `${purpose}:${String(d.validator.index)}: ${short(inner.message)}` };
        }
        const detail = isObj(inner.data) ? inner.data : {};
        const traces = Array.isArray(detail.traces) ? detail.traces.map(String) : [];
        const why = detail.validationError ?? inner.message;
        failures.push({ tag: V5_TAGS[purpose] ?? purpose.toUpperCase(), index: Number(d.validator.index), message: short(why), logs: traces });
      }
      if (failures.length > 0) return { kind: "refused", failures };
    }
    return { kind: "inconclusive", reason: `${String(err.code ?? "")} ${short(err.message)}`.trim() };
  }
  // Ogmios v5
  const result = isObj(body.result) ? body.result : null;
  if (result && isObj(result.EvaluationResult)) return { kind: "accepted" };
  if (result && isObj(result.EvaluationFailure)) {
    const f = result.EvaluationFailure;
    if (isObj(f.ScriptFailures)) {
      const failures = [];
      for (const [ptr, errs] of Object.entries(f.ScriptFailures)) {
        const [purpose = "", index = "0"] = ptr.split(":");
        const list = Array.isArray(errs) ? errs : [errs];
        const failed = list.find((e) => isObj(e) && isObj(e.validatorFailed)) as { validatorFailed: { error?: unknown; traces?: unknown[] } } | undefined;
        if (!failed) return { kind: "inconclusive", reason: `${ptr}: ${short(list[0])}` };
        failures.push({
          tag: V5_TAGS[purpose] ?? purpose.toUpperCase(),
          index: Number(index),
          message: short(failed.validatorFailed.error),
          logs: (failed.validatorFailed.traces ?? []).map(String),
        });
      }
      if (failures.length > 0) return { kind: "refused", failures };
    }
    return { kind: "inconclusive", reason: short(f) };
  }
  if (body.status_code !== undefined || body.error !== undefined) {
    return { kind: "inconclusive", reason: `${String(body.status_code ?? "")} ${short(body.message ?? body.error)}`.trim() };
  }
  return { kind: "inconclusive", reason: `an answer of an unknown shape: ${short(body)}` };
}

/** The Blockfrost `additionalUtxoSet` (Ogmios v5 shapes) for made-up UTxOs holding lovelace and native assets. */
export function blockfrostUtxoSet(utxos: UTxO[]): unknown[] {
  return utxos.map((u) => {
    const value: Record<string, unknown> = {};
    for (const a of u.output.amount) {
      if (a.unit === "lovelace") value.coins = Number(a.quantity);
      else {
        const assets = (value.assets ?? {}) as Record<string, number>;
        assets[`${a.unit.slice(0, 56)}.${a.unit.slice(56)}`] = Number(a.quantity);
        value.assets = assets;
      }
    }
    return [{ txId: u.input.txHash, index: u.input.outputIndex }, { address: u.output.address, value }];
  });
}

/** Ogmios v6 `additionalUtxo` for made-up UTxOs holding lovelace and native assets. */
export function ogmiosUtxoSet(utxos: UTxO[]): unknown[] {
  return utxos.map((u) => {
    const value: Record<string, Record<string, number>> = {};
    for (const a of u.output.amount) {
      if (a.unit === "lovelace") value.ada = { lovelace: Number(a.quantity) };
      else {
        const p = a.unit.slice(0, 56);
        value[p] = { ...(value[p] ?? {}), [a.unit.slice(56)]: Number(a.quantity) };
      }
    }
    return { transaction: { id: u.input.txHash }, index: u.input.outputIndex, address: u.output.address, value };
  });
}

export type AttackResult = {
  key: string;
  id: string;
  rules: string[];
  title: string;
  marketId: string;
  report: LiveAttack["report"];
  expected: string[];
  /** Why it was not run against this market. */
  skipped?: string;
  /** Why it could not be built. */
  error?: string;
  verdict?: ScriptVerdict;
  /** The scripts that refused it, named as the report names them. */
  refusedBy: string[];
  /** Every script the report recorded refused it here too. */
  matches: boolean;
  txHash?: string;
};

/** Name a verdict's failures by the parts of the built transaction. */
export function refusedBy(built: Pick<BuiltAttack, "redeemers">, v: ScriptVerdict): string[] {
  if (v.kind !== "refused") return [];
  return [
    ...new Set(
      v.failures.map((f) => {
        const r = built.redeemers.find((x) => x.tag === f.tag && x.index === f.index);
        return scriptOf({ tag: f.tag, label: r?.label, part: r ? undefined : `${f.tag.toLowerCase()} #${f.index}` });
      }),
    ),
  ].sort();
}

/**
 * Run one attack against one market: skip it when it does not apply, else
 * build it and ask `evaluate`. Never throws: a failure is in the result.
 */
export async function runAttack(
  provider: IFetcher,
  network: "preprod" | "preview" | "mainnet",
  env: AttackEnv,
  t: AttackTarget,
  a: LiveAttack,
  evaluate: AttackEvaluator,
): Promise<AttackResult> {
  const base = { key: a.key, id: a.id, rules: a.rules, title: a.title, marketId: t.market.datum.marketId, report: a.report, expected: a.expected, refusedBy: [], matches: false };
  const skipped = a.skip(env, t);
  if (skipped) return { ...base, skipped };
  let built: BuiltAttack;
  try {
    built = await buildAttack(provider, network, env, t, a);
  } catch (e) {
    return { ...base, error: e instanceof Error ? e.message : String(e) };
  }
  let verdict: ScriptVerdict;
  try {
    verdict = await evaluate(built.tx, built.additional);
  } catch (e) {
    verdict = { kind: "inconclusive", reason: e instanceof Error ? e.message : String(e) };
  }
  const by = refusedBy(built, verdict);
  return { ...base, verdict, refusedBy: by, matches: verdict.kind === "refused" && a.expected.every((x) => by.includes(x)), txHash: built.txHash };
}


/**
 * An evaluator that throws Mesh's ScriptEvaluationError when a script fails
 * (a practice ledger, the TxEmulator), as an AttackEvaluator.
 */
export function verdictsOf(ev: Pick<IEvaluator, "evaluateTx">): AttackEvaluator {
  return async (tx, additional) => {
    try {
      await ev.evaluateTx(tx, additional);
      return { kind: "accepted" };
    } catch (e) {
      if (ScriptEvaluationError.is(e) && e.failures.length > 0) {
        return { kind: "refused", failures: e.failures.map((f) => ({ tag: f.tag, index: f.index, message: f.message, logs: [...f.logs] })) };
      }
      return { kind: "inconclusive", reason: e instanceof Error ? e.message : String(e) };
    }
  };
}

/** Every market of a deployment as an attack target: its canonical pools, its book, its bonds. */
export async function attackTargets(fetcher: IFetcher, scripts: VerdictScripts, dispute: DisputeScripts | null): Promise<AttackTarget[]> {
  const [markets, pools, orders, bonds] = await Promise.all([
    listMarkets(fetcher, scripts),
    listPools(fetcher, scripts),
    listOrders(fetcher, scripts),
    dispute ? listBonds(fetcher, dispute) : Promise.resolve([] as BondUtxo[]),
  ]);
  return markets
    .map((m) => ({
      market: m,
      pools: pools.filter((p) => isCanonicalPool(p, m.datum, scripts)),
      orders: orders.filter((o) => o.book !== null && inMarket(o.book, m.datum.marketId) && sameAssetClass(o.book.collateral, m.datum.collateral)),
      bonds: bonds.filter((b) => b.bond.marketId === m.datum.marketId),
    }))
    .sort((a, b) => (a.market.datum.marketId < b.market.datum.marketId ? -1 : 1));
}

/**
 * Put every attack to every market of a deployment (an attack marked `once`
 * to the earliest market it applies to only), and say what refused each.
 */
export async function runLiveAttacks(p: {
  provider: IFetcher;
  network: "preprod" | "preview" | "mainnet";
  ctx: VerdictContext;
  now: number;
  dispute: DisputeScripts | null;
  evaluate: AttackEvaluator;
  attacks?: readonly LiveAttack[];
  horizonMs?: number;
  /** Only these markets. */
  marketIds?: string[];
  /** Each attack against the earliest market it applies to only (one result per attack). */
  onePerAttack?: boolean;
}): Promise<AttackResult[]> {
  const settings = await readConfig(p.provider, p.ctx.scripts);
  if (!settings) throw new Error("The market settings (S_M) UTxO was not found");
  const env: AttackEnv = { ctx: p.ctx, settings, now: p.now, attacker: attackerOf(p.ctx), dispute: p.dispute, horizonMs: p.horizonMs ?? DEFAULT_HORIZON_MS };
  const targets = (await attackTargets(p.provider, p.ctx.scripts, p.dispute)).filter((t) => !p.marketIds || p.marketIds.includes(t.market.datum.marketId));
  const out: AttackResult[] = [];
  for (const a of p.attacks ?? LIVE_ATTACKS) {
    if (p.onePerAttack || a.once) {
      const t = targets.find((x) => a.skip(env, x) === null) ?? targets[0];
      if (t) out.push(await runAttack(p.provider, p.network, env, t, a, p.evaluate));
      continue;
    }
    for (const t of targets) out.push(await runAttack(p.provider, p.network, env, t, a, p.evaluate));
  }
  return out;
}

/** A result as a report keeps it: no transaction bytes, the verdict in words. */
export type LiveAttackRow = {
  attack: string;
  id: string;
  rules: string[];
  title: string;
  marketId: string;
  report: LiveAttack["report"];
  /** The scripts the attack report recorded refusing it. */
  recorded: string[];
  skipped?: string;
  error?: string;
  verdict?: ScriptVerdict["kind"];
  reason?: string;
  failures?: { redeemer: string; message: string; traces: string[] }[];
  refusedBy: string[];
  matches: boolean;
};

export function attackRow(r: AttackResult): LiveAttackRow {
  return {
    attack: r.key,
    id: r.id,
    rules: r.rules,
    title: r.title,
    marketId: r.marketId,
    report: r.report,
    recorded: r.expected,
    ...(r.skipped ? { skipped: r.skipped } : {}),
    ...(r.error ? { error: r.error } : {}),
    ...(r.verdict ? { verdict: r.verdict.kind } : {}),
    ...(r.verdict?.kind === "inconclusive" ? { reason: r.verdict.reason } : {}),
    ...(r.verdict?.kind === "refused" ? { failures: r.verdict.failures.map((f) => ({ redeemer: `${f.tag.toLowerCase()}:${f.index}`, message: f.message, traces: f.logs })) } : {}),
    refusedBy: r.refusedBy,
    matches: r.matches,
  };
}

/** Each attack once: the earliest market it applies to (or its earliest skip, when it applies to none). */
export function onePerAttack<T extends { skipped?: string }>(results: T[], keyOf: (r: T) => string): T[] {
  const out: T[] = [];
  for (const key of [...new Set(results.map(keyOf))]) {
    const mine = results.filter((r) => keyOf(r) === key);
    out.push(mine.find((r) => !r.skipped) ?? mine[0]!);
  }
  return out;
}

/** One line of a run, in words: what refused the attack, or why it was not put to the chain. */
export function attackLine(r: LiveAttackRow): string {
  if (r.skipped) return `skipped: ${r.skipped}`;
  if (r.error) return `not built: ${r.error}`;
  const by = r.refusedBy.length ? ` by ${r.refusedBy.join(", ")}` : "";
  const note = r.verdict === "inconclusive" ? `: ${r.reason ?? ""}` : r.matches ? " (as recorded)" : r.verdict === "refused" ? ` (recorded: ${r.recorded.join(", ")})` : "";
  return `${r.verdict ?? "not run"}${by}${note}`;
}

// ------------------------------------------------------------- transports

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; text(): Promise<string> }>;

async function answer(res: { status: number; text(): Promise<string> }): Promise<ScriptVerdict> {
  const text = await res.text();
  if (res.status === 429) return { kind: "inconclusive", reason: "the evaluator is rate limited (HTTP 429)" };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { kind: "inconclusive", reason: `HTTP ${res.status}: ${text.slice(0, 200)}` };
  }
  return parseEvaluation(body);
}

/**
 * The chain's evaluation through a Blockfrost-compatible API: POST
 * `<base>/utils/txs/evaluate/utxos` (this site's /chain proxy forwards it
 * with its key; Blockfrost and Demeter answer it). Nothing is signed or
 * submitted.
 */
export function blockfrostEvaluator(base: string, fetchImpl: Fetch = globalThis.fetch as unknown as Fetch, headers: Record<string, string> = {}): AttackEvaluator {
  const url = `${base.replace(/\/+$/, "")}/utils/txs/evaluate/utxos`;
  return async (tx, additional) =>
    answer(
      await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", ...headers },
        body: JSON.stringify({ cbor: tx, additionalUtxoSet: blockfrostUtxoSet(additional) }),
      }),
    );
}

/**
 * The chain's evaluation through Ogmios's JSON-RPC `evaluateTransaction`
 * (Koios serves it keyless at <koios>/ogmios). Nothing is signed or submitted.
 */
export function ogmiosEvaluator(url: string, fetchImpl: Fetch = globalThis.fetch as unknown as Fetch): AttackEvaluator {
  return async (tx, additional) =>
    answer(
      await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "evaluateTransaction", params: { transaction: { cbor: tx }, additionalUtxo: ogmiosUtxoSet(additional) } }),
      }),
    );
}
