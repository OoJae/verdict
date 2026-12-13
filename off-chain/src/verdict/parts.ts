// Transaction parts for every Verdict action.
//
// Each builder returns `{ parts, window }`: Mesh `TxBuilder` parts plus the
// validity window the action needs. `compose(...)` merges actions into one
// parts list with exactly ONE validity part (latest `from`, earliest `until`),
// so composing never trips DUPLICATE_PART. Validity parts that library
// builders emit themselves (Settings propose/apply) are lifted into the window.
//
// Builders are pure: the caller passes the UTxOs and the chain time ("now",
// the tip's time, never the local clock). Readers in ./readers.ts find them.
//
// Redeemer indices (`out_ix`) are never computed by hand: they come from
// `RedeemerContext.output(label)` once Mesh has fixed the transaction order.

import {
  certificate,
  type Data,
  guard,
  mConStr0,
  minCoin,
  mint,
  type NativeScript,
  output,
  type OutputPart,
  type PartEntry,
  type PlutusScriptInput,
  referenceInput,
  spend,
  type TxPart,
  type UTxO,
  validity,
  withdrawal,
} from "@meshsdk/core";
import {
  applyParts,
  launchParts,
  proposeParts,
  registerWithdrawalScript,
  type ScriptAuthorizer,
  slotStart,
  walletConfigToData,
  nftNameFromRef,
} from "@contracts-library/meshjs";

import {
  accountRedeemerToData,
  curveDatumToData,
  curveRedeemerToData,
  decodeMarketSettingsDatum,
  marketConfigToData,
  marketDatumToData,
  orderDatumToData,
  orderRedeemerToData,
  outcomeMintToData,
  outcomeSpendToData,
  plutusAddressFromBech32,
  plutusAddressToBech32,
  poolDatumToData,
  sameAssetClass,
  sameCredential,
  tagToData,
} from "./codec.js";
import {
  askFor,
  asOrder,
  assetUnit,
  canonical,
  classifyOrder,
  collateralUnit,
  effective,
  fee,
  inMarket,
  type MarketUtxo,
  MAX_CREATOR_SHARE_BPS,
  offerFor,
  type OrderUtxo,
  payoutOf,
  type PoolUtxo,
  quantityOf,
  quoteMint,
  rankOrders,
  type Rational,
  samePoolDatum,
  saneSnapshot,
  type Side,
  sweepSplit,
} from "./readers.js";
import { asCurve, curveAccepts, curveBuy, curveOf, curveSell, type CurveUtxo, MAX_CURVE_FEE_BPS } from "./curve.js";
import { hasBundledBlueprint, noName, TUSD_NAME, type VerdictScripts, WADA_POLICY, wrappedAdaScript, yesName } from "./scripts.js";
import type {
  AssetClass,
  Credential,
  CurveDatum,
  MarketConfig,
  MarketDatum,
  MarketSettingsDatum,
  OrderDatum,
  Outcome,
  OutRef,
  PlutusAddress,
  Resolver,
  WalletConfig,
} from "./types.js";

// ------------------------------------------------------------------ context

/** Slot clock of the builder's network (a Mesh `TxBuilder` is one). */
export type Clock = { slotAt(time: number): number; timeAt(slot: number): number };

/** Reference-script UTxOs, by script, published at deploy. Absent ones are attached inline. */
export type ScriptRefs = Partial<Record<"outcome" | "pool" | "sm" | "committee" | "testUsd" | "order" | "curve" | "wrappedAda", UTxO>>;

export type VerdictContext = {
  scripts: VerdictScripts;
  /** The network's slot clock: datum fields written from `hi` must be slot-exact. */
  clock: Clock;
  refs?: ScriptRefs;
  /** Lovelace per output byte (protocol parameter); default DEFAULT_COINS_PER_UTXO_SIZE. */
  coinsPerUtxoSize?: number;
};

/** The validity window an action needs. `fixedUntil`: a datum depends on the exact upper bound. */
export type Window = { from?: number; until?: number; fixedUntil?: boolean };

export type Action = { parts: PartEntry[]; window: Window };

/** Lovelace locked with a market beacon: headroom over min-coin for every status. */
export const DEFAULT_MARKET_LOVELACE = 3_000_000n;

/** Default validity length of an action, from the chain tip. */
export const DEFAULT_TTL_MS = 10 * 60_000;

/** `validFrom` sits this far behind the tip so a lagging node still accepts it */
export const FROM_SLACK_MS = 60_000;

const UNIT: Data = mConStr0([]);

function src(ctx: VerdictContext, name: keyof ScriptRefs & keyof VerdictScripts): PlutusScriptInput {
  const ref = ctx.refs?.[name];
  if (ref) return { reference: ref };
  return (ctx.scripts[name] as { script: PlutusScriptInput }).script;
}

const net = (ctx: VerdictContext) => ctx.scripts.params.networkId;

// ------------------------------------------------------------------ compose

function flatten(entries: readonly PartEntry[], out: TxPart[] = []): TxPart[] {
  for (const e of entries) {
    if (e === false || e === null || e === undefined) continue;
    if (Array.isArray(e)) flatten(e, out);
    else out.push(e as TxPart);
  }
  return out;
}

/**
 * Merge actions into one parts list with a single validity part: the latest
 * `from` and the earliest `until`. A window marked `fixedUntil` (a datum was
 * written from that exact upper bound) may not be narrowed by another action.
 */
export function compose(...actions: Action[]): TxPart[] {
  let from: number | undefined;
  let until: number | undefined;
  let fixed: number | undefined;
  const parts: TxPart[] = [];
  const bound = (f?: number, u?: number) => {
    if (f !== undefined) from = from === undefined ? f : Math.max(from, f);
    if (u !== undefined) until = until === undefined ? u : Math.min(until, u);
  };
  for (const a of actions) {
    bound(a.window.from, a.window.until);
    if (a.window.fixedUntil && a.window.until !== undefined) {
      if (fixed !== undefined && fixed !== a.window.until) {
        throw new Error("compose: two actions fix different upper bounds");
      }
      fixed = a.window.until;
    }
    for (const p of flatten(a.parts)) {
      if (p.kind === "validity") {
        // Lifted out of library parts; converted again below.
        const v = p as { from?: number; until?: number };
        bound(v.from, v.until);
        continue;
      }
      parts.push(p);
    }
  }
  if (fixed !== undefined && until !== fixed) {
    throw new Error(`compose: an action narrows the fixed upper bound ${fixed} to ${until}`);
  }
  if (from !== undefined && until !== undefined && from >= until) {
    throw new Error(`compose: empty validity window [${from}, ${until})`);
  }
  if (from !== undefined || until !== undefined) parts.push(validity({ from, until }));
  return parts;
}

// ------------------------------------------------------------------ windows

export function lowerBound(now: number, min?: number): number {
  const from = Math.max(now - FROM_SLACK_MS, min ?? Number.MIN_SAFE_INTEGER);
  if (from > now) {
    throw new Error(`Not valid yet: needs a lower bound of ${new Date(from).toISOString()}`);
  }
  return from;
}

/** A slot-exact upper bound at most `max`, so the script's `hi` equals it. */
export function upperBound(ctx: VerdictContext, now: number, ttlMs: number, max?: number): number {
  const until = slotStart(ctx.clock, Math.min(now + ttlMs, max ?? Number.MAX_SAFE_INTEGER));
  if (until <= now) {
    throw new Error(`Window closed: the upper bound ${new Date(until).toISOString()} has passed`);
  }
  return until;
}

// ------------------------------------------------------------------ authorization

/**
 * How a credential authorizes an action:
 * - `key`: a required signer;
 * - `native`: a native script's withdrawal (amount "all") plus the
 *   keys that will sign it, listed as required signers so the fee counts them;
 * - `committee`: committeeAuth (S_C reference input, M signers, committee withdrawal);
 * - `parts`: anything else, supplied by the caller.
 */
export type AuthSpec =
  | { kind: "key"; keyHash: string }
  | { kind: "native"; script: NativeScript; signers: string[]; amount?: bigint | "all" }
  | { kind: "committee"; scUtxo: UTxO; signers: string[]; amount?: bigint | "all" }
  | { kind: "parts"; parts: PartEntry[] };

export function authParts(ctx: VerdictContext, spec: AuthSpec): PartEntry[] {
  switch (spec.kind) {
    case "key":
      return [guard.pubKey({ keyHash: spec.keyHash })];
    case "native":
      return [
        ...spec.signers.map((keyHash) => guard.pubKey({ keyHash })),
        withdrawal.native({ script: spec.script, amount: spec.amount ?? "all" }),
      ];
    case "committee":
      return committeeAuth(ctx, spec.scUtxo, spec.signers, spec.amount).parts;
    case "parts":
      return spec.parts;
  }
}

/**
 * Authorize as `Script(committee)` for a contracts-library
 * builder called with `authorizer`. Reads S_C, adds the signers and runs the
 * committee's withdraw-0.
 */
export function committeeAuth(
  ctx: VerdictContext,
  scUtxo: UTxO,
  signers: string[],
  amount: bigint | "all" = "all",
): { authorizer: ScriptAuthorizer; parts: PartEntry[] } {
  return {
    authorizer: { manual: true },
    parts: [
      referenceInput({ utxo: scUtxo }),
      ...signers.map((keyHash) => guard.pubKey({ keyHash })),
      withdrawal.plutus({ script: src(ctx, "committee"), redeemer: { data: UNIT }, amount }),
    ],
  };
}

/** The guardian G_ns as a native-script withdrawal plus its signers. */
export function guardianAuth(ctx: VerdictContext, signers: string[]): AuthSpec {
  return { kind: "native", script: ctx.scripts.gNs.script, signers };
}

/** The S_C admin A_ns as a native-script withdrawal plus its signers. */
export function adminAuth(ctx: VerdictContext, signers: string[]): AuthSpec {
  return { kind: "native", script: ctx.scripts.aNs.script, signers };
}

/** The pool accountant: a withdrawal of the pool reward credential with `Account([m])` */
export function accountantParts(
  ctx: VerdictContext,
  marketId: string,
  amount: bigint | "all" = "all",
): PartEntry[] {
  return [
    withdrawal.plutus({
      script: src(ctx, "pool"),
      redeemer: { data: accountRedeemerToData({ markets: [marketId] }) },
      amount,
      label: "accountant",
    }),
  ];
}

// ------------------------------------------------------------------ faucet

/** Mint tUSD (preprod/devnet test collateral) to the payer's change, or to `to`. */
export function faucetParts(ctx: VerdictContext, p: { amount: bigint; to?: string }): Action {
  return {
    parts: [
      mint.plutus({
        script: src(ctx, "testUsd"),
        redeemer: { data: UNIT },
        assets: { [TUSD_NAME]: p.amount },
        label: "faucet",
      }),
      p.to !== undefined && output({ address: p.to, value: { [ctx.scripts.testUsd.unit]: p.amount } }),
    ],
    window: {},
  };
}

// ------------------------------------------------------------------ create

export type MarketTerms = {
  questionHash: string;
  collateral: AssetClass;
  unit: bigint;
  cutoff: number;
  resolveAfter: number;
  resolutionTimeout: number;
  claimDeadline: number;
  resolver: Resolver;
  /** Bech32 address, or its Plutus form. */
  creator: string | PlutusAddress;
};

/**
 * The earliest valid timeline for a market opened at `now` (C8), with the
 * requested durations as lower bounds. `ttlMs` is the create transaction's
 * validity length, since C8 counts from its upper bound.
 */
type TimelineWindows = Pick<MarketConfig, "minTradingWindow" | "minResolutionWindow" | "challengeWindow" | "minClaimWindow">;
type TimelineOptions = { tradingMs?: number; resolutionMs?: number; claimMs?: number; ttlMs?: number };
type Timeline = { cutoff: number; resolveAfter: number; resolutionTimeout: number; claimDeadline: number };

export function marketTimeline(cfg: TimelineWindows, now: number, opts: TimelineOptions = {}): Timeline {
  const hi = now + (opts.ttlMs ?? DEFAULT_TTL_MS);
  const cutoff = hi + Math.max(opts.tradingMs ?? 0, cfg.minTradingWindow);
  const resolveAfter = cutoff;
  const resolutionTimeout = resolveAfter + Math.max(opts.resolutionMs ?? 0, cfg.minResolutionWindow);
  const claimDeadline =
    resolutionTimeout + 2 * cfg.challengeWindow + Math.max(opts.claimMs ?? 0, cfg.minClaimWindow);
  return { cutoff, resolveAfter, resolutionTimeout, claimDeadline };
}

/**
 * The timeline of an ADA/USD market: `marketTimeline`, moved later to the next
 * whole minute, because the question names the minute trading closes at
 * (`adaUsdQuestion(threshold, cutoff)`) and nobody may trade after it.
 */
export function adaUsdTimeline(cfg: TimelineWindows, now: number, opts: TimelineOptions = {}): Timeline {
  const t = marketTimeline(cfg, now, opts);
  const shift = Math.ceil(t.cutoff / 60_000) * 60_000 - t.cutoff;
  return {
    cutoff: t.cutoff + shift,
    resolveAfter: t.resolveAfter + shift,
    resolutionTimeout: t.resolutionTimeout + shift,
    claimDeadline: t.claimDeadline + shift,
  };
}

function resolverCredentials(r: Resolver): Credential[] {
  return r.kind === "single" ? [r.credential] : [r.yes, r.no, r.void];
}

/**
 * CreateMarket: spend `seed`, mint the beacon, lock the market datum at the
 * outcome address, pay the tagged creation fee, read S_M, and collect every
 * resolver key's signature (C11, consent). A script resolver is refused unless
 * it is known (`knownScriptResolvers`) or `allowUnverifiedResolver` is set,
 * since nothing off-chain can tell whether an arbitrary script will ever sign.
 */
export function createMarketParts(
  ctx: VerdictContext,
  p: {
    seed: UTxO;
    settings: { utxo: UTxO; datum: MarketSettingsDatum };
    terms: MarketTerms;
    now: number;
    ttlMs?: number;
    allowUnverifiedResolver?: boolean;
    knownScriptResolvers?: string[];
    /**
     * Lovelace on the market UTxO (default 3 ADA). Continuations keep it, and
     * top it up when the Proposed or Disputed datum (larger than the Open
     * one) needs more, at the proposer's or the guardian's cost.
     */
    marketLovelace?: bigint;
  },
): Action & { marketId: string; datum: MarketDatum } {
  const cfg = p.settings.datum.current;
  const t = p.terms;
  if (cfg.paused) throw new Error("The protocol is paused: no new markets");
  if (!cfg.allowedCollateral.some((c) => c.policy === t.collateral.policy && c.name === t.collateral.name)) {
    throw new Error("Collateral is not in the allowed list");
  }
  if (t.unit < cfg.minUnit || t.unit % 2n !== 0n) {
    throw new Error(`unit must be even and at least ${cfg.minUnit}`);
  }
  const resolvers = resolverCredentials(t.resolver);
  const known = new Set((p.knownScriptResolvers ?? []).map((h) => h.toLowerCase()));
  for (const c of resolvers) {
    if (sameCredential(c, cfg.guardian)) throw new Error("A resolver may not be the guardian");
    if (c.kind === "script" && !known.has(c.hash) && !p.allowUnverifiedResolver) {
      throw new Error(
        `Resolver script ${c.hash} is unverified; pass allowUnverifiedResolver to accept it`,
      );
    }
  }

  const until = upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS, t.cutoff - cfg.minTradingWindow);
  if (t.resolveAfter < t.cutoff) throw new Error("resolve_after must be at or after the cutoff");
  if (t.resolutionTimeout < t.resolveAfter + cfg.minResolutionWindow) {
    throw new Error("resolution_timeout is too early (min_resolution_window)");
  }
  if (t.claimDeadline < t.resolutionTimeout + 2 * cfg.challengeWindow + cfg.minClaimWindow) {
    throw new Error("claim_deadline is too early (2·challenge_window + min_claim_window)");
  }

  const marketId = nftNameFromRef(p.seed.input);
  const datum: MarketDatum = {
    marketId,
    questionHash: t.questionHash.toLowerCase(),
    collateral: t.collateral,
    unit: t.unit,
    cutoff: t.cutoff,
    resolveAfter: t.resolveAfter,
    resolutionTimeout: t.resolutionTimeout,
    challengeWindow: cfg.challengeWindow,
    claimDeadline: t.claimDeadline,
    resolver: t.resolver,
    guardian: cfg.guardian,
    mintFeeBps: cfg.mintFeeBps,
    creatorShareBps: cfg.creatorShareBps,
    feeAddress: cfg.feeAddress,
    creator: typeof t.creator === "string" ? plutusAddressFromBech32(t.creator) : t.creator,
    status: { kind: "Open" },
  };
  const outcome = ctx.scripts.outcome;
  const seedRef = { txHash: p.seed.input.txHash, outputIndex: p.seed.input.outputIndex };
  return {
    marketId,
    datum,
    window: { until },
    parts: [
      spend.pubKey({ utxo: p.seed, label: "seed" }),
      mint.plutus({
        script: src(ctx, "outcome"),
        redeemer: {
          data: (tx) => outcomeMintToData({ kind: "CreateMarket", seed: seedRef, outIx: tx.output("market") }),
        },
        assets: { [marketId]: 1n },
        label: "beacon",
      }),
      output({
        label: "market",
        address: outcome.address,
        value: { lovelace: p.marketLovelace ?? DEFAULT_MARKET_LOVELACE, [outcome.hash + marketId]: 1n },
        datum: { type: "inline", data: marketDatumToData(datum) },
      }),
      cfg.creationFeeLovelace > 0n &&
        output({
          label: "creationFee",
          address: plutusAddressToBech32(cfg.feeAddress, net(ctx)),
          value: { lovelace: cfg.creationFeeLovelace },
          datum: { type: "inline", data: tagToData({ kind: "CreationFee", marketId }) },
        }),
      referenceInput({ utxo: p.settings.utxo, label: "settings" }),
      ...resolvers
        .filter((c) => c.kind === "key")
        .map((c) => guard.pubKey({ keyHash: c.hash, label: "resolverConsent" })),
    ],
  };
}

// ------------------------------------------------------------------ pools

function poolOutput(ctx: VerdictContext, md: MarketDatum, collateral: bigint, lovelace?: bigint): OutputPart {
  return output({
    label: "pool",
    address: ctx.scripts.pool.address,
    value: {
      ...(lovelace !== undefined ? { lovelace } : {}),
      ...(collateral > 0n ? { [collateralUnit(md.collateral)]: collateral } : {}),
    },
    datum: { type: "inline", data: poolDatumToData(canonical(md)) },
  });
}

function spendPool(ctx: VerdictContext, pool: PoolUtxo): PartEntry {
  return spend.plutus({
    utxo: pool.utxo,
    script: src(ctx, "pool"),
    redeemer: { data: UNIT },
    datum: "inline",
    label: "poolIn",
  });
}

/**
 * Pools to spend to pay out `payout`: largest to smallest until covered. The rest
 * goes back to one pool output (none when nothing is left).
 */
export function selectPools(pools: PoolUtxo[], payout: bigint): { spent: PoolUtxo[]; remainder: bigint } {
  const sorted = [...pools].sort((a, b) => (a.collateral === b.collateral ? 0 : a.collateral > b.collateral ? -1 : 1));
  const spent: PoolUtxo[] = [];
  let sum = 0n;
  for (const p of sorted) {
    if (sum >= payout && spent.length > 0) break;
    spent.push(p);
    sum += p.collateral;
  }
  if (sum < payout) throw new Error(`Pools hold ${sum}, short of the ${payout} owed`);
  return { spent, remainder: sum - payout };
}

function positionMint(ctx: VerdictContext, marketId: string, yes: bigint, no: bigint): PartEntry {
  const assets: Record<string, bigint> = {};
  if (yes !== 0n) assets[yesName(marketId)] = yes;
  if (no !== 0n) assets[noName(marketId)] = no;
  if (Object.keys(assets).length === 0) return false;
  // One mint part with both names.
  return mint.plutus({ script: src(ctx, "pool"), redeemer: { data: UNIT }, assets, label: "positions" });
}

type MarketRead = { market: MarketUtxo };

/**
 * Mint `k` complete sets (K1): deposit `k·u + fee` into a canonical pool,
 * topping up an existing one if there is one, else opening a fresh pool. Reads the
 * market and S_M; valid until the cutoff. `lovelaceAdded`: the lovelace the
 * pool output holds beyond what the topped-up pool held (all of it for a
 * fresh pool), paid by the minter.
 */
export function mintSetParts(
  ctx: VerdictContext,
  p: MarketRead & {
    settings: UTxO;
    /** Canonical pools of the market; the earliest listed that holds collateral is topped up. Empty for a fresh pool. */
    pools: PoolUtxo[];
    k: bigint;
    now: number;
    ttlMs?: number;
    accountantAmount?: bigint | "all";
  },
): Action & { lovelaceAdded: bigint } {
  const md = p.market.datum;
  if (p.k <= 0n) throw new Error("k must be positive");
  if (md.status.kind !== "Open") throw new Error("Minting is closed: the market is not Open");
  const until = upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS, md.cutoff);
  const deposit = p.k * md.unit + fee(p.k, md.unit, md.mintFeeBps);
  // Anyone can pay a bare UTxO with the canonical datum to the pool address,
  // holding less lovelace than an output with a token needs: such a pool is
  // never the one topped up.
  const target = p.pools.find((x) => x.collateral > 0n);
  const total = (target?.collateral ?? 0n) + deposit;
  // The pool keeps its lovelace unless the new output needs more: the minimum
  // grows with the collateral's encoding (past 2^32 base units, by 4 bytes).
  const min = minCoin(poolOutput(ctx, md, total), { coinsPerUtxoSize: cpus(ctx) });
  const lovelace = target === undefined ? undefined : target.lovelace >= min ? target.lovelace : min;
  return {
    lovelaceAdded: target === undefined || lovelace === undefined ? min : lovelace - target.lovelace,
    window: { until },
    parts: [
      referenceInput({ utxo: p.market.utxo, label: "market" }),
      referenceInput({ utxo: p.settings, label: "settings" }),
      accountantParts(ctx, md.marketId, p.accountantAmount),
      positionMint(ctx, md.marketId, p.k, p.k),
      target ? spendPool(ctx, target) : false,
      poolOutput(ctx, md, total, lovelace),
    ],
  };
}

/** Spend pools for `payout`, keeping the rest in one pool output. */
function payoutFlow(ctx: VerdictContext, md: MarketDatum, pools: PoolUtxo[], payout: bigint): PartEntry[] {
  const { spent, remainder } = selectPools(pools, payout);
  return [...spent.map((s) => spendPool(ctx, s)), remainder > 0n && poolOutput(ctx, md, remainder)];
}

/** Burn `k` complete sets (K4) for `k·u`, at any time up to the claim deadline. */
export function burnSetParts(
  ctx: VerdictContext,
  p: MarketRead & { pools: PoolUtxo[]; k: bigint; now: number; ttlMs?: number },
): Action {
  const md = p.market.datum;
  const until = upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS, md.claimDeadline);
  return {
    window: { until },
    parts: [
      referenceInput({ utxo: p.market.utxo, label: "market" }),
      accountantParts(ctx, md.marketId),
      positionMint(ctx, md.marketId, -p.k, -p.k),
      payoutFlow(ctx, md, p.pools, p.k * md.unit),
    ],
  };
}

/**
 * The lower bound a redeem needs for its payout to be fixed (null: none),
 * and the effective resolution a transaction with that bound sees.
 */
export function redeemLowerBound(md: MarketDatum): number | null {
  switch (md.status.kind) {
    case "Open":
      return md.resolutionTimeout + 1;
    case "Proposed":
      return md.status.finalizeAfter;
    case "Disputed":
      return md.status.decideBy;
    case "Decided":
      return null;
  }
}

/**
 * Redeem `yes` YES and `no` NO (K5-K8) once the outcome is fixed (or the
 * market timed out), paying `payoutOf(...)` out of canonical pools.
 */
export function redeemParts(
  ctx: VerdictContext,
  p: MarketRead & { pools: PoolUtxo[]; yes: bigint; no: bigint; now: number; ttlMs?: number },
): Action & { payout: bigint } {
  const md = p.market.datum;
  const min = redeemLowerBound(md);
  const from = lowerBound(p.now, min ?? undefined);
  const e = effective(md.status, md.resolutionTimeout, from);
  const payout = payoutOf(e, md.unit, p.yes, p.no);
  if (payout === null) throw new Error("The outcome is not final yet: unpaired burns must wait");
  const until = upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS, md.claimDeadline);
  return {
    payout,
    window: { from, until },
    parts: [
      referenceInput({ utxo: p.market.utxo, label: "market" }),
      accountantParts(ctx, md.marketId),
      positionMint(ctx, md.marketId, -p.yes, -p.no),
      payout > 0n ? payoutFlow(ctx, md, p.pools, payout) : false,
    ],
  };
}

/**
 * Pure burn (K17): destroy positions without touching any pool. Accepted at
 * any time, even after Retire. Pays nothing.
 */
export function pureBurnParts(
  ctx: VerdictContext,
  p: { marketId: string; yes: bigint; no: bigint },
): Action {
  if (p.yes < 0n || p.no < 0n || p.yes + p.no === 0n) throw new Error("Burn a positive amount");
  return {
    window: {},
    parts: [accountantParts(ctx, p.marketId), positionMint(ctx, p.marketId, -p.yes, -p.no)],
  };
}

/** Merge (K10): spend two or more canonical pools into one; strictly fewer pools. */
export function mergePoolsParts(
  ctx: VerdictContext,
  p: MarketRead & { pools: PoolUtxo[]; now: number; ttlMs?: number },
): Action {
  const md = p.market.datum;
  if (p.pools.length < 2) throw new Error("A merge needs at least two pools");
  const until = upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS, md.claimDeadline);
  const total = p.pools.reduce((s, x) => s + x.collateral, 0n);
  return {
    window: { until },
    parts: [
      referenceInput({ utxo: p.market.utxo, label: "market" }),
      accountantParts(ctx, md.marketId),
      ...p.pools.map((x) => spendPool(ctx, x)),
      poolOutput(ctx, md, total),
    ],
  };
}

/**
 * Sweep (K13, S1-S5): after the claim deadline, split what is left in the
 * market's pools by the PoolDatum snapshot into tagged protocol and creator
 * outputs. A zero share needs no output. No beacon or Settings read.
 */
export function sweepParts(
  ctx: VerdictContext,
  p: { pools: PoolUtxo[]; now: number; burn?: { yes: bigint; no: bigint } },
): Action & { protocol: bigint; creator: bigint } {
  const [head] = p.pools;
  if (!head) throw new Error("Nothing to sweep");
  const d = head.datum;
  // SWEEP takes its split from the pools' own snapshot, and anyone can pay a
  // pool-address UTxO with any datum. Refuse a snapshot that would make the
  // sweeper's wallet top up the payout.
  if (!saneSnapshot(d)) {
    throw new Error(`Refusing to sweep: creator share ${d.creatorShareBps} bps is outside 0..${MAX_CREATOR_SHARE_BPS}`);
  }
  if (!p.pools.every((x) => samePoolDatum(x.datum, d))) throw new Error("Refusing to sweep: the pools carry different snapshots");
  const from = lowerBound(p.now, d.claimDeadline + 1);
  const residual = p.pools.reduce((s, x) => s + x.collateral, 0n);
  const { protocol, creator } = sweepSplit(residual, d.creatorShareBps);
  if (protocol < 0n || creator < 0n || protocol + creator !== residual) {
    throw new Error(`Refusing to sweep: split ${protocol}/${creator} does not fit the residual ${residual}`);
  }
  const unit = collateralUnit(d.collateral);
  const m = d.marketId;
  return {
    protocol,
    creator,
    window: { from },
    parts: [
      accountantParts(ctx, m),
      p.burn ? positionMint(ctx, m, -p.burn.yes, -p.burn.no) : false,
      ...p.pools.map((x) => spendPool(ctx, x)),
      protocol > 0n &&
        output({
          label: "sweepProtocol",
          address: plutusAddressToBech32(d.feeAddress, net(ctx)),
          value: { [unit]: protocol },
          datum: { type: "inline", data: tagToData({ kind: "SweepTag", marketId: m, role: "Protocol" }) },
        }),
      creator > 0n &&
        output({
          label: "sweepCreator",
          address: plutusAddressToBech32(d.creator, net(ctx)),
          value: { [unit]: creator },
          datum: { type: "inline", data: tagToData({ kind: "SweepTag", marketId: m, role: "Creator" }) },
        }),
    ],
  };
}

// ------------------------------------------------------------------ resolution

function continuation(
  ctx: VerdictContext,
  market: MarketUtxo,
  redeemer: (outIx: number) => Data,
  next: MarketDatum,
): PartEntry[] {
  // One label per market, so two status changes compose into one transaction
  // and each redeemer points at its own continuation.
  const nextLabel = `marketNext:${next.marketId}`;
  const address = market.utxo.output.address;
  const value: Record<string, bigint> = {};
  for (const a of market.utxo.output.amount) {
    if (a.unit !== "lovelace") value[a.unit] = (value[a.unit] ?? 0n) + BigInt(a.quantity);
  }
  const datum = { type: "inline" as const, data: marketDatumToData(next) };
  // The Proposed and Disputed datums are larger than the Open one, so a market
  // created with less than DEFAULT_MARKET_LOVELACE can be short of the next
  // output's minimum: top it up (the outcome validator takes more lovelace,
  // never less).
  const own = quantityOf(market.utxo, "lovelace");
  const min = minCoin(output({ address, value, datum }), { coinsPerUtxoSize: cpus(ctx) });
  return [
    spend.plutus({
      utxo: market.utxo,
      script: src(ctx, "outcome"),
      redeemer: { data: (tx) => redeemer(tx.output(nextLabel)) },
      datum: "inline",
      label: "market",
    }),
    output({ label: nextLabel, address, value: { ...value, lovelace: own >= min ? own : min }, datum }),
  ];
}

/**
 * ProposeResolution (PR1-PR4): valid from `resolve_after`, until at most
 * `resolution_timeout`. Writes `finalize_after = hi + challenge_window`, so
 * the upper bound is fixed.
 */
export function proposeResolutionParts(
  ctx: VerdictContext,
  p: { market: MarketUtxo; outcome: Outcome; auth: AuthSpec; now: number; ttlMs?: number },
): Action & { finalizeAfter: number } {
  const md = p.market.datum;
  if (md.status.kind !== "Open") throw new Error("Only an Open market can be proposed");
  const from = lowerBound(p.now, md.resolveAfter);
  const until = upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS, md.resolutionTimeout);
  const finalizeAfter = until + md.challengeWindow;
  const next: MarketDatum = { ...md, status: { kind: "Proposed", outcome: p.outcome, finalizeAfter } };
  return {
    finalizeAfter,
    window: { from, until, fixedUntil: true },
    parts: [
      continuation(ctx, p.market, (outIx) => outcomeSpendToData({ kind: "ProposeResolution", outcome: p.outcome, outIx }), next),
      authParts(ctx, p.auth),
    ],
  };
}

/** Veto (VT1-VT3) by the guardian before `finalize_after`: Disputed until `hi + challenge_window`. */
export function vetoParts(
  ctx: VerdictContext,
  p: { market: MarketUtxo; auth: AuthSpec; now: number; ttlMs?: number },
): Action & { decideBy: number } {
  const md = p.market.datum;
  if (md.status.kind !== "Proposed") throw new Error("Only a Proposed market can be vetoed");
  const until = upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS, md.status.finalizeAfter - 1);
  const decideBy = until + md.challengeWindow;
  const next: MarketDatum = {
    ...md,
    status: { kind: "Disputed", proposed: md.status.outcome, decideBy },
  };
  return {
    decideBy,
    window: { until, fixedUntil: true },
    parts: [
      continuation(ctx, p.market, (outIx) => outcomeSpendToData({ kind: "Veto", outIx }), next),
      authParts(ctx, p.auth),
    ],
  };
}

/** Arbitrate (AR1-AR3) by the guardian before `decide_by`: Decided(outcome). */
export function arbitrateParts(
  ctx: VerdictContext,
  p: { market: MarketUtxo; outcome: Outcome; auth: AuthSpec; now: number; ttlMs?: number },
): Action {
  const md = p.market.datum;
  if (md.status.kind !== "Disputed") throw new Error("Only a Disputed market can be arbitrated");
  const until = upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS, md.status.decideBy - 1);
  const next: MarketDatum = { ...md, status: { kind: "Decided", outcome: p.outcome } };
  return {
    window: { until },
    parts: [
      continuation(ctx, p.market, (outIx) => outcomeSpendToData({ kind: "Arbitrate", outcome: p.outcome, outIx }), next),
      authParts(ctx, p.auth),
    ],
  };
}

/** Retire (RT1-RT3): after the claim deadline the creator burns the beacon and frees its lovelace. */
export function retireParts(
  ctx: VerdictContext,
  p: { market: MarketUtxo; auth: AuthSpec; now: number },
): Action {
  const md = p.market.datum;
  const from = lowerBound(p.now, md.claimDeadline + 1);
  return {
    window: { from },
    parts: [
      spend.plutus({
        utxo: p.market.utxo,
        script: src(ctx, "outcome"),
        redeemer: { data: outcomeSpendToData({ kind: "Retire" }) },
        datum: "inline",
        label: "market",
      }),
      mint.plutus({
        script: src(ctx, "outcome"),
        redeemer: { data: outcomeMintToData({ kind: "RetireBeacon" }) },
        assets: { [md.marketId]: -1n },
        label: "beacon",
      }),
      authParts(ctx, p.auth),
    ],
  };
}

/** The creator's key, as the AuthSpec Retire needs (key-addressed creators). */
export function creatorAuth(md: MarketDatum): AuthSpec {
  if (md.creator.payment.kind !== "key") {
    throw new Error("The creator is a script: authorize it with AuthSpec 'parts'");
  }
  return { kind: "key", keyHash: md.creator.payment.hash };
}

// ------------------------------------------------------------------ the L1 venue (order)

/** Lovelace per output byte; the same on every Cardano network today. */
export const DEFAULT_COINS_PER_UTXO_SIZE = 4310;

/** The largest token quantity an output can hold: sizes a continuation's worst case. */
const MAX_QUANTITY = 2n ** 63n - 1n;

const cpus = (ctx: VerdictContext) => ctx.coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE;

const refOf = (u: UTxO): OutRef => ({ txHash: u.input.txHash, outputIndex: u.input.outputIndex });

/** Label of an order's spend part (its redeemer, in failures). */
export const orderLabel = (u: UTxO) => `order:${u.input.txHash}#${u.input.outputIndex}`;

/** Label of the continuation output a Fill of this order pays into. */
export const orderNextLabel = (u: UTxO) => `orderNext:${u.input.txHash}#${u.input.outputIndex}`;

const lowerAsset = (a: AssetClass): AssetClass => ({ policy: a.policy.toLowerCase(), name: a.name.toLowerCase() });

function checkAssets(offer: AssetClass, ask: AssetClass): void {
  for (const a of [offer, ask]) {
    if (a.policy === "") throw new Error("Both assets must be native tokens: lovelace can be neither offered nor asked");
    if (!/^[0-9a-f]{56}$/.test(a.policy) || !/^([0-9a-f]{2}){0,32}$/.test(a.name)) {
      throw new Error(`Not an asset class: ${a.policy}.${a.name}`);
    }
  }
  if (sameAssetClass(offer, ask)) throw new Error("The offered and the asked asset must differ");
}

/**
 * Script owners this build knows may not own an order, by hash, with why.
 * Whoever can satisfy the owner can cancel the order and take its offer and
 * proceeds (F6), so a script anyone can satisfy is refused: the pool (K17),
 * and the scripts that resolve or guard the order's market. An attestor
 * group, a DAO's effects and an open-dispute guardian answer to whoever
 * submits an attestation, ends a poll or posts a bond. The committee and the
 * deployment's native multisigs are left out: they need their members'
 * signatures. Scripts with no withdraw handler are refused too: such an
 * order could never be cancelled. `openScripts` adds instances the caller
 * knows of that the market does not name, such as when_verdict grants.
 */
export function refusedOrderOwners(
  ctx: VerdictContext,
  p: { market?: MarketDatum; openScripts?: readonly string[] } = {},
): Map<string, string> {
  const s = ctx.scripts;
  const never = "it has no withdraw handler, so it could never cancel";
  const refused = new Map<string, string>([
    [s.pool.hash, "The pool script may not own an order: anyone can satisfy it (K17)"],
    [s.order.hash, `The order script may not own an order: ${never}`],
    [s.outcome.hash, `The outcome script may not own an order: ${never}`],
    [s.sm.hash, `S_M may not own an order: ${never}`],
    [s.sc.hash, `S_C may not own an order: ${never}`],
    [s.testUsd.hash, `The test_usd policy may not own an order: ${never}`],
    [s.referenceVault.hash, `reference_vault may not own an order: it always fails, so the order could never cancel`],
    [WADA_POLICY, `The wrapped_ada script may not own an order: ${never}`],
  ]);
  // The curve's hash needs its compiled code; with no blueprint bundled the app still builds orders.
  if (hasBundledBlueprint()) refused.set(curveOf(s).hash, `The curve script may not own an order: ${never}`);
  const signed = new Set([s.committee.hash, s.aNs.hash, s.gNs.hash]);
  // Keys are lowercase, as checkOrderOwner looks them up: a hand-built datum may spell a hash in capitals.
  const role = (c: Credential, why: (hash: string) => string) => {
    const hash = c.hash.toLowerCase();
    if (c.kind === "script" && !signed.has(hash) && !refused.has(hash)) refused.set(hash, why(hash));
  };
  if (p.market) {
    for (const c of resolverCredentials(p.market.resolver)) {
      role(c, (h) => `Script ${h} resolves this market and may not own an order on it: whoever drives the resolution (an attestation, a poll's end) can satisfy it`);
    }
    role(p.market.guardian, (h) => `Script ${h} guards this market and may not own an order on it: an open-dispute guardian answers to anyone who posts a bond`);
  }
  for (const h of p.openScripts ?? []) {
    const hash = h.toLowerCase();
    if (!refused.has(hash)) refused.set(hash, `Script ${hash} may not own an order: anyone can satisfy it`);
  }
  return refused;
}

/**
 * The owner check of placeOrderParts. A script this build knows to be open
 * (or never to authorize) is refused outright. Any other script needs
 * `allowScriptOwner`: nothing off-chain can tell who can satisfy it.
 */
function checkOrderOwner(
  ctx: VerdictContext,
  owner: Credential,
  p: { market?: MarketDatum; openScripts?: readonly string[]; allowScriptOwner?: boolean },
): void {
  if (owner.kind !== "script") return;
  const why = refusedOrderOwners(ctx, p).get(owner.hash.toLowerCase());
  if (why) throw new Error(why);
  if (!p.allowScriptOwner) {
    throw new Error(
      `The owner is script ${owner.hash}; pass allowScriptOwner once you know only the intended party can satisfy it`,
    );
  }
}

/**
 * Place a limit order (spec §5, order): `amount` of `offer` for `ask` at
 * `price` (units of `ask` per unit of `offer`). The SDK only places orders it
 * builds itself, since an order without a well-formed datum can be spent by
 * nobody. It refuses lovelace or identical assets, a non-positive price, a
 * `minFill` outside 1..amount, and an owner whose cancel anyone could sign
 * or nobody could (refusedOrderOwners). Any other script owner needs
 * `allowScriptOwner`. An order on a position token needs its market, and
 * expires at the market's cutoff at the latest.
 *
 * The order locks enough lovelace for its fullest continuation (both assets
 * and a chained datum), so a fill never has to top it up.
 */
export function placeOrderParts(
  ctx: VerdictContext,
  p: {
    owner: Credential;
    offer: AssetClass;
    amount: bigint;
    ask: AssetClass;
    price: Rational;
    /** Smallest `offer` amount one fill may take, unless it takes all (default 1). */
    minFill?: bigint;
    /** Last POSIX time (ms) a fill may be valid until; capped at the cutoff for positions. */
    validUntil?: number | null;
    /** The market, when either asset is a position token. */
    market?: MarketDatum;
    now: number;
    /** Lovelace locked with the order (default: the fullest continuation's minimum). */
    lovelace?: bigint;
    label?: string;
    /** Lets a script own the order. Set it only when only the intended party can satisfy that script. */
    allowScriptOwner?: boolean;
    /** Script hashes anyone can satisfy that the market does not name (when_verdict grants, another group); refused as owners. */
    openScripts?: readonly string[];
    /**
     * When an order on a position token expires at the latest: the market's
     * cutoff (default), or its claim deadline for a collect order (CO1),
     * which is meant to be filled after trading closes.
     */
    expiry?: "cutoff" | "claimDeadline";
  },
): Action & { datum: OrderDatum; lovelace: bigint } {
  const s = ctx.scripts;
  const offer = lowerAsset(p.offer);
  const ask = lowerAsset(p.ask);
  checkAssets(offer, ask);
  if (p.price.num <= 0n || p.price.den <= 0n) throw new Error("The price must be positive");
  if (p.amount <= 0n) throw new Error("The amount must be positive");
  const minFill = p.minFill ?? 1n;
  if (minFill < 1n || minFill > p.amount) throw new Error(`min_fill must be within 1..${p.amount}`);
  checkOrderOwner(ctx, p.owner, p);

  let validUntil = p.validUntil ?? null;
  const positions = [offer, ask].filter((a) => a.policy === s.pool.hash);
  if (positions.length > 0) {
    const md = p.market;
    if (!md) throw new Error("An order on a position token needs its market (it expires at the cutoff)");
    for (const a of positions) {
      if (a.name !== yesName(md.marketId) && a.name !== noName(md.marketId)) {
        throw new Error(`${a.name} is not a position token of market ${md.marketId}`);
      }
    }
    const latest = p.expiry === "claimDeadline" ? md.claimDeadline : md.cutoff;
    validUntil = validUntil === null ? latest : Math.min(validUntil, latest);
  }
  if (validUntil !== null && validUntil <= p.now) {
    throw new Error(`The order would expire at ${new Date(validUntil).toISOString()}, which has passed`);
  }

  const datum: OrderDatum = {
    owner: p.owner,
    offer,
    ask,
    priceNum: p.price.num,
    priceDen: p.price.den,
    minFill,
    validUntil,
    prevInput: null,
  };
  const fullest = output({
    address: s.order.address,
    value: { [assetUnit(offer)]: p.amount, [assetUnit(ask)]: MAX_QUANTITY },
    datum: {
      type: "inline",
      data: orderDatumToData({ ...datum, prevInput: { txHash: "ff".repeat(32), outputIndex: 65_535 } }),
    },
  });
  const lovelace = p.lovelace ?? minCoin(fullest, { coinsPerUtxoSize: cpus(ctx) });
  return {
    datum,
    lovelace,
    window: {},
    parts: [
      output({
        label: p.label ?? "order",
        address: s.order.address,
        value: { lovelace, [assetUnit(offer)]: p.amount },
        datum: { type: "inline", data: orderDatumToData(datum) },
      }),
    ],
  };
}

/**
 * Fill (F1-F5): take `take` of the order's offer and pay `give` of its ask
 * (default: the least the price allows, rounded up) into the order's own
 * continuation, whose datum names the spent input. `out_ix` is the
 * continuation's real index, fixed once Mesh has ordered the outputs. The
 * continuation keeps the order's lovelace, topped up to its minimum if needed
 * (`lovelaceAdded`, paid by the filler).
 */
export function fillOrderParts(
  ctx: VerdictContext,
  p: { order: OrderUtxo; take: bigint; give?: bigint; now: number; ttlMs?: number },
): Action & { take: bigint; give: bigint; lovelaceAdded: bigint } {
  const u = p.order.utxo;
  const d = p.order.datum;
  if (u.output.address !== ctx.scripts.order.address) {
    throw new Error(`${orderLabel(u)} is not at this deployment's order address`);
  }
  checkAssets(d.offer, d.ask);
  if (d.priceNum <= 0n || d.priceDen <= 0n) throw new Error(`${orderLabel(u)} has no positive price`);
  const offerUnit = assetUnit(d.offer);
  const askUnit = assetUnit(d.ask);
  const offered = quantityOf(u, offerUnit);
  if (p.take <= 0n || p.take > offered) throw new Error(`Take must be within 1..${offered}`);
  if (p.take < d.minFill && p.take !== offered) {
    throw new Error(`A fill takes at least min_fill ${d.minFill} unless it takes all ${offered} (F4)`);
  }
  const give = p.give ?? askFor(d, p.take);
  if (give * d.priceDen < p.take * d.priceNum) throw new Error("The payment is below the order's price (F3)");

  const window: Window =
    d.validUntil === null ? {} : { until: upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS, d.validUntil) };

  const value: Record<string, bigint> = {};
  for (const a of u.output.amount) {
    if (a.unit !== "lovelace") value[a.unit] = (value[a.unit] ?? 0n) + BigInt(a.quantity);
  }
  value[offerUnit] = (value[offerUnit] ?? 0n) - p.take;
  value[askUnit] = (value[askUnit] ?? 0n) + give;
  for (const k of Object.keys(value)) if (value[k] === 0n) delete value[k];
  const datum = { type: "inline" as const, data: orderDatumToData({ ...d, prevInput: refOf(u) }) };
  const own = quantityOf(u, "lovelace");
  const min = minCoin(output({ address: u.output.address, value, datum }), { coinsPerUtxoSize: cpus(ctx) });
  const lovelace = own >= min ? own : min;
  const next = orderNextLabel(u);
  return {
    take: p.take,
    give,
    lovelaceAdded: lovelace - own,
    window,
    parts: [
      spend.plutus({
        utxo: u,
        script: src(ctx, "order"),
        redeemer: { data: (tx) => orderRedeemerToData({ kind: "Fill", outIx: tx.output(next) }) },
        datum: "inline",
        label: orderLabel(u),
      }),
      output({ label: next, address: u.output.address, value: { ...value, lovelace }, datum }),
    ],
  };
}

/** The owner's key, as the AuthSpec Cancel needs (key-owned orders). */
export function orderAuth(d: OrderDatum): AuthSpec {
  if (d.owner.kind !== "key") throw new Error("The owner is a script: authorize it with AuthSpec 'parts'");
  return { kind: "key", keyHash: d.owner.hash };
}

/**
 * Cancel (F6): the owner takes back one or more orders, remaining offer and
 * proceeds, into the payer's change. Key owners sign (one guard per key);
 * script owners need `auth`.
 */
export function cancelOrderParts(
  ctx: VerdictContext,
  p: { orders: OrderUtxo | OrderUtxo[]; auth?: AuthSpec },
): Action {
  const orders = [p.orders].flat();
  if (orders.length === 0) throw new Error("Nothing to cancel");
  const keys = new Set<string>();
  const auth: PartEntry[] = [];
  if (p.auth) auth.push(authParts(ctx, p.auth));
  else {
    for (const o of orders) {
      const a = orderAuth(o.datum) as { kind: "key"; keyHash: string };
      if (!keys.has(a.keyHash)) auth.push(authParts(ctx, a));
      keys.add(a.keyHash);
    }
  }
  return {
    window: {},
    parts: [
      ...orders.map((o) =>
        spend.plutus({
          utxo: o.utxo,
          script: src(ctx, "order"),
          redeemer: { data: orderRedeemerToData({ kind: "Cancel" }) },
          datum: "inline",
          label: orderLabel(o.utxo),
        }),
      ),
      ...auth,
    ],
  };
}

// ------------------------------------------------------------------ curves (curve)

/** Label of a curve's spend part (its redeemer, in failures). */
export const curveLabel = (u: UTxO) => `curve:${u.input.txHash}#${u.input.outputIndex}`;

/** Label of the continuation output a Trade of this curve pays into. */
export const curveNextLabel = (u: UTxO) => `curveNext:${u.input.txHash}#${u.input.outputIndex}`;

function curveSrc(ctx: VerdictContext): PlutusScriptInput {
  return ctx.refs?.curve ? { reference: ctx.refs.curve } : curveOf(ctx.scripts).script;
}

/**
 * The owner check of a curve: as for an order (refusedOrderOwners), since
 * whoever can satisfy the owner can close the curve and take what it holds.
 */
function checkCurveOwner(
  ctx: VerdictContext,
  owner: Credential,
  p: { market?: MarketDatum; openScripts?: readonly string[]; allowScriptOwner?: boolean },
): void {
  try {
    checkOrderOwner(ctx, owner, p);
  } catch (e) {
    throw new Error(errorOf(e).replace(/an order/g, "a curve").replace(/the order could never cancel/, "the curve could never close"), { cause: e });
  }
}

/** The fullest continuation's minimum lovelace: both positions at their largest and a chained datum. */
function curveMinLovelace(ctx: VerdictContext, d: CurveDatum): bigint {
  const fullest = output({
    address: curveOf(ctx.scripts).address,
    value: { [ctx.scripts.pool.hash + yesName(d.marketId)]: MAX_QUANTITY, [ctx.scripts.pool.hash + noName(d.marketId)]: MAX_QUANTITY },
    datum: { type: "inline", data: curveDatumToData({ ...d, prevInput: { txHash: "ff".repeat(32), outputIndex: 65_535 } }) },
  });
  return minCoin(fullest, { coinsPerUtxoSize: cpus(ctx) });
}

/**
 * Open a curve (spec §5, curve): `yes` YES and `no` NO of an open market at
 * the curve address, with `feeBps` (0 to 1000) on what each trade pays in.
 * The price of YES starts at `no / (yes + no)` of the unit (see
 * openingReserves). It refuses a market past its cutoff, an empty reserve, a
 * fee out of bounds, and an owner anyone or nobody could satisfy (as for
 * orders). The curve locks enough lovelace for its fullest continuation.
 */
export function openCurveParts(
  ctx: VerdictContext,
  p: {
    owner: Credential;
    market: MarketDatum;
    yes: bigint;
    no: bigint;
    feeBps: number;
    now: number;
    lovelace?: bigint;
    label?: string;
    allowScriptOwner?: boolean;
    openScripts?: readonly string[];
  },
): Action & { datum: CurveDatum; lovelace: bigint } {
  const md = p.market;
  if (md.status.kind !== "Open" || p.now >= md.cutoff) throw new Error("Trading is closed: a curve can only be opened before the cutoff");
  if (p.yes <= 0n || p.no <= 0n) throw new Error("A curve needs both YES and NO");
  if (!Number.isInteger(p.feeBps) || p.feeBps < 0 || p.feeBps > MAX_CURVE_FEE_BPS) {
    throw new Error(`The fee must be a whole number of basis points within 0..${MAX_CURVE_FEE_BPS}`);
  }
  checkCurveOwner(ctx, p.owner, { ...p, market: md });
  const datum: CurveDatum = { owner: p.owner, marketId: md.marketId.toLowerCase(), feeBps: p.feeBps, prevInput: null };
  const lovelace = p.lovelace ?? curveMinLovelace(ctx, datum);
  return {
    datum,
    lovelace,
    window: {},
    parts: [
      output({
        label: p.label ?? "curve",
        address: curveOf(ctx.scripts).address,
        value: { lovelace, [ctx.scripts.pool.hash + yesName(md.marketId)]: p.yes, [ctx.scripts.pool.hash + noName(md.marketId)]: p.no },
        datum: { type: "inline", data: curveDatumToData(datum) },
      }),
    ],
  };
}

/**
 * Close (CV1): the owner takes back one or more curves into the payer's
 * change. Key owners sign; script owners need `auth`. To re-price, compose
 * this with openCurveParts in one transaction.
 */
export function closeCurveParts(ctx: VerdictContext, p: { curves: CurveUtxo | CurveUtxo[]; auth?: AuthSpec }): Action {
  const curves = [p.curves].flat();
  if (curves.length === 0) throw new Error("Nothing to close");
  const keys = new Set<string>();
  const auth: PartEntry[] = [];
  if (p.auth) auth.push(authParts(ctx, p.auth));
  else {
    for (const c of curves) {
      if (c.datum.owner.kind !== "key") throw new Error("The owner is a script: authorize it with AuthSpec 'parts'");
      if (!keys.has(c.datum.owner.hash)) auth.push(authParts(ctx, { kind: "key", keyHash: c.datum.owner.hash }));
      keys.add(c.datum.owner.hash);
    }
  }
  return {
    window: {},
    parts: [
      ...curves.map((c) =>
        spend.plutus({
          utxo: c.utxo,
          script: curveSrc(ctx),
          redeemer: { data: curveRedeemerToData({ kind: "Close" }) },
          datum: "inline",
          label: curveLabel(c.utxo),
        }),
      ),
      ...auth,
    ],
  };
}

/**
 * Trade (CV2-CV5): move the curve's reserves to `yes` YES and `no` NO. It
 * reads the market (CV4) and ends by its cutoff; the trader supplies what the
 * curve gains and keeps what it gives up. Refused unless CV5 holds. The
 * continuation keeps the curve's lovelace, topped up to its minimum if needed
 * (`lovelaceAdded`, paid by the trader).
 */
export function curveTradeParts(
  ctx: VerdictContext,
  p: { curve: CurveUtxo; market: MarketUtxo; yes: bigint; no: bigint; now: number; ttlMs?: number },
): Action & { lovelaceAdded: bigint } {
  const c = asCurve(p.curve.utxo, ctx.scripts, p.market.datum.marketId);
  const md = p.market.datum;
  if (!c) throw new Error(`Refusing ${curveLabel(p.curve.utxo)}: it is not a curve of market ${md.marketId} (CR1)`);
  if (md.status.kind !== "Open") throw new Error("Trading is closed: the market is not Open");
  if (!curveAccepts(c.yes, c.no, p.yes, p.no, c.datum.feeBps)) {
    throw new Error(`The curve refuses a move from ${c.yes} YES / ${c.no} NO to ${p.yes} / ${p.no} (CV5)`);
  }
  const until = upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS, md.cutoff);
  const u = c.utxo;
  const value: Record<string, bigint> = {
    [ctx.scripts.pool.hash + yesName(md.marketId)]: p.yes,
    [ctx.scripts.pool.hash + noName(md.marketId)]: p.no,
  };
  const datum = { type: "inline" as const, data: curveDatumToData({ ...c.datum, prevInput: refOf(u) }) };
  const min = minCoin(output({ address: u.output.address, value, datum }), { coinsPerUtxoSize: cpus(ctx) });
  const lovelace = c.lovelace >= min ? c.lovelace : min;
  const next = curveNextLabel(u);
  return {
    lovelaceAdded: lovelace - c.lovelace,
    window: { until },
    parts: [
      referenceInput({ utxo: p.market.utxo, label: "market" }),
      spend.plutus({
        utxo: u,
        script: curveSrc(ctx),
        redeemer: { data: (tx) => curveRedeemerToData({ kind: "Trade", outIx: tx.output(next) }) },
        datum: "inline",
        label: curveLabel(u),
      }),
      output({ label: next, address: u.output.address, value: { ...value, lovelace }, datum }),
    ],
  };
}

/** One order a trade fills: `take` of its offer for `give` of its ask. */
export type Fill = { order: OrderUtxo; take: bigint; give: bigint };

export type TradeRoute = "book" | "mint" | "burn" | "curve";

/**
 * What a `curve` route does with its curve. A buy mints `sets` complete sets,
 * gives the curve the `sets` unwanted tokens (`paid`) and takes `got` of the
 * side bought; a sell gives the curve `paid` of the side sold, takes `got` of
 * the other side and burns `sets` (= `got`) complete sets.
 */
export type CurveTrade = { curve: CurveUtxo; sets: bigint; paid: bigint; got: bigint };

export type TradeQuote = {
  route: TradeRoute;
  side: Side;
  qty: bigint;
  /** Collateral base units paid (buy) or received (sell), net; a mint includes its fee. */
  collateral: bigint;
  /** Lovelace the trade leaves behind: continuation top-ups, a fresh pool's minimum. */
  lovelace: bigint;
  fills: Fill[];
  /** The `curve` route's trade with its curve. */
  curveTrade?: CurveTrade;
};

/** A route that was considered: its quote, or why it cannot be taken. */
export type TradeOption = TradeQuote | { route: TradeRoute; error: string };

/** Collateral base units an ADA is counted at when routes are compared (1 tUSD). */
export const DEFAULT_ADA_PRICE = 1_000_000n;

type Book = Record<Side, { asks: OrderUtxo[]; bids: OrderUtxo[] }>;

/**
 * The market's book from `orders`, each re-read from its UTxO: every order
 * must trade this market's exact YES or NO against its exact collateral
 * (A31b), else it is refused. Orders that can no longer be filled (past
 * valid_until) are left out.
 */
function marketBook(ctx: VerdictContext, md: MarketDatum, orders: OrderUtxo[], now: number): Book {
  const book: Book = { Yes: { asks: [], bids: [] }, No: { asks: [], bids: [] } };
  for (const o of orders) {
    const fresh = asOrder(o.utxo, ctx.scripts, md.collateral);
    const entry = fresh && classifyOrder(fresh.datum, fresh.offered, ctx.scripts, md.collateral);
    if (!fresh || !entry || !inMarket(entry, md.marketId)) {
      throw new Error(
        `Refusing ${orderLabel(o.utxo)}: it does not trade market ${md.marketId}'s exact YES or NO ` +
          "against its exact collateral (a look-alike policy, another market, or not an order)",
      );
    }
    const d = fresh.datum;
    if (d.validUntil !== null && slotStart(ctx.clock, d.validUntil) <= now) continue;
    const ranked = { ...fresh, book: entry };
    (entry.kind === "ask" ? book[entry.side].asks : book[entry.side].bids).push(ranked);
  }
  for (const s of ["Yes", "No"] as const) {
    book[s].asks = rankOrders(book[s].asks, "ask");
    book[s].bids = rankOrders(book[s].bids, "bid");
  }
  return book;
}

/**
 * Take `qty` tokens from asks (best to worst), never more: what each fill takes
 * and pays. An ask above `unit` per token is never taken: a YES or NO token
 * pays out at most `unit`, so no limit (or the lack of one) makes it a buy.
 */
function takeFromAsks(asks: OrderUtxo[], qty: bigint, unit: bigint): { fills: Fill[]; got: bigint; paid: bigint } {
  const fills: Fill[] = [];
  let need = qty;
  let paid = 0n;
  for (const o of asks) {
    if (need === 0n) break;
    const take = need < o.offered ? need : o.offered;
    if (take < o.datum.minFill && take !== o.offered) continue; // F4: too small a part of this order
    const give = askFor(o.datum, take);
    if (give > take * unit) continue;
    fills.push({ order: o, take, give });
    need -= take;
    paid += give;
  }
  return { fills, got: qty - need, paid };
}

/** Sell `qty` tokens into bids (best to worst): what each fill takes (collateral) for the tokens it gets. */
function sellToBids(bids: OrderUtxo[], qty: bigint): { fills: Fill[]; sold: bigint; received: bigint } {
  const fills: Fill[] = [];
  let left = qty;
  let received = 0n;
  for (const o of bids) {
    if (left === 0n) break;
    const d = o.datum;
    // Tokens that buy the whole bid; a fill that takes it all needs no more.
    const whole = askFor(d, o.offered);
    let give = left < whole ? left : whole;
    let take = offerFor(d, give);
    if (take > o.offered) take = o.offered;
    if (take <= 0n || (take < d.minFill && take !== o.offered)) continue;
    if (take === o.offered) give = askFor(d, take);
    fills.push({ order: o, take, give });
    left -= give;
    received += take;
  }
  return { fills, sold: qty - left, received };
}

function mergeActions(actions: Action[]): Action {
  let from: number | undefined;
  let until: number | undefined;
  for (const a of actions) {
    if (a.window.from !== undefined) from = from === undefined ? a.window.from : Math.max(from, a.window.from);
    if (a.window.until !== undefined) until = until === undefined ? a.window.until : Math.min(until, a.window.until);
  }
  return {
    parts: actions.flatMap((a) => a.parts),
    window: { ...(from !== undefined ? { from } : {}), ...(until !== undefined ? { until } : {}) },
  };
}

type Built = TradeQuote & { action: Action };

function fillAll(ctx: VerdictContext, fills: Fill[], now: number, ttlMs?: number): { actions: Action[]; lovelace: bigint } {
  const actions = fills.map((f) => fillOrderParts(ctx, { order: f.order, take: f.take, give: f.give, now, ttlMs }));
  return { actions, lovelace: actions.reduce((s, a) => s + a.lovelaceAdded, 0n) };
}

function errorOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function pick(
  options: (Built | { route: TradeRoute; error: string })[],
  ok: (q: Built) => boolean,
  score: (q: Built) => bigint,
  what: string,
): Action & TradeQuote & { options: TradeOption[] } {
  const strip = (o: Built | { route: TradeRoute; error: string }): TradeOption => {
    if ("error" in o) return o;
    const { action: _a, ...q } = o;
    return q;
  };
  const viable = options.filter((o): o is Built => !("error" in o)).filter(ok);
  if (viable.length === 0) {
    const why = options.map((o) => ("error" in o ? `${o.route}: ${o.error}` : `${o.route}: outside the price limit (${o.collateral})`));
    throw new Error(`No route ${what}: ${why.join("; ")}`);
  }
  // Highest score; on a tie, the earlier option (the book: fewer moving parts).
  const best = viable.reduce((a, b) => (score(b) > score(a) ? b : a));
  const { action, ...quote } = best;
  return { ...action, ...quote, options: options.map(strip) };
}

const otherSide = (s: Side): Side => (s === "Yes" ? "No" : "Yes");

/** The market's curves, each re-read from its UTxO (CR1); a curve of anything else is refused (A99). */
function marketCurves(ctx: VerdictContext, md: MarketDatum, curves: CurveUtxo[]): CurveUtxo[] {
  return curves.map((c) => {
    const fresh = asCurve(c.utxo, ctx.scripts, md.marketId);
    if (!fresh) {
      throw new Error(
        `Refusing ${curveLabel(c.utxo)}: it is not a curve of market ${md.marketId}'s exact YES and NO ` +
          "at this deployment's curve address (a look-alike policy, another market, or not a curve)",
      );
    }
    return fresh;
  });
}

/** The `curve` option: the best-scoring curve's trade, or why none can trade. */
function bestCurve(curves: CurveUtxo[], build: (c: CurveUtxo) => Built, score: (q: Built) => bigint): Built | { route: TradeRoute; error: string } {
  const errors: string[] = [];
  let best: Built | null = null;
  for (const c of curves) {
    try {
      const q = build(c);
      if (best === null || score(q) > score(best)) best = q;
    } catch (e) {
      errors.push(errorOf(e));
    }
  }
  return best ?? { route: "curve", error: [...new Set(errors)].join("; ") || "no curve" };
}

/**
 * Buy `qty` YES (or NO) by the cheaper route, in one transaction:
 * - `book`: fill the best asks of that side;
 * - `mint`: mint `qty` complete sets (K1, fee included) and sell the
 *   opposite side into its best bids ("buy YES in one signature");
 * - `curve`, when `curves` are given: mint the fewest sets that, with their
 *   opposite side sold to the best curve, make up `qty` (CV5).
 * Routes are compared on the collateral paid plus the lovelace left behind
 * (continuation top-ups, a fresh pool's minimum) at `adaPrice` collateral
 * units per ADA. `maxPrice` bounds the average collateral paid per token;
 * whatever it says, no ask above the market's unit per token is filled.
 */
export function buyParts(
  ctx: VerdictContext,
  p: {
    market: MarketUtxo;
    side: Side;
    qty: bigint;
    /** The market's book (`listOrders` with the market filter); any other order is refused. */
    orders: OrderUtxo[];
    /** S_M, for the mint route. */
    settings?: UTxO;
    /** The market's canonical pools, for the mint route (as mintSetParts tops them up). */
    pools?: PoolUtxo[];
    /** Most collateral base units per token, on average. */
    maxPrice?: Rational;
    now: number;
    ttlMs?: number;
    adaPrice?: bigint;
    /** Only consider this route. */
    route?: "book" | "mint" | "curve";
    /** The market's curves (`listCurves` with the market filter); any other curve is refused (CR1). */
    curves?: CurveUtxo[];
  },
): Action & TradeQuote & { options: TradeOption[] } {
  const md = p.market.datum;
  if (p.qty <= 0n) throw new Error("Buy a positive quantity");
  const book = marketBook(ctx, md, p.orders, p.now);
  const options: (Built | { route: TradeRoute; error: string })[] = [];

  if (p.route !== "mint") {
    try {
      const { fills, got, paid } = takeFromAsks(book[p.side].asks, p.qty, md.unit);
      if (got < p.qty) throw new Error(`the ${p.side} asks sell ${got} of ${p.qty}`);
      const { actions, lovelace } = fillAll(ctx, fills, p.now, p.ttlMs);
      options.push({ route: "book", side: p.side, qty: p.qty, collateral: paid, lovelace, fills, action: mergeActions(actions) });
    } catch (e) {
      options.push({ route: "book", error: errorOf(e) });
    }
  }
  if (p.route !== "book" && p.route !== "curve") {
    try {
      if (!p.settings) throw new Error("no S_M settings UTxO given");
      if (p.settings.output.plutusData && decodeMarketSettingsDatum(p.settings.output.plutusData).current.paused) {
        throw new Error("the protocol is paused");
      }
      const pools = p.pools ?? [];
      const mintAction = mintSetParts(ctx, { market: p.market, settings: p.settings, pools, k: p.qty, now: p.now, ttlMs: p.ttlMs });
      const other = otherSide(p.side);
      const { fills, sold, received } = sellToBids(book[other].bids, p.qty);
      if (sold < p.qty) throw new Error(`the ${other} bids buy ${sold} of ${p.qty}`);
      const { actions, lovelace } = fillAll(ctx, fills, p.now, p.ttlMs);
      options.push({
        route: "mint",
        side: p.side,
        qty: p.qty,
        collateral: quoteMint(md, p.qty).deposit - received,
        lovelace: lovelace + mintAction.lovelaceAdded,
        fills,
        action: mergeActions([mintAction, ...actions]),
      });
    } catch (e) {
      options.push({ route: "mint", error: errorOf(e) });
    }
  }
  const ada = p.adaPrice ?? DEFAULT_ADA_PRICE;
  if (p.curves && p.curves.length > 0 && (p.route === undefined || p.route === "curve")) {
    options.push(
      bestCurve(marketCurves(ctx, md, p.curves), (c) => {
        if (!p.settings) throw new Error("no S_M settings UTxO given");
        if (p.settings.output.plutusData && decodeMarketSettingsDatum(p.settings.output.plutusData).current.paused) {
          throw new Error("the protocol is paused");
        }
        const q = curveBuy(c, p.side, p.qty);
        if (!q) throw new Error(`the curve cannot supply any of ${p.qty} ${p.side}`);
        const mintAction = mintSetParts(ctx, { market: p.market, settings: p.settings, pools: p.pools ?? [], k: q.sets, now: p.now, ttlMs: p.ttlMs });
        const next = p.side === "Yes" ? { yes: c.yes - q.got, no: c.no + q.sets } : { yes: c.yes + q.sets, no: c.no - q.got };
        const trade = curveTradeParts(ctx, { curve: c, market: p.market, ...next, now: p.now, ttlMs: p.ttlMs });
        return {
          route: "curve",
          side: p.side,
          qty: p.qty,
          collateral: quoteMint(md, q.sets).deposit,
          lovelace: mintAction.lovelaceAdded + trade.lovelaceAdded,
          fills: [],
          curveTrade: { curve: c, sets: q.sets, paid: q.sets, got: q.got },
          action: mergeActions([mintAction, trade]),
        };
      }, (q) => -(q.collateral * 1_000_000n + q.lovelace * ada)),
    );
  }

  const max = p.maxPrice;
  return pick(
    options,
    (q) => max === undefined || q.collateral * max.den <= p.qty * max.num,
    (q) => -(q.collateral * 1_000_000n + q.lovelace * ada),
    `buys ${p.qty} ${p.side}${max ? ` at or below ${max.num}/${max.den} per token` : ""}`,
  );
}

/**
 * Sell `qty` YES (or NO) by the better route, in one transaction:
 * - `book`: fill the best bids of that side;
 * - `burn`: buy `qty` of the opposite side from its best asks and burn the
 *   complete sets (K4) for `qty · unit`; no ask above the unit is filled, and
 *   the route is refused unless it receives more than nothing;
 * - `curve`, when `curves` are given: give the best curve the fewest tokens
 *   that buy the rest's opposite side (CV5), and burn those complete sets.
 * `minPrice` bounds the average collateral received per token.
 */
export function sellParts(
  ctx: VerdictContext,
  p: {
    market: MarketUtxo;
    side: Side;
    qty: bigint;
    orders: OrderUtxo[];
    /** The market's canonical pools, for the burn route. */
    pools?: PoolUtxo[];
    /** Least collateral base units per token, on average. */
    minPrice?: Rational;
    now: number;
    ttlMs?: number;
    adaPrice?: bigint;
    route?: "book" | "burn" | "curve";
    /** The market's curves (`listCurves` with the market filter); any other curve is refused (CR1). */
    curves?: CurveUtxo[];
  },
): Action & TradeQuote & { options: TradeOption[] } {
  const md = p.market.datum;
  if (p.qty <= 0n) throw new Error("Sell a positive quantity");
  const book = marketBook(ctx, md, p.orders, p.now);
  const options: (Built | { route: TradeRoute; error: string })[] = [];

  if (p.route !== "burn") {
    try {
      const { fills, sold, received } = sellToBids(book[p.side].bids, p.qty);
      if (sold < p.qty) throw new Error(`the ${p.side} bids buy ${sold} of ${p.qty}`);
      const { actions, lovelace } = fillAll(ctx, fills, p.now, p.ttlMs);
      options.push({ route: "book", side: p.side, qty: p.qty, collateral: received, lovelace, fills, action: mergeActions(actions) });
    } catch (e) {
      options.push({ route: "book", error: errorOf(e) });
    }
  }
  if (p.route !== "book" && p.route !== "curve") {
    try {
      const other = otherSide(p.side);
      const { fills, got, paid } = takeFromAsks(book[other].asks, p.qty, md.unit);
      if (got < p.qty) throw new Error(`the ${other} asks sell ${got} of ${p.qty}`);
      const received = p.qty * md.unit - paid;
      if (received <= 0n) throw new Error(`the ${other} asks cost ${paid}, at least the ${p.qty * md.unit} the sets pay`);
      const burn = burnSetParts(ctx, { market: p.market, pools: p.pools ?? [], k: p.qty, now: p.now, ttlMs: p.ttlMs });
      const { actions, lovelace } = fillAll(ctx, fills, p.now, p.ttlMs);
      options.push({
        route: "burn",
        side: p.side,
        qty: p.qty,
        collateral: received,
        lovelace,
        fills,
        action: mergeActions([burn, ...actions]),
      });
    } catch (e) {
      options.push({ route: "burn", error: errorOf(e) });
    }
  }
  const ada = p.adaPrice ?? DEFAULT_ADA_PRICE;
  if (p.curves && p.curves.length > 0 && (p.route === undefined || p.route === "curve")) {
    options.push(
      bestCurve(marketCurves(ctx, md, p.curves), (c) => {
        const q = curveSell(c, p.side, p.qty);
        if (!q) throw new Error(`the curve cannot take ${p.qty} ${p.side}`);
        const burn = burnSetParts(ctx, { market: p.market, pools: p.pools ?? [], k: q.sets, now: p.now, ttlMs: p.ttlMs });
        const next = p.side === "Yes" ? { yes: c.yes + q.give, no: c.no - q.sets } : { yes: c.yes - q.sets, no: c.no + q.give };
        const trade = curveTradeParts(ctx, { curve: c, market: p.market, ...next, now: p.now, ttlMs: p.ttlMs });
        return {
          route: "curve",
          side: p.side,
          qty: p.qty,
          collateral: q.sets * md.unit,
          lovelace: trade.lovelaceAdded,
          fills: [],
          curveTrade: { curve: c, sets: q.sets, paid: q.give, got: q.sets },
          action: mergeActions([burn, trade]),
        };
      }, (q) => q.collateral * 1_000_000n - q.lovelace * ada),
    );
  }

  const min = p.minPrice;
  return pick(
    options,
    (q) => min === undefined || q.collateral * min.den >= p.qty * min.num,
    (q) => q.collateral * 1_000_000n - q.lovelace * ada,
    `sells ${p.qty} ${p.side}${min ? ` at or above ${min.num}/${min.den} per token` : ""}`,
  );
}

// ------------------------------------------------------------------ governance

/** Validate a WalletConfig before it is proposed or launched (A35). */
export function checkWalletConfig(w: WalletConfig): void {
  const members = w.members.map((m) => m.toLowerCase());
  if (new Set(members).size !== members.length) throw new Error("Duplicate committee member");
  for (const m of members) if (!/^[0-9a-f]{56}$/.test(m)) throw new Error(`Not a 28-byte key hash: ${m}`);
  if (!Number.isInteger(w.threshold) || w.threshold < 1 || w.threshold > members.length) {
    throw new Error(`Threshold ${w.threshold} is not within 1..${members.length}`);
  }
}

const walletData = (w: WalletConfig) => walletConfigToData({ members: w.members, threshold: w.threshold });

/** Launch S_C: the committee's WalletConfig, governed by A_ns */
export function launchScParts(
  ctx: VerdictContext,
  p: { seed: UTxO; wallet: WalletConfig; adminSigners: string[]; minUtxoLovelace?: bigint },
): Action {
  checkWalletConfig(p.wallet);
  return {
    window: {},
    parts: [
      launchParts({
        script: ctx.scripts.sc.script,
        seedUtxo: p.seed,
        datum: { current: walletData(p.wallet), next: null, nextApply: null },
        authorizer: { manual: true },
        applyAuth: { kind: "script", hash: ctx.scripts.aNs.hash },
        networkId: net(ctx),
        // The library default (1.5 ADA) is below min-coin for a multi-member WalletConfig.
        minUtxoLovelace: p.minUtxoLovelace ?? 5_000_000n,
      }),
      authParts(ctx, adminAuth(ctx, p.adminSigners)),
    ],
  };
}

/**
 * The library's Settings propose counts `ttlMs` from `validFrom`, which sits
 * FROM_SLACK_MS behind the tip: a TTL that short ends before the tip, and the
 * transaction would be built already expired.
 */
function checkSettingsTtl(validFrom: number, ttlMs: number | undefined, now: number): void {
  if (ttlMs !== undefined && validFrom + ttlMs <= now) {
    throw new Error(`ttlMs ${ttlMs} is too short: it counts from ${now - validFrom} ms before the tip, so the transaction would already have expired`);
  }
}

/** Propose a new committee WalletConfig on S_C, authorized by A_ns. */
export function proposeCommitteeParts(
  ctx: VerdictContext,
  p: {
    scUtxo: UTxO;
    current: WalletConfig;
    next: WalletConfig;
    adminSigners: string[];
    now: number;
    ttlMs?: number;
  },
): Action {
  checkWalletConfig(p.next);
  const validFrom = lowerBound(p.now);
  checkSettingsTtl(validFrom, p.ttlMs, p.now);
  return {
    window: {},
    parts: [
      proposeParts({
        script: ctx.scripts.sc.script,
        settingsUtxo: p.scUtxo,
        datum: { current: walletData(p.current), next: null, nextApply: null },
        newValue: walletData(p.next),
        validFrom,
        ttlMs: p.ttlMs,
        authorizer: { manual: true },
        proposeAuth: { kind: "script", hash: ctx.scripts.aNs.hash },
        applyDelay: ctx.scripts.params.scApplyDelay,
      }),
      authParts(ctx, adminAuth(ctx, p.adminSigners)),
    ],
  };
}

/** Launch S_M with the initial MarketConfig, authorized by the committee */
export function launchSmParts(
  ctx: VerdictContext,
  p: { seed: UTxO; config: MarketConfig; scUtxo: UTxO; signers: string[]; minUtxoLovelace?: bigint },
): Action {
  const auth = committeeAuth(ctx, p.scUtxo, p.signers);
  return {
    window: {},
    parts: [
      launchParts({
        script: ctx.scripts.sm.script,
        seedUtxo: p.seed,
        datum: { current: marketConfigToData(p.config), next: null, nextApply: null },
        authorizer: auth.authorizer,
        applyAuth: { kind: "script", hash: ctx.scripts.committee.hash },
        networkId: net(ctx),
        minUtxoLovelace: p.minUtxoLovelace ?? 5_000_000n,
      }),
      auth.parts,
    ],
  };
}

function settingsDatumData(d: MarketSettingsDatum) {
  return {
    current: marketConfigToData(d.current),
    next: d.next === null ? null : marketConfigToData(d.next),
    nextApply: d.nextApply,
  };
}

/**
 * Propose a new MarketConfig on S_M (committee auth). Pausing is
 * `{ ...current, paused: true }` proposed, then applied after `nextApply`.
 */
export function proposeConfigParts(
  ctx: VerdictContext,
  p: {
    settings: { utxo: UTxO; datum: MarketSettingsDatum };
    next: MarketConfig;
    scUtxo: UTxO;
    signers: string[];
    now: number;
    ttlMs?: number;
  },
): Action & { nextApply: number } {
  const auth = committeeAuth(ctx, p.scUtxo, p.signers);
  const validFrom = lowerBound(p.now);
  const ttlMs = p.ttlMs ?? 180_000;
  checkSettingsTtl(validFrom, ttlMs, p.now);
  return {
    nextApply: validFrom + ttlMs + ctx.scripts.params.smApplyDelay,
    window: {},
    parts: [
      proposeParts({
        script: ctx.scripts.sm.script,
        settingsUtxo: p.settings.utxo,
        datum: settingsDatumData(p.settings.datum),
        newValue: marketConfigToData(p.next),
        validFrom,
        ttlMs,
        authorizer: auth.authorizer,
        proposeAuth: { kind: "script", hash: ctx.scripts.committee.hash },
        applyDelay: ctx.scripts.params.smApplyDelay,
      }),
      auth.parts,
    ],
  };
}

/** Apply the pending S_M proposal once `next_apply` has passed (committee auth). */
export function applyConfigParts(
  ctx: VerdictContext,
  p: {
    settings: { utxo: UTxO; datum: MarketSettingsDatum };
    scUtxo: UTxO;
    signers: string[];
    now: number;
  },
): Action {
  const pending = p.settings.datum.nextApply;
  if (pending === null) throw new Error("No pending proposal to apply");
  const validFrom = lowerBound(p.now, pending);
  const auth = committeeAuth(ctx, p.scUtxo, p.signers);
  return {
    window: {},
    parts: [
      applyParts({
        script: ctx.scripts.sm.script,
        settingsUtxo: p.settings.utxo,
        datum: settingsDatumData(p.settings.datum),
        validFrom,
        authorizer: auth.authorizer,
        applyAuth: { kind: "script", hash: ctx.scripts.committee.hash },
      }),
      auth.parts,
    ],
  };
}

// ------------------------------------------------------------------ deploy parts

/** Register a native script's stake credential (refundable deposit). */
export function registerNativeParts(script: NativeScript, hash: string): PartEntry {
  return certificate.stakeRegistration({
    stake: { type: "SCRIPT", value: hash },
    witness: { native: script },
    label: "registerNative",
  });
}

/**
 * Register the withdraw-0 credentials Verdict relies on (their `publish`
 * handlers accept registration only, so they can never be deregistered).
 */
export function registerCredentialsParts(
  ctx: VerdictContext,
  which: { aNs?: boolean; gNs?: boolean; committee?: boolean; pool?: boolean },
): Action {
  const s = ctx.scripts;
  return {
    window: {},
    parts: [
      which.aNs && registerNativeParts(s.aNs.script, s.aNs.hash),
      which.gNs && registerNativeParts(s.gNs.script, s.gNs.hash),
      which.committee && registerWithdrawalScript(s.committee.script),
      which.pool && registerWithdrawalScript(s.pool.script),
    ],
  };
}

/** Publish a script as a reference script at `address`. */
export function publishRefParts(
  ctx: VerdictContext,
  name: keyof ScriptRefs,
  address: string,
): Action {
  const script =
    name === "curve" ? curveOf(ctx.scripts).script : name === "wrappedAda" ? wrappedAdaScript(net(ctx)).script : ctx.scripts[name].script;
  return {
    window: {},
    parts: [output({ label: `ref:${name}`, address, value: {}, scriptRef: script })],
  };
}

/** Pay `lovelace` to `address` in `count` separate outputs (deploy seeds). */
export function seedOutputsParts(address: string, count: number, lovelace = 5_000_000n): Action {
  return {
    window: {},
    parts: Array.from({ length: count }, (_, i) =>
      output({ label: `seed${i}`, address, value: { lovelace } }),
    ),
  };
}

export { quantityOf };
