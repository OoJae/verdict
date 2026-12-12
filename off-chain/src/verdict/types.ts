// Off-chain mirror of on-chain/lib/verdict/types.ak. Hashes, policy ids and
// asset names are lower-case hex. Amounts are bigint; POSIX times (ms) and
// basis points are plain numbers, which hold them exactly.
//
// Constructor order matches the Aiken declarations (see codec.ts), so these
// encode to exactly the Plutus data the validators decode.

import type { Credential } from "@contracts-library/meshjs";

export type { Credential };

/** A Plutus `Address` with an inline (or no) stake credential. Pointers are not modelled. */
export type PlutusAddress = {
  payment: Credential;
  stake: Credential | null;
};

/** An exact asset class: collateral is always counted by policy AND name. */
export type AssetClass = { policy: string; name: string };

export type Outcome = "Yes" | "No" | "Void";

export type Resolver =
  | { kind: "single"; credential: Credential }
  | { kind: "perOutcome"; yes: Credential; no: Credential; void: Credential };

export type Status =
  | { kind: "Open" }
  | { kind: "Proposed"; outcome: Outcome; finalizeAfter: number }
  | { kind: "Disputed"; proposed: Outcome; decideBy: number }
  | { kind: "Decided"; outcome: Outcome };

/** The effective resolution at a point in time (`phase.effective`). */
export type Effective =
  | { kind: "Final"; outcome: Outcome }
  | { kind: "TimedOut" }
  | { kind: "Pending" };

export type MarketDatum = {
  marketId: string;
  questionHash: string;
  collateral: AssetClass;
  unit: bigint;
  cutoff: number;
  resolveAfter: number;
  resolutionTimeout: number;
  challengeWindow: number;
  claimDeadline: number;
  resolver: Resolver;
  guardian: Credential;
  mintFeeBps: number;
  creatorShareBps: number;
  feeAddress: PlutusAddress;
  creator: PlutusAddress;
  status: Status;
};

/** The snapshot of market terms every pool UTxO carries (`canonical(md)`). */
export type PoolDatum = {
  marketId: string;
  collateral: AssetClass;
  claimDeadline: number;
  feeAddress: PlutusAddress;
  creator: PlutusAddress;
  creatorShareBps: number;
};

export type SweepRole = "Protocol" | "Creator";

export type Tag =
  | { kind: "CreationFee"; marketId: string }
  | { kind: "SweepTag"; marketId: string; role: SweepRole };

/** Governed configuration stored in the `current` field of the S_M Settings datum. */
export type MarketConfig = {
  paused: boolean;
  feeAddress: PlutusAddress;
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
};

/** Deployment-time floors that bound what governance may set. */
export type ConfigBounds = {
  floorChallenge: number;
  floorClaim: number;
  floorWindow: number;
};

export type OutRef = { txHash: string; outputIndex: number };

export type OutcomeMint =
  | { kind: "CreateMarket"; seed: OutRef; outIx: number }
  | { kind: "RetireBeacon" };

export type OutcomeSpend =
  | { kind: "ProposeResolution"; outcome: Outcome; outIx: number }
  | { kind: "Veto"; outIx: number }
  | { kind: "Arbitrate"; outcome: Outcome; outIx: number }
  | { kind: "Retire" };

/** Pool accountant redeemer. v1 accounts exactly one market per transaction. */
export type AccountRedeemer = { markets: string[] };

/** The S_M Settings datum with a decoded `MarketConfig`. */
export type MarketSettingsDatum = {
  current: MarketConfig;
  next: MarketConfig | null;
  nextApply: number | null;
};

/** The S_C Settings datum: the committee's `WalletConfig`. */
export type WalletConfig = { members: string[]; threshold: number };

/**
 * `venue.OrderDatum` (the L1 venue): a limit order. The price of one `offer`
 * unit is `priceNum / priceDen` units of `ask`. `minFill` is in `offer` units.
 */
export type OrderDatum = {
  owner: Credential;
  offer: AssetClass;
  ask: AssetClass;
  priceNum: bigint;
  priceDen: bigint;
  minFill: bigint;
  /** Last POSIX time (ms) a fill may be valid until; null: no limit. */
  validUntil: number | null;
  /** The order input this continuation came from; null when placed. */
  prevInput: OutRef | null;
};

/** `venue.OrderRedeemer`: Fill (F1-F5, `outIx` is the continuation) or Cancel (F6). */
export type OrderRedeemer = { kind: "Fill"; outIx: number } | { kind: "Cancel" };

/**
 * `curve.CurveDatum`: a maker's YES/NO curve on one market. `feeBps` is the
 * fee on what a trade pays in (0 to 1000).
 */
export type CurveDatum = {
  owner: Credential;
  marketId: string;
  feeBps: number;
  /** The curve input this continuation came from; null when opened. */
  prevInput: OutRef | null;
};

/** `curve.CurveRedeemer`: Trade (CV2-CV5, `outIx` is the continuation) or Close (CV1). */
export type CurveRedeemer = { kind: "Trade"; outIx: number } | { kind: "Close" };

/** A bond locked by whoever disputes a proposed result (`dispute`). */
export type Bond = {
  marketId: string;
  /** Where the bond goes back to. */
  challenger: PlutusAddress;
  /** The proposed outcome it disputes. */
  proposed: Outcome;
  claimDeadline: number;
};

/** One leg of a combo: market `marketId` must end on `side`. */
export type ComboLeg = { marketId: string; side: Exclude<Outcome, "Void"> };

/** What a Void leg does to a combo none of whose legs missed (`combo.OnVoid`). */
export type OnVoid = "RefundAll" | "DropLeg";

/**
 * `combo.ComboDatum`: a quote (`taken` null) or a ticket. The maker wins the
 * pot unless every leg ends on its side; the taker wins it if they all do.
 * Each party leaves `deposit` lovelace, which always goes back to it.
 */
export type ComboDatum = {
  maker: PlutusAddress;
  legs: ComboLeg[];
  onVoid: OnVoid;
  /** The asset both stakes are in: a native asset, never lovelace. */
  stake: AssetClass;
  makerStake: bigint;
  takerStake: bigint;
  deposit: bigint;
  /** Last POSIX time (ms) a take may be valid until. */
  takeUntil: number;
  /** Until then the legs decide; after it, both stakes go back. */
  settleBy: number;
  taken: { taker: PlutusAddress; quote: OutRef } | null;
};

/** `combo.ComboSpend`. */
export type ComboSpend =
  | { kind: "Take"; outIx: number; taker: PlutusAddress }
  | { kind: "Cancel" }
  | { kind: "Settle"; makerIx: number; takerIx: number }
  | { kind: "Expire"; makerIx: number; takerIx: number };

export type ComboParty = "Maker" | "Taker";
