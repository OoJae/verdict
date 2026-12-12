// Maps the SDK's decoded datums (verdict-off-chain, kinds in camelCase and
// Plutus addresses) to the UI types in ../types.ts (tagged unions and bech32
// addresses). Pure: no I/O, so it is unit-tested against the SDK's codecs.

import {
  type MarketConfig as SdkMarketConfig,
  type MarketDatum as SdkMarketDatum,
  type MarketSettingsDatum,
  type MarketUtxo,
  type PlutusAddress,
  type PollUtxo,
  type PoolDatum as SdkPoolDatum,
  type PoolUtxo,
  type Resolver as SdkResolver,
  type Status as SdkStatus,
  type VoteUtxo,
  atStakeVariant,
  plutusAddressToBech32,
  pollPhase,
  pollTimes,
  pollWinner,
} from "verdict-off-chain";
import { totalsOf } from "../dao";
import type {
  AttestorInfo,
  Credential,
  Market,
  MarketConfig,
  MarketDao,
  MarketDatum,
  OutRef,
  PollView,
  Pool,
  PoolDatum,
  ProtocolConfig,
  QuestionDoc,
  Resolver,
  RoleLabels,
  Status,
  VoteTotals,
} from "../types";

type SdkCredential = SdkMarketDatum["guardian"];

export function credentialOf(c: SdkCredential): Credential {
  return c.kind === "key" ? { type: "VerificationKey", hash: c.hash } : { type: "Script", hash: c.hash };
}

export function resolverOf(r: SdkResolver): Resolver {
  return r.kind === "single"
    ? { type: "Single", credential: credentialOf(r.credential) }
    : { type: "PerOutcome", yes: credentialOf(r.yes), no: credentialOf(r.no), void: credentialOf(r.void) };
}

export function statusOf(s: SdkStatus): Status {
  switch (s.kind) {
    case "Open":
      return { type: "Open" };
    case "Proposed":
      return { type: "Proposed", outcome: s.outcome, finalizeAfter: s.finalizeAfter };
    case "Disputed":
      return { type: "Disputed", proposed: s.proposed, decideBy: s.decideBy };
    case "Decided":
      return { type: "Decided", outcome: s.outcome };
  }
}

/** Bech32 form of a datum address on `networkId` (0 for test networks). */
export function addressOf(a: PlutusAddress, networkId: number): string {
  return plutusAddressToBech32(a, networkId);
}

export function marketDatumOf(md: SdkMarketDatum, networkId: number): MarketDatum {
  return {
    marketId: md.marketId,
    questionHash: md.questionHash,
    collateral: { policy: md.collateral.policy, name: md.collateral.name },
    unit: md.unit,
    cutoff: md.cutoff,
    resolveAfter: md.resolveAfter,
    resolutionTimeout: md.resolutionTimeout,
    challengeWindow: md.challengeWindow,
    claimDeadline: md.claimDeadline,
    resolver: resolverOf(md.resolver),
    guardian: credentialOf(md.guardian),
    mintFeeBps: md.mintFeeBps,
    creatorShareBps: md.creatorShareBps,
    feeAddress: addressOf(md.feeAddress, networkId),
    creator: addressOf(md.creator, networkId),
    status: statusOf(md.status),
  };
}

export function poolDatumOf(pd: SdkPoolDatum, networkId: number): PoolDatum {
  return {
    marketId: pd.marketId,
    collateral: { policy: pd.collateral.policy, name: pd.collateral.name },
    claimDeadline: pd.claimDeadline,
    feeAddress: addressOf(pd.feeAddress, networkId),
    creator: addressOf(pd.creator, networkId),
    creatorShareBps: pd.creatorShareBps,
  };
}

export function outRefOf(u: { input: { txHash: string; outputIndex: number } }): OutRef {
  return { txHash: u.input.txHash, outputIndex: u.input.outputIndex };
}

export function poolOf(p: PoolUtxo, networkId: number): Pool {
  return {
    ref: outRefOf(p.utxo),
    datum: poolDatumOf(p.datum, networkId),
    collateral: p.collateral,
    lovelace: p.lovelace,
  };
}

export function marketConfigOf(c: SdkMarketConfig, networkId: number): MarketConfig {
  return {
    paused: c.paused,
    feeAddress: addressOf(c.feeAddress, networkId),
    guardian: credentialOf(c.guardian),
    allowedCollateral: c.allowedCollateral.map((a) => ({ policy: a.policy, name: a.name })),
    minUnit: c.minUnit,
    creationFeeLovelace: c.creationFeeLovelace,
    mintFeeBps: c.mintFeeBps,
    creatorShareBps: c.creatorShareBps,
    challengeWindow: c.challengeWindow,
    minTradingWindow: c.minTradingWindow,
    minResolutionWindow: c.minResolutionWindow,
    minClaimWindow: c.minClaimWindow,
  };
}

export function protocolConfigOf(
  read: { utxo: { input: { txHash: string; outputIndex: number } }; datum: MarketSettingsDatum },
  networkId: number,
): ProtocolConfig {
  return {
    current: marketConfigOf(read.datum.current, networkId),
    next: read.datum.next ? marketConfigOf(read.datum.next, networkId) : null,
    nextApply: read.datum.nextApply,
    settingsRef: outRefOf(read.utxo),
  };
}

/** Circulating supply of positions, keyed by asset name (hex) under the pool policy. */
export type PositionSupply = ReadonlyMap<string, bigint>;

export interface MarketExtras {
  /** Every canonical pool of the market. */
  pools: PoolUtxo[];
  /** YES / NO circulating supply, or null when the provider could not report it. */
  supply: { yes: bigint; no: bigint } | null;
  question: QuestionDoc | null;
  labels: RoleLabels;
  /** Set for a DAO-resolved market (see ./dao.ts). */
  dao?: MarketDao | null;
  /** Set for an attestor-resolved market (see ./attestor.ts). */
  attestor?: AttestorInfo | null;
}

export function marketOf(m: MarketUtxo, extras: MarketExtras, networkId: number): Market {
  return {
    datum: marketDatumOf(m.datum, networkId),
    beaconRef: outRefOf(m.utxo),
    question: extras.question,
    // Questions are only attached when their SHA-256 equals the datum's hash.
    questionVerified: extras.question !== null,
    labels: extras.labels,
    pools: extras.pools.map((p) => poolOf(p, networkId)),
    supply: extras.supply,
    impliedYes: null,
    createdAt: null,
    dao: extras.dao ?? null,
    attestor: extras.attestor ?? null,
  };
}

// ------------------------------------------------------------------ DAO polls (L2)

/** Ballots not yet counted, summed per option (`votedOption` indexes Yes, No, Void). */
export function castVotesOf(votes: readonly VoteUtxo[]): { totals: VoteTotals; votes: number } {
  const sums = [0n, 0n, 0n];
  let n = 0;
  for (const v of votes) {
    const i = v.datum.votedOption;
    if (i < 0 || i > 2) continue;
    sums[i] += v.datum.stake;
    n++;
  }
  return { totals: totalsOf(sums), votes: n };
}

/**
 * A poll as the UI sees it, its phase at `now`; `uncounted` when its ballots
 * were read. With the DAO's `proposal` script, a poll at that script with a
 * stake part attached is marked (`stakeVariantAddress`).
 */
export function pollOf(
  p: PollUtxo,
  now: number,
  uncounted: PollView["uncounted"] = null,
  proposal: { hash: string; address: string } | null = null,
): PollView {
  const d = p.datum;
  const w = pollWinner(d);
  return {
    id: p.id,
    ref: outRefOf(p.utxo),
    status: d.status.kind,
    phase: pollPhase(d, now),
    times: pollTimes(d),
    thresholds: { ...d.thresholds },
    cosigningStake: d.status.kind === "Draft" ? d.status.cosigningStake : null,
    tally: d.status.kind === "Tally" ? totalsOf(d.status.votes) : null,
    winner: w ? { outcome: w.outcome, votes: w.votes } : null,
    uncounted,
    stakeVariantAddress: proposal && atStakeVariant(p.utxo, proposal) ? p.utxo.output.address : null,
  };
}
