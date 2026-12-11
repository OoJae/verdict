//// The L1 venue: limit orders on YES/NO positions (or any two native
//// assets). An order offers one exact asset for another at a fixed price;
//// anyone may fill it at that price or better, and only its owner may cancel
//// it. No fee is taken and proceeds stay in the order until the owner
//// cancels. See spec/verdict.md §5 (order) and design §B.8.

use cardano/address.{Credential}
use cardano/assets.{Assets, add, lovelace_of, quantity_of, without_lovelace}
use cardano/transaction.{InlineDatum, Output, OutputReference}
use verdict/types.{AssetClass}

pub type OrderDatum {
  owner: Credential,
  /// The asset the order gives away.
  offer: AssetClass,
  /// The asset it takes in return.
  ask: AssetClass,
  /// Price of one `offer` unit in `ask` units: `price_num / price_den`.
  price_num: Int,
  price_den: Int,
  /// Smallest amount of `offer` one fill may take, unless it takes all.
  min_fill: Int,
  /// Last POSIX time (ms) a fill may be valid until.
  valid_until: Option<Int>,
  /// The order input this continuation came from (None when placed).
  prev_input: Option<OutputReference>,
}

pub type OrderRedeemer {
  /// F1-F5: `out_ix` is the continuation output.
  Fill { out_ix: Int }
  /// F6: the owner takes the order back.
  Cancel
}

fn amount(v: Assets, a: AssetClass) -> Int {
  quantity_of(v, a.policy, a.name)
}

/// F1-F4 for one order input `own` (at `own_ref`) and its continuation `cont`.
/// `hi` is the transaction's finite upper bound, if any (F5).
pub fn fill_ok(
  d: OrderDatum,
  own_ref: OutputReference,
  own: Output,
  cont: Output,
  hi: Option<Int>,
) -> Bool {
  let next: Data = OrderDatum { ..d, prev_input: Some(own_ref) }
  let taken = amount(own.value, d.offer) - amount(cont.value, d.offer)
  let given = amount(cont.value, d.ask) - amount(own.value, d.ask)
  // Everything but lovelace, offer and ask is carried over unchanged.
  let expected = without_lovelace(own.value)
    |> add(d.offer.policy, d.offer.name, -taken)
    |> add(d.ask.policy, d.ask.name, given)
  and {
    // Both sides are native assets, and they differ.
    d.offer.policy != "",
    d.ask.policy != "",
    d.offer != d.ask,
    // F1: same full address, no reference script, datum chained to this input.
    cont.address == own.address,
    cont.reference_script == None,
    cont.datum == InlineDatum(next),
    // F2: only offer decreases, only ask increases, lovelace never decreases.
    without_lovelace(cont.value) == expected,
    lovelace_of(cont.value) >= lovelace_of(own.value),
    // F3: a positive fill at the order's positive price or better. A
    // non-positive price would let a filler take earlier proceeds.
    d.price_num > 0,
    d.price_den > 0,
    taken > 0,
    given * d.price_den >= taken * d.price_num,
    // F4: at least min_fill, or the whole remaining offer.
    or {
      taken >= d.min_fill,
      amount(cont.value, d.offer) == 0,
    },
    // F5: a fill must end by valid_until.
    when d.valid_until is {
      None -> True
      Some(t) ->
        when hi is {
          Some(h) -> h <= t
          None -> False
        }
    },
  }
}
