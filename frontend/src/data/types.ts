// TypeScript mirrors of the on-chain types in on-chain/lib/verdict/types.ak,
// plus the derived views the UI works with.
//
// Conventions:
// - Byte strings (hashes, policy ids, asset names, market ids) are lowercase hex.
// - Times are POSIX milliseconds, exactly as stored in the datums.
// - Token and collateral quantities are bigint in base units.
// - Addresses are bech32 strings (the datum's Address decoded off-chain).

export type Hex = string;
export type PosixMs = number;
export type TxHash = Hex;

/** `AssetClass { policy, name }`. Collateral is always matched by both. */
export interface AssetClass {
  policy: Hex;
  name: Hex;
}

/** `Outcome { Yes No VoidOutcome }`. */
export type Outcome = "Yes" | "No" | "Void";

/** `cardano/address.Credential`. */
export type Credential =
  | { type: "VerificationKey"; hash: Hex }
  | { type: "Script"; hash: Hex };

/** `Resolver { Single PerOutcome }`. */
export type Resolver =
  | { type: "Single"; credential: Credential }
  | { type: "PerOutcome"; yes: Credential; no: Credential; void: Credential };

/** `Status` stored in the market datum. */
export type Status =
  | { type: "Open" }
  | { type: "Proposed"; outcome: Outcome; finalizeAfter: PosixMs }
  | { type: "Disputed"; proposed: Outcome; decideBy: PosixMs }
  | { type: "Decided"; outcome: Outcome };

/** `Effective { Final(Outcome) TimedOut Pending }`. */
export type Effective =
  | { type: "Final"; outcome: Outcome }
  | { type: "TimedOut" }
  | { type: "Pending" };

/** `MarketDatum`: immutable terms plus the mutable `status`. */
export interface MarketDatum {
  marketId: Hex;
  questionHash: Hex;
  collateral: AssetClass;
  unit: bigint;
  cutoff: PosixMs;
  resolveAfter: PosixMs;
  resolutionTimeout: PosixMs;
  challengeWindow: number;
  claimDeadline: PosixMs;
  resolver: Resolver;
  guardian: Credential;
  mintFeeBps: number;
  creatorShareBps: number;
  feeAddress: string;
  creator: string;
  status: Status;
}

/** `PoolDatum`: the snapshot every pool UTxO carries (what Sweep reads). */
export interface PoolDatum {
  marketId: Hex;
  collateral: AssetClass;
  claimDeadline: PosixMs;
  feeAddress: string;
  creator: string;
  creatorShareBps: number;
}

export interface OutRef {
  txHash: TxHash;
  outputIndex: number;
}

/** One pool UTxO of a market. A market's collateral is the sum over pools. */
export interface Pool {
  ref: OutRef;
  datum: PoolDatum;
  collateral: bigint;
  lovelace: bigint;
}

/** `MarketConfig`, stored in the `current` / `next` fields of S_M. */
export interface MarketConfig {
  paused: boolean;
  feeAddress: string;
  guardian: Credential;
  allowedCollateral: AssetClass[];
  minUnit: bigint;
  creationFeeLovelace: bigint;
  mintFeeBps: number;
  creatorShareBps: number;
  challengeWindow: number;
  minTradingWindow: number;
  minResolutionWindow: number;
  minClaimWindow: number;
}

/** The governed protocol configuration as read from the S_M Settings UTxO. */
export interface ProtocolConfig {
  current: MarketConfig;
  next: MarketConfig | null;
  /** When `next` may be applied (POSIX ms), or null when nothing is queued. */
  nextApply: PosixMs | null;
  /** UTxO of the Settings token, when known. */
  settingsRef: OutRef | null;
}

/** Off-chain question document, verified against `questionHash`. */
export interface QuestionDoc {
  title: string;
  description: string;
  sources: string[];
  voidRule: string;
}

/** Display labels for credentials, when the reader can classify them. */
export interface RoleLabels {
  resolver?: string;
  guardian?: string;
}

/** A market as the UI sees it: datum plus pools, supply and metadata. */
export interface Market {
  datum: MarketDatum;
  /** UTxO holding the market beacon, when known. */
  beaconRef: OutRef | null;
  question: QuestionDoc | null;
  /** True when the question document hashes to `datum.questionHash`. */
  questionVerified: boolean;
  labels: RoleLabels;
  pools: Pool[];
  /** Circulating YES / NO supply. */
  supply: { yes: bigint; no: bigint };
  /** Indicative YES probability from an external venue, or null when none. */
  impliedYes: number | null;
  /** When the market was created (POSIX ms), when known. */
  createdAt: PosixMs | null;
}

/** A holder's YES / NO balance in one market. */
export interface Position {
  marketId: Hex;
  yes: bigint;
  no: bigint;
}

/** Wallet balances relevant to Verdict. */
export interface Balances {
  lovelace: bigint;
  collateral: bigint;
}

/** Lifecycle phases (spec C.1). */
export type Phase =
  | "Trading"
  | "Closed"
  | "Challenge"
  | "Dispute"
  | "Final"
  | "TimedOut"
  | "Expired";

export const PHASES: readonly Phase[] = [
  "Trading",
  "Closed",
  "Challenge",
  "Dispute",
  "Final",
  "TimedOut",
  "Expired",
];
