//// The pool accountant's case table (K1-K17) as pure functions over numbers.
//// The `pool` validator extracts the numbers from the transaction and calls
//// `account_ok`; properties fuzz these functions directly.
//// See the accountant case table in spec/verdict.md §5.

use verdict/phase.{effective, fee, holds, payout}
use verdict/types.{MarketDatum, Open}

/// Every label `classify` can return.
pub type Label {
  KMint
  KMintUnequal
  KMixed
  KBurnSet
  KRedeem
  KUnpairedPending
  KMerge
  KTouch
  KMintLate
  KAccountAfterDeadline
}

/// What the accountant observed for one market in one transaction.
pub type Observation {
  /// Signed quantity of YES minted (negative = burned).
  yes_minted: Int,
  /// Signed quantity of NO minted (negative = burned).
  no_minted: Int,
  /// Number of pool inputs for the market.
  pools_in: Int,
  /// Number of pool outputs for the market (0 or 1).
  pools_out: Int,
  /// Collateral out minus collateral in, across the market's pools.
  delta: Int,
  /// Finite lower validity bound, if any.
  lo: Option<Int>,
  /// Finite upper validity bound, if any.
  hi: Option<Int>,
}

/// Classify an ACCOUNT-mode observation. Total: exactly one label for every
/// input (property P13).
pub fn classify(md: MarketDatum, ob: Observation) -> Label {
  let y_q = ob.yes_minted
  let n_q = ob.no_minted
  if !holds(ob.hi, fn(h) { h <= md.claim_deadline }) {
    KAccountAfterDeadline
  } else if y_q > 0 || n_q > 0 {
    if y_q * n_q < 0 {
      KMixed
    } else if y_q != n_q {
      KMintUnequal
    } else if md.status == Open && holds(ob.hi, fn(h) { h <= md.cutoff }) {
      KMint
    } else {
      KMintLate
    }
  } else if y_q < 0 || n_q < 0 {
    if y_q == n_q {
      KBurnSet
    } else {
      when
        payout(effective(md.status, md.resolution_timeout, ob.lo), md.unit, 0, 1)
      is {
        Some(_) -> KRedeem
        None -> KUnpairedPending
      }
    }
  } else if ob.pools_in >= 2 && ob.pools_out == 1 {
    KMerge
  } else {
    KTouch
  }
}

/// The ACCOUNT-mode requirement for a market. `mint_extra` holds the checks
/// that only apply to minting (Settings not paused, K16); it is evaluated
/// only for a mint, so exits never depend on Settings.
pub fn account_ok(md: MarketDatum, ob: Observation, mint_extra: fn() -> Bool) -> Bool {
  when classify(md, ob) is {
    KMint -> {
      let k = ob.yes_minted
      mint_extra() && ob.delta >= k * md.unit + fee(k, md.unit, md.mint_fee_bps)
    }
    KBurnSet -> ob.delta >= ob.yes_minted * md.unit
    KRedeem -> {
      let y = -ob.yes_minted
      let n = -ob.no_minted
      expect Some(owed) =
        payout(effective(md.status, md.resolution_timeout, ob.lo), md.unit, y, n)
      ob.delta >= -owed
    }
    KMerge -> ob.delta >= 0
    _ -> False
  }
}

/// Sweep split: the creator share rounds down, the protocol gets the rest.
pub fn sweep_split(residual: Int, creator_share_bps: Int) -> (Int, Int) {
  let creator = residual * creator_share_bps / 10000
  (residual - creator, creator)
}
