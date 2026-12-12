//// Range events: one question split into N outcomes, priced as one market and
//// settled from linked binary markets. The types and the pure kernel of the
//// `event` validator: event ids, position names, the result rule (ER2-ER5),
//// payouts and the event case table (EK1-EK9). See `event` in
//// spec/verdict.md §5.

use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/primitive/bytearray
use cardano/address.{Address}
use cardano/assets.{AssetName}
use cardano/transaction.{OutputReference}
use contracts_library/dao/utils.{token_name_from_ref}
use verdict/phase.{fee, holds}
use verdict/types.{AssetClass, Effective, Final, Pending, TimedOut, VoidOutcome, Yes}

/// An event has at least 2 and at most this many outcomes.
pub const max_outcomes: Int = 8

/// Prefixed to the seed's hash, so an event id is never a market id.
pub const event_domain: ByteArray = "verdict/event"

/// How the linked binary markets map to the event's outcomes.
pub type EventKind {
  /// N ranges split by N - 1 ascending thresholds. Linked market i asks
  /// "at or above threshold i?". Outcome k: the k lowest answer Yes, the rest No.
  Ranges
  /// N options. Linked market i asks "is it option i?". Outcome k: market k
  /// alone answers Yes.
  Options
}

/// The immutable terms of an event, the inline datum of its vault. The vault
/// holds the event's beacon, so these terms were checked at creation.
pub type EventDatum {
  event_id: ByteArray,
  question_hash: ByteArray,
  kind: EventKind,
  /// The linked binary markets, in order: N - 1 for Ranges, N for Options.
  markets: List<ByteArray>,
  collateral: AssetClass,
  unit: Int,
  cutoff: Int,
  claim_deadline: Int,
  mint_fee_bps: Int,
  creator_share_bps: Int,
  fee_address: Address,
  creator: Address,
}

pub type EventMint {
  /// Mint the beacon of a new event, named after a spent seed.
  CreateEvent { seed: OutputReference, out_ix: Int }
  /// Mint or burn positions of `event_id` (and burn its beacon on sweep).
  Positions { event_id: ByteArray }
}

pub type EventSpend {
  /// Mint, burn or redeem positions; the vault continues at output `out_ix`.
  EventAccount { out_ix: Int }
  /// After the claim deadline: split the residual and burn the beacon.
  EventSweep
}

/// The event's result, from its linked markets.
pub type EventResult {
  /// Outcome k won.
  Winner(Int)
  /// Every outcome pays 1/N of the unit.
  EventVoid
  /// Some linked market is not final yet.
  EventPending
}

/// The event id: a domain-separated hash of the seed's market-style name, so
/// it can never equal a market id made from the same seed.
pub fn event_id_of(seed: OutputReference) -> ByteArray {
  blake2b_256(bytearray.concat(event_domain, token_name_from_ref(seed)))
}

/// N, the number of outcomes.
pub fn outcome_count(ed: EventDatum) -> Int {
  let k = list.length(ed.markets)
  when ed.kind is {
    Ranges -> k + 1
    Options -> k
  }
}

/// Position name of outcome `k` of event `e`: the byte k, then the leading 30
/// bytes of `e`. 31 bytes long, so it can never be a 32-byte beacon name.
pub fn outcome_name(event_id: ByteArray, k: Int) -> AssetName {
  bytearray.push(bytearray.take(event_id, 30), k)
}

/// The position names of an event with `n` outcomes, in outcome order.
pub fn outcome_names(event_id: ByteArray, n: Int) -> List<AssetName> {
  list.map(list.range(0, n - 1), fn(k) { outcome_name(event_id, k) })
}

/// True when the list holds no two equal elements.
pub fn distinct(xs: List<ByteArray>) -> Bool {
  when xs is {
    [] -> True
    [x, ..rest] -> !list.has(rest, x) && distinct(rest)
  }
}

fn all_equal(xs: List<Int>) -> Bool {
  when xs is {
    [] -> True
    [x, ..rest] -> list.all(rest, fn(y) { y == x })
  }
}

// ------------------------------------------------------------------ result

/// The event's result from its linked markets' effective resolutions, in
/// market order (ER2-ER5). Pending until every linked market is final; Void
/// if any is Void or timed out, or if the answers fit no single outcome.
pub fn result_of(kind: EventKind, linked: List<Effective>) -> EventResult {
  if list.any(linked, fn(e) { e == Pending }) {
    EventPending
  } else if list.any(
    linked,
    fn(e) { e == TimedOut || e == Final(VoidOutcome) },
  ) {
    EventVoid
  } else {
    let yes = list.map(linked, fn(e) { e == Final(Yes) })
    when kind is {
      Ranges -> {
        // Yes for the k lowest thresholds and No for the rest: range k.
        let k = list.length(list.take_while(yes, fn(b) { b }))
        if list.all(list.drop(yes, k), fn(b) { !b }) {
          Winner(k)
        } else {
          EventVoid
        }
      }
      Options ->
        when list.index_of(yes, True) is {
          Some(k) ->
            if list.count(yes, fn(b) { b }) == 1 {
              Winner(k)
            } else {
              EventVoid
            }
          None -> EventVoid
        }
    }
  }
}

// ------------------------------------------------------------------ payouts

/// Collateral owed for burning `burnt` (one count per outcome, each at least
/// 0) under result `r`. Complete sets pay `unit` each whatever the result;
/// otherwise the winner pays `unit` per token and Void pays
/// `floor(total * unit / N)`. `None`: not payable yet.
pub fn payout(r: EventResult, unit: Int, burnt: List<Int>) -> Option<Int> {
  if all_equal(burnt) {
    when burnt is {
      [sets, ..] -> Some(sets * unit)
      [] -> None
    }
  } else {
    when r is {
      Winner(w) ->
        when list.at(burnt, w) is {
          Some(b) -> Some(b * unit)
          None -> None
        }
      EventVoid ->
        Some(list.foldl(burnt, 0, fn(b, acc) { acc + b }) * unit / list.length(
          burnt,
        ))
      EventPending -> None
    }
  }
}

// ------------------------------------------------------------------ case table

/// Every label the event case table assigns (EK1-EK9).
pub type EventLabel {
  EkAfterDeadline
  EkMixed
  EkMintUnequal
  EkMint
  EkMintLate
  EkBurnSet
  EkRedeem
  EkUnpairedPending
  EkTouch
}

/// What the vault's spend handler observed in one transaction.
pub type EventObservation {
  /// Signed quantity of each outcome minted, in outcome order (negative: burnt).
  minted: List<Int>,
  /// Collateral out minus collateral in.
  delta: Int,
  /// Finite lower validity bound, if any.
  lo: Option<Int>,
  /// Finite upper validity bound, if any.
  hi: Option<Int>,
}

/// The label before any linked market is read: an unpaired burn is `EkRedeem`
/// here, and becomes `EkUnpairedPending` once the result says so.
fn shape(ed: EventDatum, ob: EventObservation) -> EventLabel {
  let qs = ob.minted
  if !holds(ob.hi, fn(h) { h <= ed.claim_deadline }) {
    EkAfterDeadline
  } else if list.any(qs, fn(q) { q > 0 }) {
    if list.any(qs, fn(q) { q < 0 }) {
      EkMixed
    } else if !all_equal(qs) {
      EkMintUnequal
    } else if holds(ob.hi, fn(h) { h <= ed.cutoff }) {
      EkMint
    } else {
      EkMintLate
    }
  } else if list.any(qs, fn(q) { q < 0 }) {
    if all_equal(qs) {
      EkBurnSet
    } else {
      EkRedeem
    }
  } else {
    EkTouch
  }
}

/// Classify an observation under result `r`. Total: exactly one label for
/// every input (property P18).
pub fn classify(ed: EventDatum, ob: EventObservation, r: EventResult) -> EventLabel {
  when shape(ed, ob) is {
    EkRedeem ->
      if r == EventPending {
        EkUnpairedPending
      } else {
        EkRedeem
      }
    label -> label
  }
}

/// The requirement of the event case table. `result` reads the linked markets
/// and runs only for an unpaired burn; `mint_extra` (Settings not paused) runs
/// only for a mint, so exits never depend on Settings.
pub fn account_ok(
  ed: EventDatum,
  ob: EventObservation,
  result: fn() -> EventResult,
  mint_extra: fn() -> Bool,
) -> Bool {
  when shape(ed, ob) is {
    EkMint ->
      when ob.minted is {
        [k, ..] ->
          mint_extra() && ob.delta >= k * ed.unit + fee(
            k,
            ed.unit,
            ed.mint_fee_bps,
          )
        [] -> False
      }
    EkBurnSet ->
      when ob.minted is {
        [q, ..] -> ob.delta >= q * ed.unit
        [] -> False
      }
    EkRedeem ->
      when payout(result(), ed.unit, list.map(ob.minted, fn(q) { -q })) is {
        Some(owed) -> ob.delta >= -owed
        None -> False
      }
    _ -> False
  }
}
