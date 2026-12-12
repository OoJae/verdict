//// Combo tickets: the types and the pure settlement rule of the `combo`
//// validator. A maker quotes "every leg ends on its side" at a fixed price,
//// with its stake locked in full; a taker takes the whole quote with its own
//// stake; the legs' final results decide who gets the pot. Pure functions,
//// shared by the validator and the property tests in `verdict/combo_props`.
//// See `combo` in spec/verdict.md §5.

use aiken/collection/list
use cardano/address.{Address}
use cardano/transaction.{OutputReference}
use verdict/tokens.{wf_addr}
use verdict/types.{
  AssetClass, Effective, Final, Outcome, Pending, TimedOut, VoidOutcome,
}

/// One leg: market `market_id` must end on `side` (Yes or No).
pub type Leg {
  market_id: ByteArray,
  side: Outcome,
}

/// What a Void leg does to a ticket none of whose legs missed.
pub type OnVoid {
  /// Any Void leg refunds both stakes.
  RefundAll
  /// A Void leg is left out and the others decide; if every leg is Void,
  /// both stakes are refunded.
  DropLeg
}

/// Set when a quote is taken: who took it, and the quote it came from, so
/// one ticket can never stand for two quotes.
pub type Taken {
  taker: Address,
  quote: OutputReference,
}

/// A quote (`taken = None`) or a ticket (`taken = Some(..)`). The maker wins
/// the pot unless every leg ends on its side; the taker wins it if they all
/// do. Each party also leaves `deposit` lovelace, which always goes back to
/// it.
pub type ComboDatum {
  maker: Address,
  legs: List<Leg>,
  on_void: OnVoid,
  /// The asset both stakes are in: a native asset, never lovelace.
  stake: AssetClass,
  maker_stake: Int,
  taker_stake: Int,
  /// Lovelace each party leaves with the ticket, returned to it in every case.
  deposit: Int,
  /// Last POSIX time (ms) a take may be valid until.
  take_until: Int,
  /// Until then the legs decide the ticket; after it, both stakes go back.
  settle_by: Int,
  taken: Option<Taken>,
}

pub type ComboSpend {
  /// Anyone takes the whole quote; output `out_ix` is the ticket.
  Take { out_ix: Int, taker: Address }
  /// The maker takes back a quote nobody took.
  Cancel
  /// Anyone settles a ticket the legs decide; outputs `maker_ix` and
  /// `taker_ix` pay the two parties.
  Settle { maker_ix: Int, taker_ix: Int }
  /// After `settle_by`, anyone returns both stakes.
  Expire { maker_ix: Int, taker_ix: Int }
}

pub type Party {
  Maker
  Taker
}

/// The inline datum of a settlement output. It names the ticket and the
/// party, so one output can never pay two obligations.
pub type ComboPaid {
  ticket: OutputReference,
  party: Party,
}

/// A leg as a settlement reads it.
pub type LegResult {
  /// Final on the leg's side.
  Hit
  /// Final on the other side.
  Miss
  /// Final Void, or timed out (which pays like Void in the pool).
  LegVoid
  /// Not final yet, or its market was not read.
  Unknown
}

pub type Decision {
  MakerWins
  TakerWins
  Refund
}

/// The most legs a quote may have: each is a reference input read twice
/// (on take and on settle), and eight fit one transaction with room to spare.
pub const max_legs: Int = 8

/// CB8: a leg's result from its market's effective resolution.
pub fn leg_result(e: Effective, side: Outcome) -> LegResult {
  when e is {
    Final(o) ->
      if o == VoidOutcome {
        LegVoid
      } else if o == side {
        Hit
      } else {
        Miss
      }
    TimedOut -> LegVoid
    Pending -> Unknown
  }
}

/// CB9: who the legs say gets the pot, or None while they do not say yet.
/// A miss decides at once, whatever the other legs read, so an early
/// settlement can never be contradicted by a later one. A ticket with no
/// legs is never decided by them.
pub fn decide(results: List<LegResult>, on_void: OnVoid) -> Option<Decision> {
  if results == [] {
    None
  } else if list.has(results, Miss) {
    Some(MakerWins)
  } else if list.has(results, Unknown) {
    None
  } else if list.all(results, fn(r) { r == Hit }) {
    Some(TakerWins)
  } else {
    when on_void is {
      RefundAll -> Some(Refund)
      DropLeg ->
        if list.has(results, Hit) {
          Some(TakerWins)
        } else {
          Some(Refund)
        }
    }
  }
}

/// CB10: the stake each party is paid, (maker, taker). They add up to the pot.
pub fn shares(d: Decision, maker_stake: Int, taker_stake: Int) -> (Int, Int) {
  when d is {
    MakerWins -> (maker_stake + taker_stake, 0)
    TakerWins -> (0, maker_stake + taker_stake)
    Refund -> (maker_stake, taker_stake)
  }
}

fn distinct(ids: List<ByteArray>) -> Bool {
  when ids is {
    [] -> True
    [x, ..rest] -> !list.has(rest, x) && distinct(rest)
  }
}

/// CB1: 1 to `max_legs` legs, each on Yes or No, no market twice.
pub fn legs_ok(legs: List<Leg>) -> Bool {
  let n = list.length(legs)
  and {
    n >= 1,
    n <= max_legs,
    list.all(legs, fn(l) { l.side != VoidOutcome }),
    distinct(list.map(legs, fn(l) { l.market_id })),
  }
}

/// CB1: the terms a quote must have to be taken.
pub fn terms_ok(d: ComboDatum) -> Bool {
  and {
    wf_addr(d.maker),
    d.stake.policy != "",
    d.maker_stake > 0,
    d.taker_stake > 0,
    d.deposit > 0,
    legs_ok(d.legs),
  }
}
