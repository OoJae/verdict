//// `combo`: combo tickets that settle on Verdict results.
////
//// A maker posts a quote, "every one of these legs ends on its side, paying
//// `maker_stake` to `taker_stake`", with its stake locked in full. Anyone
//// takes the whole quote with one signature, locking its own stake: the
//// quote becomes a ticket. Each leg's market is then read by reference, as
//// `when_verdict` reads one, and the legs decide who gets the pot. Anyone may
//// submit the settlement, and it pays the datum's addresses, so nobody has
//// to claim:
////
//// - a leg missed: the maker wins the pot, at once;
//// - every leg hit: the taker wins it;
//// - a Void (or timed-out) leg: both stakes go back, or with `DropLeg` the
////   other legs decide;
//// - nobody settled by `settle_by`: both stakes go back.
////
//// The take checks that every leg is a live market whose trading is still
//// open when the quote stops being takeable, and whose result will be final,
//// and still readable, at least `settle_window` before `settle_by`.
//// It reads no Settings and takes no fee, like the order venue. See `combo`
//// in spec/verdict.md §5.

use aiken/collection/list
use cardano/address.{Address, Script}
use cardano/assets.{
  PolicyId, from_asset, lovelace_of, quantity_of, without_lovelace,
}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
}
use contracts_library/authorization.{is_authorized}
use verdict/combo.{
  Cancel, ComboDatum, ComboPaid, ComboSpend, Decision, Expire, Leg, LegResult,
  Maker, Refund, Settle, Take, Taken, Taker, Unknown, decide, leg_result, shares,
  terms_ok,
} as cb
use verdict/phase.{effective, holds, lower, upper}
use verdict/tokens.{wf_addr}
use verdict/types.{MarketDatum, Open}

/// The datum of market `id`, when a reference input at the outcome address
/// holds its beacon (exactly as `when_verdict` reads a market). None when no
/// reference input holds it there. The beacon is minted once, into a market
/// output whose datum names it, and only ever moves with that datum.
fn market_of(
  refs: List<Input>,
  outcome_policy: PolicyId,
  id: ByteArray,
) -> Option<MarketDatum> {
  when
    list.find(
      refs,
      fn(i) {
        i.output.address.payment_credential == Script(outcome_policy) && quantity_of(
          i.output.value,
          outcome_policy,
          id,
        ) == 1
      },
    )
  is {
    None -> None
    Some(i) -> {
      expect InlineDatum(raw) = i.output.datum
      expect md: MarketDatum = raw
      expect md.market_id == id
      Some(md)
    }
  }
}

/// CB4: the leg's market is live, the quote stops being takeable by the
/// leg's trading cutoff, and its result will be final, and still readable,
/// for at least `settle_window` before `settle_by`. With CB3 no take is valid
/// after any leg's cutoff, so nobody takes a quote once a leg's answer can be
/// known, and no leg can have timed out (or been proposed) by then. Every
/// market is final by `resolution_timeout + 2·challenge_window` (a proposal
/// by the timeout, a veto inside its window, a decision before `decide_by`),
/// and it can be retired only after its claim deadline.
fn live_leg(
  refs: List<Input>,
  outcome_policy: PolicyId,
  settle_window: Int,
  take_until: Int,
  settle_by: Int,
  leg: Leg,
) -> Bool {
  expect Some(md) = market_of(refs, outcome_policy, leg.market_id)
  and {
    md.status == Open,
    take_until <= md.cutoff,
    md.resolution_timeout + 2 * md.challenge_window + settle_window <= settle_by,
    settle_by <= md.claim_deadline,
  }
}

/// CB8: the leg as the market reads at `lo`; Unknown when it is not read.
fn read_leg(
  refs: List<Input>,
  outcome_policy: PolicyId,
  lo: Option<Int>,
  leg: Leg,
) -> LegResult {
  when market_of(refs, outcome_policy, leg.market_id) is {
    None -> Unknown
    Some(md) ->
      leg_result(effective(md.status, md.resolution_timeout, lo), leg.side)
  }
}

/// Output `ix` pays `to` its deposit and at least `amount` of the stake, and
/// names this ticket and party.
fn paid(
  outputs: List<Output>,
  ix: Int,
  to: Address,
  d: ComboDatum,
  amount: Int,
  tag: ComboPaid,
) -> Bool {
  expect Some(out) = list.at(outputs, ix)
  and {
    out.address == to,
    out.datum == InlineDatum(tag),
    lovelace_of(out.value) >= d.deposit,
    quantity_of(out.value, d.stake.policy, d.stake.name) >= amount,
  }
}

/// CB10: both parties are paid their shares under `decision`.
fn pays(
  outputs: List<Output>,
  own_ref: OutputReference,
  d: ComboDatum,
  taker: Address,
  decision: Decision,
  maker_ix: Int,
  taker_ix: Int,
) -> Bool {
  let (to_maker, to_taker) = shares(decision, d.maker_stake, d.taker_stake)
  and {
    paid(
      outputs,
      maker_ix,
      d.maker,
      d,
      to_maker,
      ComboPaid { ticket: own_ref, party: Maker },
    ),
    paid(
      outputs,
      taker_ix,
      taker,
      d,
      to_taker,
      ComboPaid { ticket: own_ref, party: Taker },
    ),
  }
}

validator combo(outcome_policy: PolicyId, settle_window: Int) {
  spend(
    datum: Option<ComboDatum>,
    redeemer: ComboSpend,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(d) = datum
    when redeemer is {
      // CB1-CB5: anyone takes the whole quote into one ticket.
      Take { out_ix, taker } -> {
        expect None = d.taken
        expect Some(own) = find_input(self.inputs, own_ref)
        expect Some(out) = list.at(self.outputs, out_ix)
        let ticket: Data = ComboDatum {
          ..d,
          taken: Some(Taken { taker, quote: own_ref }),
        }
        and {
          // CB1
          terms_ok(d),
          // CB2: the quote holds what it says, and nothing else.
          lovelace_of(own.output.value) == d.deposit,
          without_lovelace(own.output.value) == from_asset(
            d.stake.policy,
            d.stake.name,
            d.maker_stake,
          ),
          // CB3
          holds(upper(self.validity_range), fn(h) { h <= d.take_until }),
          // CB4
          list.all(
            d.legs,
            fn(leg) {
              live_leg(
                self.reference_inputs,
                outcome_policy,
                settle_window,
                d.take_until,
                d.settle_by,
                leg,
              )
            },
          ),
          // CB5: the ticket names the taker and this quote, and holds both
          // deposits and both stakes, nothing else.
          wf_addr(taker),
          out.address == own.output.address,
          out.reference_script == None,
          out.datum == InlineDatum(ticket),
          lovelace_of(out.value) == 2 * d.deposit,
          without_lovelace(out.value) == from_asset(
            d.stake.policy,
            d.stake.name,
            d.maker_stake + d.taker_stake,
          ),
        }
      }
      // CB6: only the maker, and only before a take.
      Cancel -> and {
          d.taken == None,
          is_authorized(
            d.maker.payment_credential,
            self.extra_signatories,
            self.withdrawals,
          ),
        }
      // CB7-CB10: anyone settles a ticket the legs decide.
      Settle { maker_ix, taker_ix } -> {
        expect Some(Taken { taker, .. }) = d.taken
        let lo = lower(self.validity_range)
        let results = list.map(
          d.legs,
          fn(leg) { read_leg(self.reference_inputs, outcome_policy, lo, leg) },
        )
        expect Some(decision) = decide(results, d.on_void)
        and {
          holds(upper(self.validity_range), fn(h) { h <= d.settle_by }),
          pays(self.outputs, own_ref, d, taker, decision, maker_ix, taker_ix),
        }
      }
      // CB11: after settle_by, anyone returns both stakes.
      Expire { maker_ix, taker_ix } -> {
        expect Some(Taken { taker, .. }) = d.taken
        and {
          holds(lower(self.validity_range), fn(l) { l > d.settle_by }),
          pays(self.outputs, own_ref, d, taker, Refund, maker_ix, taker_ix),
        }
      }
    }
  }

  else(_) {
    fail
  }
}
