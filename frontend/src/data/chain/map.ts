// Maps the SDK's decoded datums (verdict-off-chain, kinds in camelCase and
// Plutus addresses) to the UI types in ../types.ts (tagged unions and bech32
// addresses). Pure: no I/O, so it is unit-tested against the SDK's codecs.

import {
  type MarketConfig as SdkMarketConfig,
  type MarketDatum as SdkMarketDatum,
  type MarketSettingsDatum,
  type MarketUtxo,
  type PlutusAddress,
  type PoolDatum as SdkPoolDatum,
  type PoolUtxo,
  type Resolver as SdkResolver,
  type Status as SdkStatus,
  plutusAddressToBech32,
} from "verdict-off-chain";
import type {
  Credential,
  Market,
  MarketConfig,
  MarketDatum,
  OutRef,
  Pool,
  PoolDatum,
  ProtocolConfig,
  QuestionDoc,
  Resolver,
  RoleLabels,
  Status,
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
  /** YES / NO circulating supply, when the provider reported it. */
  supply: { yes: bigint; no: bigint };
  question: QuestionDoc | null;
  labels: RoleLabels;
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
  };
}
