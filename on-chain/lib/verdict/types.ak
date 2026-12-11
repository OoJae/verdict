//// Verdict on-chain types: the market registry datum, the pool snapshot,
//// the bounded market configuration stored in Settings, and redeemers.
//// See spec/verdict.md §B.1.

use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}

/// An exact asset class. Collateral is always counted by policy AND name.
pub type AssetClass {
  policy: PolicyId,
  name: AssetName,
}

/// The three ways a binary market can resolve.
pub type Outcome {
  Yes
  No
  VoidOutcome
}

/// Who may propose a resolution. Any `Credential` works: a key, a native
/// multisig, a committee withdraw-0 script, or a DAO effect.
pub type Resolver {
  Single { credential: Credential }
  PerOutcome { yes: Credential, no: Credential, void: Credential }
}

/// Resolution status stored in the market datum. Finality is derived from
/// time (see `phase.effective`), so there is no Finalize transaction.
pub type Status {
  Open
  Proposed { outcome: Outcome, finalize_after: Int }
  Disputed { proposed: Outcome, decide_by: Int }
  Decided { outcome: Outcome }
}

/// The effective resolution at a point in time.
pub type Effective {
  Final(Outcome)
  TimedOut
  Pending
}

/// Immutable market terms plus the mutable `status`. Lives at the outcome
/// script address next to the market beacon.
pub type MarketDatum {
  market_id: ByteArray,
  question_hash: ByteArray,
  collateral: AssetClass,
  unit: Int,
  cutoff: Int,
  resolve_after: Int,
  resolution_timeout: Int,
  challenge_window: Int,
  claim_deadline: Int,
  resolver: Resolver,
  guardian: Credential,
  mint_fee_bps: Int,
  creator_share_bps: Int,
  fee_address: Address,
  creator: Address,
  status: Status,
}

/// The snapshot of market terms every pool UTxO carries. Sweep reads only
/// this, never the beacon, so retiring a market can never lock a pool.
pub type PoolDatum {
  market_id: ByteArray,
  collateral: AssetClass,
  claim_deadline: Int,
  fee_address: Address,
  creator: Address,
  creator_share_bps: Int,
}

pub type SweepRole {
  Protocol
  Creator
}

/// Inline datum tags on fee and sweep outputs. One output can only ever
/// satisfy one (market, role) obligation.
pub type Tag {
  CreationFee { market_id: ByteArray }
  SweepTag { market_id: ByteArray, role: SweepRole }
}

/// Governed protocol configuration, stored in the `current` field of the
/// verdict Settings datum. Live markets snapshot what they need at creation.
pub type MarketConfig {
  paused: Bool,
  fee_address: Address,
  guardian: Credential,
  allowed_collateral: List<AssetClass>,
  min_unit: Int,
  creation_fee_lovelace: Int,
  mint_fee_bps: Int,
  creator_share_bps: Int,
  challenge_window: Int,
  min_trading_window: Int,
  min_resolution_window: Int,
  min_claim_window: Int,
}

/// Deployment-time floors that bound what governance may ever set.
pub type ConfigBounds {
  floor_challenge: Int,
  floor_claim: Int,
  floor_window: Int,
}

pub type OutcomeMint {
  CreateMarket { seed: OutputReference, out_ix: Int }
  RetireBeacon
}

pub type OutcomeSpend {
  ProposeResolution { outcome: Outcome, out_ix: Int }
  Veto { out_ix: Int }
  Arbitrate { outcome: Outcome, out_ix: Int }
  Retire
}

/// Redeemer of the pool accountant (withdraw-0). v1 accounts one market per
/// transaction.
pub type AccountRedeemer {
  Account { markets: List<ByteArray> }
}

/// Parameters shared by the outcome and pool validators.
pub type SettingsRef {
  policy: PolicyId,
  token_name: AssetName,
}
