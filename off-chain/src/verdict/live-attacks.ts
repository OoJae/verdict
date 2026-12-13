// Run the attack report's attacks against live state, without signing or
// submitting anything.
//
// Each entry of LIVE_ATTACKS repeats one rejection the end-to-end suites
// recorded in reports/attacks/<suite>.json, built against a real market as it
// is now: its UTxO, its pools, its order book, the deployment's settings and
// reference scripts. Each is a mutation of an honest transaction the SDK
// builds in the same state (its twin, the control), and changes only the
// parts it declares. Both are built with every script's budget stated (no
// local evaluation, which would refuse the attack before it is sent) and
// handed to an evaluator: the chain's (a Blockfrost-compatible
// /utils/txs/evaluate, or Ogmios through Koios) or a practice ledger's. The
// twin goes before the attack. Only when it is accepted is the attack evaluated, so its
// refusal comes from what it changed; the scripts that refused it are set
// next to what the report recorded. The deployed scripts carry no traces, so
// an evaluator names the script and redeemer that refused, not the check.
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
  guard,
  type IEvaluator,
  type IFetcher,
  output,
  type Protocol,
  pubKeyAddress,
  ScriptEvaluationError,
  serializeAddressObj,
  type TxPart,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import { slotStart } from "@contracts-library/meshjs";

import { plutusAddressToBech32, poolDatumToData, sameAssetClass, tagToData } from "./codec.js";
import { bondToData, challengeParts, type BondUtxo, type DisputeScripts, listBonds, standFrom, standParts } from "./dispute.js";
import {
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
import { flat, orderNext, positionsPart, swap } from "./mutate.js";
import {
  canonical,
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
  [/^derived$/, "derived"],
  [/^(eventVault|eventPositions|eventBeacon)$/, "event"],
  [/^combo:/, "combo"],
  [/^curve:/, "curve"],
  [/^(wada$|vaultIn:)/, "wrapped_ada"],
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
  /**
   * What the attack changes in its honest twin: the labels of the parts it
   * replaces, drops or adds (without their `:<ref>` suffix), and "window"
   * when it moves the validity interval. `mutationOf` checks it.
   */
  changes: string[];
  /** Run against one market of a deployment only (it does not depend on the market). */
  once?: true;
  /** Why it does not apply to this market now, or null when it does. */
  skip(env: AttackEnv, t: AttackTarget): string | null;
  /**
   * The honest transaction in the same state, as the SDK builds it: the
   * control. An evaluator must accept it for the attack's refusal to count.
   */
  honest(env: AttackEnv, t: AttackTarget): Action;
  /** The attack: `honest` with `changes` made, and nothing else. */
  attack(env: AttackEnv, t: AttackTarget, honest: Action): Action;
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

/** A pool of the market holding collateral: the one an honest mint tops up. */
const fullPool = (t: AttackTarget): PoolUtxo | null => t.pools.find((p) => p.collateral > 0n) ?? null;

/** Trading, with a pool holding collateral (an honest mint spends it, with the accountant). */
const poolSkip = (env: AttackEnv, t: AttackTarget): string | null => tradingSkip(env, t) ?? (fullPool(t) ? null : "no pool of the market holds collateral");

/** An honest mint of `k` sets, topping up `pool` when given (else a fresh pool). */
function honestMint(env: AttackEnv, t: AttackTarget, k: bigint, pool: PoolUtxo | null = null, ttlMs = TTL): Action {
  return mintSetParts(env.ctx, { market: t.market, settings: env.settings.utxo, pools: pool ? [pool] : [], k, now: env.now, ttlMs });
}

/** The pool as it was: its own lovelace and collateral, the canonical datum. */
function poolAsItWas(env: AttackEnv, t: AttackTarget, p: PoolUtxo): TxPart {
  return output({
    label: "pool",
    address: env.ctx.scripts.pool.address,
    value: { lovelace: p.lovelace, ...(p.collateral > 0n ? { [collateralUnit(t.market.datum.collateral)]: p.collateral } : {}) },
    datum: { type: "inline", data: poolDatumToData(canonical(t.market.datum)) },
  });
}

/** The action without the parts labelled `labels`. */
function drop(a: Action, ...labels: string[]): Action {
  return labels.reduce((x, l) => swap(x, l, []), a);
}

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

/** An order of someone else's key: its owner's signature cancels it. */
const othersOrder = (env: AttackEnv, t: AttackTarget): OrderUtxo | null =>
  t.orders.find((o) => o.datum.owner.kind === "key" && o.datum.owner.hash !== env.attacker.pkh) ?? null;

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

const disputable = (env: AttackEnv, t: AttackTarget): boolean => {
  const d = t.market.datum;
  return env.dispute !== null && d.guardian.kind === "script" && d.guardian.hash === env.dispute.hash;
};

/** A key resolver nobody holds (it differs from the attacker's key). */
const STRANGER = "5e".repeat(28);

/**
 * The attacks a live market can be put to, each a rejection the attack report
 * recorded, each with its honest twin. Those that need positions the attacker
 * does not hold, or a signature only someone else can give, are not here (see
 * spec/verdict.md §10).
 */
export const LIVE_ATTACKS: readonly LiveAttack[] = [
  {
    key: "A9",
    id: "A9",
    rules: ["K2"],
    title: "Mint 10 YES with 9 NO for the deposit of 10 sets",
    report: { suite: "must-reject", test: "minting 10 YES with 9 NO is rejected" },
    expected: ["pool · withdraw (accountant)"],
    changes: ["positions"],
    skip: tradingSkip,
    honest: (env, t) => honestMint(env, t, 10n),
    attack: (env, t, ok) => swap(ok, "positions", [positionsPart(env.ctx, t.market.datum.marketId, 10n, 9n)]),
  },
  {
    key: "A3-K12",
    id: "A3",
    rules: ["K12"],
    title: "Mint a set with no upper time bound, so the cutoff cannot be checked",
    report: { suite: "must-reject", test: "minting one slot after the cutoff, or with no upper bound, is rejected", note: "K12: a mint with no upper bound" },
    expected: ["pool · withdraw (accountant)"],
    changes: ["window"],
    skip: tradingSkip,
    honest: (env, t) => honestMint(env, t, 1n),
    attack: (_env, _t, ok) => ({ ...ok, window: {} }),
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
    changes: ["window"],
    skip(env, t) {
      const s = tradingSkip(env, t);
      if (s) return s;
      return t.market.datum.cutoff + 1000 - env.now > env.horizonMs ? "the cutoff is beyond the chain's forecast horizon" : null;
    },
    // The honest window ends at the cutoff itself.
    honest: (env, t) => honestMint(env, t, 1n, null, t.market.datum.cutoff - env.now),
    attack: (_env, t, ok) => ({ ...ok, window: { until: t.market.datum.cutoff + 1000 } }),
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
    changes: ["pool", "positions"],
    skip: tradingSkip,
    // The honest run mints a set into a fresh pool; the attack keeps the run and drops the mint and the deposit.
    honest: (env, t) => honestMint(env, t, 1n),
    attack: (_env, _t, ok) => drop(ok, "positions", "pool"),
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
    changes: ["pool", "positions"],
    skip: poolSkip,
    // The honest run tops the pool up with a set; the attack drops the mint and puts the pool back as it was.
    honest: (env, t) => honestMint(env, t, 1n, fullPool(t)),
    attack: (env, t, ok) => swap(drop(ok, "positions"), "pool", [poolAsItWas(env, t, fullPool(t)!)]),
  },
  {
    key: "A23",
    id: "A23",
    rules: ["K15"],
    title: "Spend a pool without the accountant and keep its collateral",
    report: { suite: "must-reject", test: "a pool spend without the accountant withdrawal is rejected" },
    expected: ["pool · spend"],
    changes: ["accountant", "pool", "positions"],
    skip: poolSkip,
    // The honest run spends the pool with the accountant and tops it up; the attack keeps only the spend.
    honest: (env, t) => honestMint(env, t, 1n, fullPool(t)),
    attack: (_env, _t, ok) => drop(ok, "accountant", "positions", "pool"),
  },
  {
    key: "A15-short",
    id: "A15",
    rules: ["K13"],
    title: "Sweep the market after its claim deadline, paying the protocol one base unit short",
    report: { suite: "must-reject", test: "sweeping before D, short, untagged or single-output sweeps are rejected", note: "K13: the protocol's share paid one base unit short" },
    expected: ["pool · withdraw (accountant)"],
    changes: ["sweepProtocol"],
    skip(env, t) {
      const s = sweepable(env, t);
      if (s) return s;
      return honestSweep(env, t).protocol > 0n ? null : "the protocol's share is zero";
    },
    honest: honestSweep,
    attack(env, t, ok) {
      const d = t.market.datum;
      return swap(ok, "sweepProtocol", [
        output({
          label: "sweepProtocol",
          address: plutusAddressToBech32(d.feeAddress, env.ctx.scripts.params.networkId),
          value: { [collateralUnit(d.collateral)]: honestSweep(env, t).protocol - 1n },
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
    changes: ["sweepProtocol"],
    skip(env, t) {
      const s = sweepable(env, t);
      if (s) return s;
      return honestSweep(env, t).protocol > 0n ? null : "the protocol's share is zero";
    },
    honest: honestSweep,
    attack(env, t, ok) {
      const d = t.market.datum;
      return swap(ok, "sweepProtocol", [
        output({
          label: "sweepProtocol",
          address: plutusAddressToBech32(d.feeAddress, env.ctx.scripts.params.networkId),
          value: { [collateralUnit(d.collateral)]: honestSweep(env, t).protocol },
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
    changes: ["window"],
    skip(env, t) {
      const d = t.market.datum.claimDeadline;
      if (t.pools.length === 0) return "the market has no pool";
      if (!t.pools.every((p) => saneSnapshot(p.datum))) return "its pools carry an unusual snapshot";
      if (env.now > d) return "the claim deadline has passed";
      return d + 1000 - env.now > env.horizonMs ? "the claim deadline is beyond the chain's forecast horizon" : null;
    },
    // The honest sweep starts in the slot after the deadline (a bound is rounded up to a slot); the attack, in the slot holding it.
    honest: (env, t) => sweepParts(env.ctx, { pools: t.pools, now: Math.max(env.now, t.market.datum.claimDeadline + 1) }),
    attack: (env, t, ok) => ({ ...ok, window: { from: slotStart(env.ctx.clock, t.market.datum.claimDeadline) } }),
  },
  {
    key: "A31-F3",
    id: "A31",
    rules: ["F3"],
    title: "Take an ask from the market's book, paying one base unit below its price",
    report: { suite: "must-reject", test: "a fill paying one base unit below the price is rejected" },
    expected: ["order · spend"],
    changes: ["orderNext"],
    skip(env, t) {
      if (phaseOf(t.market.datum, env.now) !== "Trading") return "the market is not trading";
      if (!inTusd(env, t)) return "the market's collateral is not tUSD, which is all the attacker holds";
      return takeableAsk(env, t) ? null : "the book has no ask open past the next few minutes";
    },
    honest(env, t) {
      const o = takeableAsk(env, t)!;
      return fillOrderParts(env.ctx, { order: o, take: o.offered < o.datum.minFill ? o.offered : o.datum.minFill, now: env.now, ttlMs: TTL });
    },
    attack(env, t, ok) {
      const o = takeableAsk(env, t)!;
      const take = o.offered < o.datum.minFill ? o.offered : o.datum.minFill;
      const give = fillOrderParts(env.ctx, { order: o, take, now: env.now, ttlMs: TTL }).give;
      return swap(ok, orderNextLabel(o.utxo), [orderNext(o, take, give - 1n)]);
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
    changes: ["window"],
    skip(env, t) {
      if (phaseOf(t.market.datum, env.now) !== "Trading") return "the market is not trading";
      if (!inTusd(env, t)) return "the market's collateral is not tUSD, which is all the attacker holds";
      return takeableAsk(env, t, true) ? null : "the book has no ask with an expiry";
    },
    honest(env, t) {
      const o = takeableAsk(env, t, true)!;
      return fillOrderParts(env.ctx, { order: o, take: o.offered < o.datum.minFill ? o.offered : o.datum.minFill, now: env.now, ttlMs: TTL });
    },
    attack: (_env, _t, ok) => ({ ...ok, window: {} }),
  },
  {
    key: "A31-F6",
    id: "A31",
    rules: ["F6"],
    title: "Cancel someone else's order, signed by the attacker's key",
    report: { suite: "must-reject", test: "only the owner cancels" },
    expected: ["order · spend"],
    changes: ["signer"],
    skip: (env, t) => (othersOrder(env, t) ? null : "the book has no order owned by another key"),
    // An evaluation checks scripts, not signatures: the honest twin names the owner's key as a required signer.
    honest(env, t) {
      const o = othersOrder(env, t)!;
      return cancelOrderParts(env.ctx, { orders: o, auth: { kind: "parts", parts: [guard.pubKey({ keyHash: (o.datum.owner as { hash: string }).hash, label: "signer" })] } });
    },
    attack: (env, _t, ok) => swap(ok, "signer", [guard.pubKey({ keyHash: env.attacker.pkh, label: "signer" })]),
  },
  {
    key: "E1-C11",
    id: "E1",
    rules: ["C11"],
    title: "Open a market naming a resolver key that did not consent",
    report: { suite: "lifecycle", test: "E1: refuses a create the resolver key does not sign (C11)", note: "C11: a market created without its resolver key's consent" },
    expected: ["outcome · mint"],
    changes: ["resolverConsent"],
    once: true,
    skip: (env) => (env.settings.datum.current.paused ? "the protocol is paused" : null),
    // The honest twin names the resolver's key as a required signer.
    honest(env, t) {
      const cfg = env.settings.datum.current;
      const cutoff = env.now + cfg.minTradingWindow + 2 * TTL;
      const resolveAfter = cutoff;
      const resolutionTimeout = resolveAfter + cfg.minResolutionWindow;
      return createMarketParts(env.ctx, {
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
    },
    attack: (_env, _t, ok) => swap(ok, "resolverConsent", []),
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
    changes: ["bond"],
    skip(env, t) {
      const d = t.market.datum;
      if (!disputable(env, t)) return "the market does not take disputes from the public";
      if (d.status.kind !== "Proposed") return "no result is proposed";
      return env.now + 2 * 60_000 >= d.status.finalizeAfter ? "the challenge window is closing" : null;
    },
    honest: (env, t) => challengeParts(env.ctx, env.dispute!, { market: t.market, challenger: env.attacker.address, now: env.now, ttlMs: TTL }),
    attack(env, t, ok) {
      const d = env.dispute!;
      const c = challengeParts(env.ctx, d, { market: t.market, challenger: env.attacker.address, now: env.now, ttlMs: TTL });
      const label = `bond:${t.market.datum.marketId}`;
      return swap(ok, label, [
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
    changes: ["window"],
    skip(env, t) {
      const d = t.market.datum;
      if (!disputable(env, t)) return "the market does not take disputes from the public";
      if (d.status.kind !== "Disputed") return "the market is not disputed";
      if (t.bonds.length === 0) return "its bond is not there";
      const from = standFrom(d)!;
      if (env.now + 2 * 60_000 >= from) return "the arbiter's time is nearly up";
      return from + 1000 + TTL - env.now > env.horizonMs ? "the moment anyone may let it stand is beyond the chain's forecast horizon" : null;
    },
    // The honest twin lets it stand from the moment DG3 allows; the attack, from now.
    honest: (env, t) => standParts(env.ctx, env.dispute!, { market: t.market, bond: t.bonds[0]!, now: standFrom(t.market.datum)! + 1000, ttlMs: TTL }),
    attack(env, t, ok) {
      const d = t.market.datum;
      if (d.status.kind !== "Disputed") throw new Error("not disputed");
      return { ...ok, window: { from: env.now - 60_000, until: Math.min(env.now + TTL, d.status.decideBy - 1) } };
    },
  },
];

/**
 * What `attack` changed in `honest`: the labels of the parts it replaced,
 * dropped or added (without a `:<ref>` suffix), and "window" when the
 * validity interval moved. Sorted.
 */
export function mutationOf(honest: Action, attack: Action): string[] {
  const h = flat(honest);
  const x = flat(attack);
  const changed = [...h.filter((p) => !x.includes(p)), ...x.filter((p) => !h.includes(p))];
  const names = new Set(changed.map((p) => (p.label ?? "(unlabelled)").replace(/:.*$/, "")));
  const w = (a: Action) => JSON.stringify(a.window ?? {});
  if (w(honest) !== w(attack)) names.add("window");
  return [...names].sort();
}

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

/** The current epoch's protocol parameters (Koios reads epoch 0 as epoch 0, so none is named). */
export function currentParams(provider: IFetcher): Promise<Protocol> {
  return (provider.fetchProtocolParameters as (epoch?: number) => Promise<Protocol>).call(provider);
}

/** Build an action paid by the made-up attacker, every script's budget stated, without evaluating its scripts. */
export async function buildForEvaluation(
  provider: IFetcher,
  network: "preprod" | "preview" | "mainnet",
  env: AttackEnv,
  action: Action,
  params?: Protocol,
): Promise<BuiltAttack> {
  const p = params ?? (await currentParams(provider));
  const builder = new TxBuilder({ network, provider, evaluator: statedBudgets({ mem: Number(p.maxTxExMem), steps: Number(p.maxTxExSteps) }) });
  const funds = attackerFunds(env.attacker, env.ctx);
  const built = await builder.build(compose(action), {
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

/** An attack against a market and its honest twin, both built, and what the attack changed in the twin. */
export type BuiltPair = { attack: BuiltAttack; control: BuiltAttack; changed: string[] };

/**
 * Build an attack against a market and its honest twin (the control), without
 * evaluating their scripts. Throws when the attack changes anything in the
 * twin beyond what it declares (`LiveAttack.changes`).
 */
export async function buildAttack(
  provider: IFetcher,
  network: "preprod" | "preview" | "mainnet",
  env: AttackEnv,
  t: AttackTarget,
  a: LiveAttack,
  params?: Protocol,
): Promise<BuiltPair> {
  const honest = a.honest(env, t);
  const attack = a.attack(env, t, honest);
  const changed = mutationOf(honest, attack);
  if (changed.join("|") !== [...a.changes].sort().join("|")) {
    throw new Error(`${a.key} changes ${changed.join(", ") || "nothing"} in its honest twin, not ${a.changes.join(", ")}`);
  }
  const p = params ?? (await currentParams(provider));
  return {
    control: await buildForEvaluation(provider, network, env, honest, p),
    attack: await buildForEvaluation(provider, network, env, attack, p),
    changed,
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

/** Why a verdict is inconclusive when the evaluator refused the transaction but named no script (Demeter's Ogmios v5 answer). */
export const NO_SCRIPT_NAMED = "the evaluator refused the transaction without naming a script";

/**
 * Ask `primary`; when it refuses without naming a script, ask `detail` for the
 * same transaction, and keep `primary`'s answer if `detail` cannot judge it either.
 */
export function withDetail(primary: AttackEvaluator, detail: AttackEvaluator): AttackEvaluator {
  return async (tx, additional) => {
    const v = await primary(tx, additional);
    if (v.kind !== "inconclusive" || v.reason !== NO_SCRIPT_NAMED) return v;
    const d = await detail(tx, additional).catch((): ScriptVerdict => v);
    return d.kind === "inconclusive" ? v : d;
  };
}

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
      return { kind: "inconclusive", reason: NO_SCRIPT_NAMED };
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

/** The honest twin of an attack, as an evaluator judged it. */
export type ControlResult = { verdict: ScriptVerdict; refusedBy: string[]; txHash: string };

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
  /** The honest twin, evaluated before the attack in the same state. */
  control?: ControlResult;
  /** What the attack changed in its twin (`mutationOf`). */
  changed?: string[];
  /** The attack's verdict; inconclusive when its twin was not accepted. */
  verdict?: ScriptVerdict;
  /** The scripts that refused it, named as the report names them. */
  refusedBy: string[];
  /**
   * Its honest twin was accepted, and the attack was refused by exactly the
   * scripts the report recorded: no other, none missing.
   */
  matches: boolean;
  txHash?: string;
};

/** The same scripts, in any order. */
export const sameScripts = (a: readonly string[], b: readonly string[]): boolean => [...new Set(a)].sort().join("|") === [...new Set(b)].sort().join("|");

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

/** Ask an evaluator; a failure of the evaluator itself is an inconclusive verdict. */
async function judged(evaluate: AttackEvaluator, built: BuiltAttack): Promise<ScriptVerdict> {
  try {
    return await evaluate(built.tx, built.additional);
  } catch (e) {
    return { kind: "inconclusive", reason: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Run one attack against one market: skip it when it does not apply, else
 * build it and its honest twin, and ask `evaluate` about the twin before the attack. Only
 * when the twin is accepted is the attack evaluated: its refusal then comes
 * from what it changed. Never throws: a failure is in the result.
 */
export async function runAttack(
  provider: IFetcher,
  network: "preprod" | "preview" | "mainnet",
  env: AttackEnv,
  t: AttackTarget,
  a: LiveAttack,
  evaluate: AttackEvaluator,
  params?: Protocol,
): Promise<AttackResult> {
  const base = { key: a.key, id: a.id, rules: a.rules, title: a.title, marketId: t.market.datum.marketId, report: a.report, expected: a.expected, refusedBy: [], matches: false };
  const skipped = a.skip(env, t);
  if (skipped) return { ...base, skipped };
  let pair: BuiltPair;
  try {
    pair = await buildAttack(provider, network, env, t, a, params);
  } catch (e) {
    return { ...base, error: e instanceof Error ? e.message : String(e) };
  }
  const c = await judged(evaluate, pair.control);
  const control: ControlResult = { verdict: c, refusedBy: refusedBy(pair.control, c), txHash: pair.control.txHash };
  const known = { ...base, control, changed: pair.changed, txHash: pair.attack.txHash };
  if (c.kind === "refused") {
    return { ...known, verdict: { kind: "inconclusive", reason: `its honest twin was refused too, by ${control.refusedBy.join(", ")}, so the refusal would not show the attacked rule` } };
  }
  if (c.kind === "inconclusive") return { ...known, verdict: { kind: "inconclusive", reason: `its honest twin could not be judged: ${c.reason}` } };
  const verdict = await judged(evaluate, pair.attack);
  const by = refusedBy(pair.attack, verdict);
  return { ...known, verdict, refusedBy: by, matches: verdict.kind === "refused" && sameScripts(by, a.expected) };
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
  // Read once for the whole run, not once per attack.
  let params: Protocol | undefined;
  const run = async (t: AttackTarget, a: LiveAttack) => {
    if (a.skip(env, t) === null) params ??= await currentParams(p.provider);
    return runAttack(p.provider, p.network, env, t, a, p.evaluate, params);
  };
  const out: AttackResult[] = [];
  for (const a of p.attacks ?? LIVE_ATTACKS) {
    if (p.onePerAttack || a.once) {
      const t = targets.find((x) => a.skip(env, x) === null) ?? targets[0];
      if (t) out.push(await run(t, a));
      continue;
    }
    for (const t of targets) out.push(await run(t, a));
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
  /** The honest twin, evaluated before the attack in the same state: accepted, for the attack's verdict to count. */
  control?: { verdict: ScriptVerdict["kind"]; refusedBy: string[]; reason?: string; txHash: string };
  /** What the attack changed in its honest twin. */
  changed?: string[];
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
    ...(r.control
      ? {
          control: {
            verdict: r.control.verdict.kind,
            refusedBy: r.control.refusedBy,
            ...(r.control.verdict.kind === "inconclusive" ? { reason: r.control.verdict.reason } : {}),
            txHash: r.control.txHash,
          },
        }
      : {}),
    ...(r.changed ? { changed: r.changed } : {}),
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
  const recorded = r.control?.verdict === "accepted" ? " (as recorded; its honest twin was accepted)" : " (as recorded)";
  const note = r.verdict === "inconclusive" ? `: ${r.reason ?? ""}` : r.matches ? recorded : r.verdict === "refused" ? ` (recorded: ${r.recorded.join(", ")})` : "";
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
