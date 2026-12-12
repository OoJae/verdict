//// Derived markets: a market whose outcome follows from other markets'
//// final results. Pure functions for the `derived` validator; see `derived`
//// in spec/verdict.md §5.
////
//// A leg is read exactly as `when_verdict` reads a market: a reference input
//// at the outcome address holding exactly one beacon `market_id`, with an
//// inline `MarketDatum` naming that market. Its result is its effective
//// resolution at the transaction's lower bound, the one the pool pays by.

use aiken/builtin
use aiken/collection/list
use cardano/address.{Script}
use cardano/assets.{PolicyId, quantity_of}
use cardano/transaction.{InlineDatum, Input, Transaction}
use contracts_library/dao/utils.{spend_redeemer}
use verdict/phase.{effective}
use verdict/types.{
  Final, MarketDatum, No, Outcome, OutcomeSpend, Pending, ProposeResolution,
  TimedOut, VoidOutcome, Yes,
}

/// The most legs a combo may have.
pub const max_legs: Int = 8

/// A market of this deployment, and the side the formula asks of it (Yes or
/// No).
pub type Leg {
  market_id: ByteArray,
  side: Outcome,
}

/// How a derived market's outcome follows from its legs.
pub type Formula {
  /// A combo: Yes when every leg ends on its side; No as soon as one leg
  /// ends on the other side; otherwise (every leg final, none on the other
  /// side, at least one Void) Void. A range is a combo of two threshold
  /// markets: "above low" on Yes and "above high" on No.
  AllOf { legs: List<Leg> }
  /// A conditional: if `condition` ends on its side, the outcome is
  /// `market`'s (Yes, No or Void); if it ends otherwise, Void.
  Given { condition: Leg, market: ByteArray }
}

fn is_side(o: Outcome) -> Bool {
  o == Yes || o == No
}

/// The other side of Yes or No.
fn opposite(o: Outcome) -> Outcome {
  if o == Yes {
    No
  } else {
    Yes
  }
}

/// Every market id the formula names, in order.
pub fn market_ids(f: Formula) -> List<ByteArray> {
  when f is {
    AllOf { legs } -> list.map(legs, fn(l) { l.market_id })
    Given { condition, market } -> [condition.market_id, market]
  }
}

/// DV4: one to `max_legs` combo legs, sides Yes or No, 32-byte market ids,
/// no market named twice.
pub fn well_formed(f: Formula) -> Bool {
  let ids = market_ids(f)
  and {
    when f is {
      AllOf { legs } -> and {
          legs != [],
          list.length(legs) <= max_legs,
          list.all(legs, fn(l) { is_side(l.side) }),
        }
      Given { condition, .. } -> is_side(condition.side)
    },
    list.all(ids, fn(m) { builtin.length_of_bytearray(m) == 32 }),
    list.length(list.unique(ids)) == list.length(ids),
  }
}

/// DV2: the result of market `m` as a reference input shows it at the lower
/// bound `lo`. `None` when no reference input holds its beacon at the
/// outcome address, or when it is still pending. A market that timed out
/// Open counts as Void: its tokens pay as Void's do (K7, K8).
pub fn leg_result(
  outcome_policy: PolicyId,
  reference_inputs: List<Input>,
  lo: Option<Int>,
  m: ByteArray,
) -> Option<Outcome> {
  when
    list.find(
      reference_inputs,
      fn(i) {
        i.output.address.payment_credential == Script(outcome_policy) && quantity_of(
          i.output.value,
          outcome_policy,
          m,
        ) == 1
      },
    )
  is {
    None -> None
    Some(market) -> {
      expect InlineDatum(raw) = market.output.datum
      expect md: MarketDatum = raw
      expect md.market_id == m
      when effective(md.status, md.resolution_timeout, lo) is {
        Final(o) -> Some(o)
        TimedOut -> Some(VoidOutcome)
        Pending -> None
      }
    }
  }
}

/// DV3: the outcome the formula gives from the legs' results, or `None`
/// while what is known does not decide it. Knowing more legs never changes
/// a decided outcome, so a proposer cannot pick one by leaving legs out.
pub fn determined(
  f: Formula,
  result: fn(ByteArray) -> Option<Outcome>,
) -> Option<Outcome> {
  when f is {
    AllOf { legs } -> {
      let reads = list.map(legs, fn(l) { (l.side, result(l.market_id)) })
      if list.any(reads, fn(r) { r.2nd == Some(opposite(r.1st)) }) {
        Some(No)
      } else if list.all(reads, fn(r) { r.2nd == Some(r.1st) }) {
        Some(Yes)
      } else if list.all(reads, fn(r) { r.2nd != None }) {
        Some(VoidOutcome)
      } else {
        None
      }
    }
    Given { condition, market } ->
      when result(condition.market_id) is {
        None -> None
        Some(c) ->
          if c == condition.side {
            result(market)
          } else {
            Some(VoidOutcome)
          }
      }
  }
}

/// The markets this transaction proposes: every input at the outcome
/// address spent with `ProposeResolution`, as `(market_id, outcome)`. A
/// market is known by its beacon, so its datum's id is checked against it.
pub fn proposals(
  outcome_policy: PolicyId,
  self: Transaction,
) -> List<(ByteArray, Outcome)> {
  list.foldr(
    self.inputs,
    [],
    fn(i, acc) {
      if i.output.address.payment_credential == Script(outcome_policy) {
        expect r: OutcomeSpend = spend_redeemer(self, i.output_reference)
        when r is {
          ProposeResolution { outcome, .. } -> {
            expect InlineDatum(d) = i.output.datum
            expect md: MarketDatum = d
            expect
              quantity_of(i.output.value, outcome_policy, md.market_id) == 1
            [(md.market_id, outcome), ..acc]
          }
          _ -> acc
        }
      } else {
        acc
      }
    },
  )
}
