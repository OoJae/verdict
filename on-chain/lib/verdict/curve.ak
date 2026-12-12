//// Types and the trade rule of `curve`: one maker's YES and NO of one market,
//// quoted at every size by a constant product with a fee, in a single UTxO.
//// The curve trades YES for NO and back; collateral comes in or goes out
//// through the market's own complete sets (mint or burn) in the same
//// transaction. See `curve` in spec/verdict.md §5.

use cardano/address.{Credential}
use cardano/assets.{PolicyId, add, lovelace_of, quantity_of, without_lovelace}
use cardano/transaction.{InlineDatum, Output, OutputReference}
use verdict/tokens.{no_name, yes_name}

pub type CurveDatum {
  /// Who may close (withdraw or re-price) the curve.
  owner: Credential,
  /// The market whose YES and NO the curve holds.
  market_id: ByteArray,
  /// The fee on what a trade pays in, in basis points (0 to `max_fee_bps`).
  fee_bps: Int,
  /// The curve input this continuation came from (None when opened).
  prev_input: Option<OutputReference>,
}

pub type CurveRedeemer {
  /// CV2-CV5: anyone trades; `out_ix` is the continuation output.
  Trade { out_ix: Int }
  /// CV1: the owner takes the curve back.
  Close
}

/// The highest fee a curve may charge: 10% of what a trade pays in.
pub const max_fee_bps: Int = 1_000

const bps: Int = 10_000

/// CV5: a move of the reserves from `x` YES and `y` NO to `x2` and `y2` is
/// allowed when both reserves stay positive and the product of the new
/// reserves, each less the fee on what was paid into it, is at least the old
/// product. Exact integer arithmetic: no division, so no rounding, and a trade
/// split into several can never take more than the trade made at once.
pub fn holds_invariant(x: Int, y: Int, x2: Int, y2: Int, fee_bps: Int) -> Bool {
  let in_x =
    if x2 > x {
      x2 - x
    } else {
      0
    }
  let in_y =
    if y2 > y {
      y2 - y
    } else {
      0
    }
  and {
    fee_bps >= 0,
    fee_bps <= max_fee_bps,
    x > 0,
    y > 0,
    x2 > 0,
    y2 > 0,
    ( x2 * bps - in_x * fee_bps ) * ( y2 * bps - in_y * fee_bps ) >= x * y * bps * bps,
  }
}

/// CV2, CV3 and CV5 for one curve input `own` (at `own_ref`) and its
/// continuation `cont`. Positions are read under `pool_policy` by the names
/// of the datum's market, so another market's tokens never count.
pub fn trade_ok(
  d: CurveDatum,
  own_ref: OutputReference,
  own: Output,
  cont: Output,
  pool_policy: PolicyId,
) -> Bool {
  let yes = yes_name(d.market_id)
  let no = no_name(d.market_id)
  let next: Data = CurveDatum { ..d, prev_input: Some(own_ref) }
  let x = quantity_of(own.value, pool_policy, yes)
  let y = quantity_of(own.value, pool_policy, no)
  let x2 = quantity_of(cont.value, pool_policy, yes)
  let y2 = quantity_of(cont.value, pool_policy, no)
  // Everything but lovelace, YES and NO is carried over unchanged.
  let expected =
    without_lovelace(own.value)
      |> add(pool_policy, yes, x2 - x)
      |> add(pool_policy, no, y2 - y)
  and {
    // CV2: same full address, no reference script, datum chained to this input.
    cont.address == own.address,
    cont.reference_script == None,
    cont.datum == InlineDatum(next),
    // CV3: only this market's YES and NO move; lovelace never decreases.
    without_lovelace(cont.value) == expected,
    lovelace_of(cont.value) >= lovelace_of(own.value),
    // CV5
    holds_invariant(x, y, x2, y2, d.fee_bps),
  }
}
