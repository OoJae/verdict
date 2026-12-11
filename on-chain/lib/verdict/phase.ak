//// Time bounds, effective resolution, fees and payouts. Pure functions shared
//// by the outcome and pool validators and pinned by spec/vectors.
//// See spec/verdict.md §4 (effective resolution) and the accountant case
//// table in §5.

use aiken/interval.{Finite, Interval}
use verdict/types.{
  Decided, Disputed, Effective, Final, No, Open, Outcome, Pending, Proposed,
  Status, TimedOut, VoidOutcome, Yes,
}

/// The finite lower bound of a validity range, if any.
pub fn lower(range: Interval) -> Option<Int> {
  when range.lower_bound.bound_type is {
    Finite(t) -> Some(t)
    _ -> None
  }
}

/// The finite upper bound of a validity range, if any.
pub fn upper(range: Interval) -> Option<Int> {
  when range.upper_bound.bound_type is {
    Finite(t) -> Some(t)
    _ -> None
  }
}

/// True when `opt` is `Some(t)` and `pred(t)` holds.
pub fn holds(opt: Option<Int>, pred: fn(Int) -> Bool) -> Bool {
  when opt is {
    Some(t) -> pred(t)
    None -> False
  }
}

/// The effective resolution given the stored status, the resolution timeout
/// and the transaction's lower bound. Status is evaluated before time:
/// a Proposed market past the timeout is still governed by its proposal.
pub fn effective(status: Status, resolution_timeout: Int, lo: Option<Int>) -> Effective {
  when status is {
    Open ->
      if holds(lo, fn(l) { l > resolution_timeout }) {
        TimedOut
      } else {
        Pending
      }
    Proposed { outcome, finalize_after } ->
      if holds(lo, fn(l) { l >= finalize_after }) {
        Final(outcome)
      } else {
        Pending
      }
    Disputed { decide_by, .. } ->
      if holds(lo, fn(l) { l >= decide_by }) {
        Final(VoidOutcome)
      } else {
        Pending
      }
    Decided { outcome } -> Final(outcome)
  }
}

/// Mint fee for `k` sets of unit `u`, rounded up.
pub fn fee(k: Int, unit: Int, bps: Int) -> Int {
  ( k * unit * bps + 9999 ) / 10000
}

/// Collateral owed for burning `y` YES and `n` NO tokens under resolution
/// `e`. `None` means the burn is not payable yet (unpaired while pending).
pub fn payout(e: Effective, unit: Int, y: Int, n: Int) -> Option<Int> {
  if y == n {
    // Complete sets always pay `unit` each, whatever the resolution.
    Some(y * unit)
  } else {
    when e is {
      Final(Yes) -> Some(y * unit)
      Final(No) -> Some(n * unit)
      Final(VoidOutcome) -> Some(( y + n ) * unit / 2)
      TimedOut -> Some(( y + n ) * unit / 2)
      Pending -> None
    }
  }
}

/// True once the market's payout rule is fixed (resolved or timed out).
pub fn is_final(e: Effective) -> Bool {
  when e is {
    Final(_) -> True
    TimedOut -> True
    Pending -> False
  }
}

/// Numeric tag of an outcome, used by vectors and traces.
pub fn outcome_tag(o: Outcome) -> Int {
  when o is {
    Yes -> 1
    No -> 0
    VoidOutcome -> 2
  }
}
