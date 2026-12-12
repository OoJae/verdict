//// Types and constants of the `dispute` guardian: a guardian credential that
//// anyone can call on by locking a bond. See `dispute` in spec/verdict.md §5.

use cardano/address.{Address}
use cardano/transaction.{OutputReference}
use verdict/types.{Outcome}

/// The datum of a locked bond, next to a token named after the market.
pub type Bond {
  market_id: ByteArray,
  /// Where the bond goes back to.
  challenger: Address,
  /// The proposed outcome it disputes.
  proposed: Outcome,
  /// The market's claim deadline: a bond still here afterwards goes back.
  claim_deadline: Int,
}

/// The inline datum of the output that returns a bond. It names the bond, so
/// one output can never settle two obligations.
pub type BondReturn {
  bond: OutputReference,
}

/// Why the guardian runs (the withdrawal's redeemer).
pub type DisputeAction {
  /// Anyone vetoes a proposal and locks a bond at output `bond_ix`.
  Challenge { bond_ix: Int }
  /// The arbiter vetoes or decides, as a plain guardian would.
  Rule
  /// The arbiter stayed silent: anyone lets the proposal stand, and the bond
  /// goes back at output `return_ix`.
  Stand { return_ix: Int }
}

/// How a bond is spent.
pub type BondSpend {
  /// The dispute is over: read the market at reference input `market_ix`.
  Settle { market_ix: Int, return_ix: Int }
  /// In the transaction that lets the proposal stand.
  Stood
  /// After the claim deadline.
  Expire { return_ix: Int }
}

/// Whoever settles a forfeited bond keeps this much of it, so that someone
/// does. The rest is donated to the Cardano treasury.
pub const settle_tip: Int = 2_000_000

/// The arbiter has the window to itself except for its last third.
pub const silent_share: Int = 3
