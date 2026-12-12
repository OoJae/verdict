//// Validator-level tests for `derived` (spec/verdict.md §5): markets whose
//// resolver is other markets. Each case is a base transaction the handler
//// accepts plus a mutation it rejects, either by returning False (`!..`) or
//// by failing an `expect` (a `fail` test).
////
//// The base: the fixture market, whose resolver is a `derived` instance, is
//// proposed with the legs A, B (and C) read as reference inputs. The
//// proposal is valid from 1_000. A leg `Proposed { .., finalize_after: 900 }`
//// is final by then; one with `finalize_after: 1_200` is still in its
//// challenge window. The last tests run `outcome` on the same transaction.

use aiken/builtin
use aiken/collection/list
use aiken/fuzz
use aiken/interval
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{from_lovelace}
use cardano/certificate.{
  DelegateBlockProduction, DelegateCredential, RegisterCredential,
  UnregisterCredential,
}
use cardano/transaction.{
  Input, Output, OutputReference, Redeemer, ScriptPurpose, Spend, Transaction,
  placeholder,
}
use derived
use outcome
use verdict/derive.{AllOf, Formula, Given, Leg, determined}
use verdict/fixtures.{
  key_a, key_b, market, market_id, open_market, outcome_hash, settings_name,
  settings_policy,
}
use verdict/types.{
  Decided, Disputed, MarketDatum, No, Open, Outcome, OutcomeSpend,
  ProposeResolution, Proposed, Single, Status, Veto, VoidOutcome, Yes,
}
use verdict/vtest.{
  attacker_key, beacon_value, input, lookalike_policy, market_output, min_ada,
  oref, output, tx_b, tx_c,
}

const derived_hash: ByteArray =
  #"dededededededededededededededededededededededededededededede"

const a: ByteArray =
  #"aa00000000000000000000000000000000000000000000000000000000000001"

const b: ByteArray =
  #"bb00000000000000000000000000000000000000000000000000000000000002"

const c: ByteArray =
  #"cc00000000000000000000000000000000000000000000000000000000000003"

// ------------------------------------------------------------------ formulas

fn combo() -> Formula {
  AllOf([Leg(a, Yes), Leg(b, Yes)])
}

/// "ADA between 0.11 and 0.13": the "above 0.11" market (a) ends Yes and
/// the "above 0.13" market (b) ends No.
fn range() -> Formula {
  AllOf([Leg(a, Yes), Leg(b, No)])
}

/// If a ends Yes, as b ends; otherwise Void.
fn given() -> Formula {
  Given { condition: Leg(a, Yes), market: b }
}

// ------------------------------------------------------------------ legs

fn leg_datum(m: ByteArray, s: Status) -> MarketDatum {
  MarketDatum { ..market(s), market_id: m }
}

fn ix(m: ByteArray) -> Int {
  if m == a {
    1
  } else if m == b {
    2
  } else {
    3
  }
}

/// Leg `m` with status `s`, as a reference input: at the outcome address,
/// holding its beacon.
fn leg(m: ByteArray, s: Status) -> Input {
  input(oref(tx_c, ix(m)), market_output(leg_datum(m, s)))
}

fn yes() -> Status {
  Decided { outcome: Yes }
}

fn no() -> Status {
  Decided { outcome: No }
}

fn void() -> Status {
  Decided { outcome: VoidOutcome }
}

/// Open past its own resolution timeout (500) at the lower bound 1_000.
fn timed_out(m: ByteArray) -> Input {
  input(
    oref(tx_c, ix(m)),
    market_output(MarketDatum { ..leg_datum(m, Open), resolution_timeout: 500 }),
  )
}

// ------------------------------------------------------------------ transactions

fn derived_market(status: Status) -> MarketDatum {
  MarketDatum {
    ..open_market(),
    resolver: Single(Script(derived_hash)),
    resolution_timeout: 3_000,
    status,
  }
}

fn market_ref() -> OutputReference {
  oref(tx_b, 0)
}

fn spend(r: OutputReference, s: OutcomeSpend) -> Pair<ScriptPurpose, Redeemer> {
  let d: Data = s
  Pair(Spend(r), d)
}

/// The derived market is proposed `o`, with `legs` read by reference.
fn propose(o: Outcome, legs: List<Input>) -> Transaction {
  let md = derived_market(Open)
  Transaction {
    ..placeholder,
    inputs: [input(market_ref(), market_output(md))],
    reference_inputs: legs,
    outputs: [
      market_output(
        MarketDatum {
          ..md,
          status: Proposed { outcome: o, finalize_after: 1_600 },
        },
      ),
    ],
    redeemers: [
      spend(market_ref(), ProposeResolution { outcome: o, out_ix: 0 }),
    ],
    withdrawals: [Pair(Script(derived_hash), 0)],
    validity_range: interval.between(1_000, 1_500),
  }
}

fn run(f: Formula, tx: Transaction) -> Bool {
  derived.derived.withdraw(outcome_hash, f, Void, Script(derived_hash), tx)
}

// ======================================== combos

test dv_combo_both_yes_proposes_yes() {
  run(
    combo(),
    propose(
      Yes,
      [leg(a, yes()), leg(b, Proposed { outcome: Yes, finalize_after: 900 })],
    ),
  )
}

test dv_combo_one_no_proposes_no_before_the_other_leg_is_known() {
  // b is not read at all: a's No decides the combo.
  run(combo(), propose(No, [leg(a, no())]))
}

test dv_combo_a_void_leg_proposes_void() {
  run(combo(), propose(VoidOutcome, [leg(a, yes()), leg(b, void())]))
}

test dv_combo_no_outranks_void() {
  let legs = [leg(a, no()), leg(b, void())]
  and {
    run(combo(), propose(No, legs)),
    !run(combo(), propose(VoidOutcome, legs)),
  }
}

test dv_combo_of_eight_legs() {
  let ids = list.map(
    [1, 2, 3, 4, 5, 6, 7, 8],
    fn(n) {
      builtin.cons_bytearray(
        n,
        #"ee000000000000000000000000000000000000000000000000000000000000",
      )
    },
  )
  let f = AllOf(list.map(ids, fn(m) { Leg(m, Yes) }))
  let legs = list.indexed_map(
    ids,
    fn(i, m) { input(oref(tx_c, 10 + i), market_output(leg_datum(m, yes()))) },
  )
  run(f, propose(Yes, legs))
}

// ======================================== ranges

test dv_range_inside_proposes_yes() {
  run(range(), propose(Yes, [leg(a, yes()), leg(b, no())]))
}

test dv_range_above_the_top_proposes_no() {
  // "above 0.13" ended Yes: the price is not inside the range.
  run(range(), propose(No, [leg(b, yes())]))
}

test dv_range_below_the_bottom_proposes_no() {
  run(range(), propose(No, [leg(a, no())]))
}

test dv_range_inside_proposed_no_rejected() {
  !run(range(), propose(No, [leg(a, yes()), leg(b, no())]))
}

// ======================================== conditionals

test dv_given_condition_met_takes_the_market_outcome() {
  and {
    run(given(), propose(No, [leg(a, yes()), leg(b, no())])),
    run(given(), propose(Yes, [leg(a, yes()), leg(b, yes())])),
    run(given(), propose(VoidOutcome, [leg(a, yes()), leg(b, void())])),
  }
}

test dv_given_condition_not_met_is_void() {
  and {
    run(given(), propose(VoidOutcome, [leg(a, no())])),
    run(given(), propose(VoidOutcome, [leg(a, void())])),
    run(given(), propose(VoidOutcome, [leg(a, no()), leg(b, yes())])),
  }
}

test dv3_given_condition_not_met_market_outcome_rejected() {
  // a ended No, so the market is Void whatever b says.
  !run(given(), propose(Yes, [leg(a, no()), leg(b, yes())]))
}

test dv3_given_condition_not_known_rejected() {
  // Only the market is read: with its condition unknown, a conditional gives
  // nothing, not Void, whatever the market says.
  let legs = [leg(b, yes())]
  !run(given(), propose(VoidOutcome, legs)) && !run(given(), propose(Yes, legs)) && !run(
    given(),
    propose(No, legs),
  )
}

test dv3_given_market_not_known_rejected() {
  let legs = [leg(a, yes())]
  !run(given(), propose(Yes, legs)) && !run(given(), propose(No, legs)) && !run(
    given(),
    propose(VoidOutcome, legs),
  )
}

// ======================================== timed-out and lapsed legs

test dv_timed_out_leg_counts_as_void() {
  and {
    run(combo(), propose(VoidOutcome, [timed_out(a), leg(b, yes())])),
    run(combo(), propose(No, [timed_out(a), leg(b, no())])),
    run(given(), propose(VoidOutcome, [timed_out(a)])),
  }
}

test dv_dispute_nobody_decided_counts_as_void() {
  // Disputed with decide_by 900: lapsed to Void by the lower bound 1_000.
  run(
    combo(),
    propose(
      VoidOutcome,
      [leg(a, Disputed { proposed: Yes, decide_by: 900 }), leg(b, yes())],
    ),
  )
}

// ======================================== DV3: the outcome must be the formula's

test dv3_wrong_outcome_rejected() {
  let legs = [leg(a, yes()), leg(b, yes())]
  !run(combo(), propose(No, legs)) && !run(combo(), propose(VoidOutcome, legs))
}

test dv3_combo_yes_with_a_leg_unknown_rejected() {
  let legs = [leg(a, yes())]
  !run(combo(), propose(Yes, legs)) && !run(combo(), propose(VoidOutcome, legs))
}

test dv3_combo_void_with_a_leg_unknown_rejected() {
  !run(combo(), propose(VoidOutcome, [leg(a, void())]))
}

// ======================================== DV2: a leg must be final

test dv2_leg_in_its_challenge_window_rejected() {
  !run(
    combo(),
    propose(
      Yes,
      [leg(a, yes()), leg(b, Proposed { outcome: Yes, finalize_after: 1_200 })],
    ),
  )
}

test dv2_leg_final_at_exactly_its_finalize_after() {
  run(
    combo(),
    propose(
      Yes,
      [leg(a, yes()), leg(b, Proposed { outcome: Yes, finalize_after: 1_000 })],
    ),
  )
}

test dv2_leg_proposed_no_in_its_challenge_window_rejected() {
  // A pending No cannot decide the combo early.
  !run(
    combo(),
    propose(No, [leg(a, Proposed { outcome: No, finalize_after: 1_200 })]),
  )
}

test dv2_open_leg_rejected() {
  !run(combo(), propose(Yes, [leg(a, yes()), leg(b, Open)])) && !run(
    combo(),
    propose(VoidOutcome, [leg(a, yes()), leg(b, Open)]),
  )
}

test dv2_disputed_leg_before_decide_by_rejected() {
  !run(
    combo(),
    propose(
      VoidOutcome,
      [leg(a, yes()), leg(b, Disputed { proposed: Yes, decide_by: 1_200 })],
    ),
  )
}

test dv2_without_a_lower_bound_rejected() {
  // A proposal final by time is pending without a lower bound.
  !run(
    combo(),
    Transaction {
      ..propose(
        Yes,
        [leg(a, yes()), leg(b, Proposed { outcome: Yes, finalize_after: 900 })],
      ),
      validity_range: interval.everything,
    },
  )
}

// ======================================== DV2: a leg must be authentic

test dv2_forged_leg_without_its_beacon_rejected() {
  // The right datum at the outcome address, without the market's beacon.
  let forged = input(
    oref(tx_c, 2),
    output(vtest.outcome_addr(), from_lovelace(min_ada), leg_datum(b, yes())),
  )
  !run(combo(), propose(Yes, [leg(a, yes()), forged]))
}

test dv2_forged_leg_at_another_address_rejected() {
  // The datum and the beacon at a key address.
  let forged = input(
    oref(tx_c, 2),
    output(
      Address {
        payment_credential: VerificationKey(attacker_key),
        stake_credential: None,
      },
      beacon_value(b),
      leg_datum(b, yes()),
    ),
  )
  !run(combo(), propose(Yes, [leg(a, yes()), forged]))
}

test dv2_lookalike_beacon_rejected() {
  // A token named like b's beacon under another policy, at the outcome address.
  let forged = input(
    oref(tx_c, 2),
    output(
      vtest.outcome_addr(),
      from_lovelace(min_ada) |> assets.add(lookalike_policy, b, 1),
      leg_datum(b, yes()),
    ),
  )
  !run(combo(), propose(Yes, [leg(a, yes()), forged]))
}

test dv2_leg_from_another_deployment_rejected() {
  // b as another deployment's market: its own outcome address and beacon.
  let foreign = input(
    oref(tx_c, 2),
    output(
      address.from_script(lookalike_policy),
      from_lovelace(min_ada) |> assets.add(lookalike_policy, b, 1),
      leg_datum(b, yes()),
    ),
  )
  !run(combo(), propose(Yes, [leg(a, yes()), foreign]))
}

test dv2_leg_holding_a_beacon_its_datum_does_not_name_fails() fail {
  // b's beacon with a datum that names c.
  let odd = input(
    oref(tx_c, 2),
    market_output(leg_datum(c, yes())) |> with_beacon(b),
  )
  run(combo(), propose(Yes, [leg(a, yes()), odd]))
}

fn with_beacon(o: Output, m: ByteArray) -> Output {
  Output { ..o, value: beacon_value(m) }
}

test dv2_leg_spent_not_referenced_fails() fail {
  // b spent rather than read: it has no redeemer here, so the scan of the
  // outcome inputs fails.
  let tx = propose(Yes, [leg(a, yes())])
  run(
    combo(),
    Transaction { ..tx, inputs: list.concat(tx.inputs, [leg(b, yes())]) },
  )
}

// ======================================== DV1: exactly one proposal

test dv1_no_proposal_fails() fail {
  let tx = Transaction {
    ..propose(Yes, [leg(a, yes()), leg(b, yes())]),
    redeemers: [spend(market_ref(), Veto { out_ix: 0 })],
  }
  run(combo(), tx)
}

test dv1_market_only_read_fails() fail {
  let tx = Transaction {
    ..propose(Yes, [leg(a, yes()), leg(b, yes())]),
    inputs: [],
    redeemers: [],
  }
  run(combo(), tx)
}

test dv1_two_proposals_fail() fail {
  // One run of the credential cannot propose two markets at once.
  let second = MarketDatum { ..derived_market(Open), market_id: c }
  let r2 = oref(tx_b, 1)
  let tx = propose(Yes, [leg(a, yes()), leg(b, yes())])
  run(
    combo(),
    Transaction {
      ..tx,
      inputs: [
        input(market_ref(), market_output(derived_market(Open))),
        input(r2, market_output(second)),
      ],
      redeemers: [
        spend(market_ref(), ProposeResolution { outcome: Yes, out_ix: 0 }),
        spend(r2, ProposeResolution { outcome: No, out_ix: 1 }),
      ],
    },
  )
}

test dv1_proposal_without_its_beacon_fails() fail {
  // The proposed input is at the outcome address with the market's datum,
  // but holds no beacon: it is not a market, so it is not a proposal.
  let tx = propose(Yes, [leg(a, yes()), leg(b, yes())])
  run(
    combo(),
    Transaction {
      ..tx,
      inputs: [
        input(
          market_ref(),
          output(
            vtest.outcome_addr(),
            from_lovelace(min_ada),
            derived_market(Open),
          ),
        ),
      ],
    },
  )
}

test dv1_a_veto_alongside_is_not_a_second_proposal() {
  // Only ProposeResolution spends count: a second market vetoed in the same
  // transaction leaves one proposal, and the instance accepts it.
  let second = MarketDatum {
    ..derived_market(Proposed { outcome: No, finalize_after: 1_600 }),
    market_id: c,
  }
  let r2 = oref(tx_b, 1)
  let tx = propose(Yes, [leg(a, yes()), leg(b, yes())])
  run(
    combo(),
    Transaction {
      ..tx,
      inputs: [
        input(market_ref(), market_output(derived_market(Open))),
        input(r2, market_output(second)),
      ],
      redeemers: [
        spend(market_ref(), ProposeResolution { outcome: Yes, out_ix: 0 }),
        spend(r2, Veto { out_ix: 1 }),
      ],
    },
  )
}

test dv1_market_off_the_outcome_address_fails() fail {
  // A copy of the derived market at a key address is not a market.
  let tx = propose(Yes, [leg(a, yes()), leg(b, yes())])
  run(
    combo(),
    Transaction {
      ..tx,
      inputs: [
        input(
          market_ref(),
          output(
            fixtures.key_addr(key_b),
            beacon_value(market_id),
            derived_market(Open),
          ),
        ),
      ],
    },
  )
}

// ======================================== DV4: the formula

fn yes_legs() -> List<Input> {
  [leg(a, yes()), leg(b, yes()), leg(c, yes())]
}

test dv4_empty_combo_fails() fail {
  // Vacuously "every leg Yes": refused, or anyone could propose Yes at once.
  run(AllOf([]), propose(Yes, []))
}

test dv4_void_side_fails() fail {
  run(AllOf([Leg(a, Yes), Leg(b, VoidOutcome)]), propose(Yes, yes_legs()))
}

test dv4_void_condition_side_fails() fail {
  run(
    Given { condition: Leg(a, VoidOutcome), market: b },
    propose(VoidOutcome, yes_legs()),
  )
}

test dv4_market_named_twice_fails() fail {
  run(AllOf([Leg(a, Yes), Leg(a, Yes)]), propose(Yes, yes_legs()))
}

test dv4_condition_is_the_market_fails() fail {
  run(Given { condition: Leg(a, Yes), market: a }, propose(Yes, yes_legs()))
}

test dv4_short_market_id_fails() fail {
  run(AllOf([Leg(#"aa00", Yes)]), propose(Yes, yes_legs()))
}

test dv4_void_side_with_a_void_leg_fails() fail {
  // Only DV4 refuses this: leg b "on Void" ended Void, so without the side
  // check every leg would be on its side and Yes would be accepted.
  run(
    AllOf([Leg(a, Yes), Leg(b, VoidOutcome)]),
    propose(Yes, [leg(a, yes()), leg(b, void())]),
  )
}

test dv4_short_market_id_with_its_leg_present_fails() fail {
  // Only DV4 refuses this: a leg holding the short id's beacon is read, and
  // without the 32-byte check it would decide Yes.
  run(
    AllOf([Leg(#"aa00", Yes)]),
    propose(
      Yes,
      [input(oref(tx_c, 9), market_output(leg_datum(#"aa00", yes())))],
    ),
  )
}

test dv4_one_leg_combo_accepts() {
  // Control for the two above: the same transaction with a well-formed id.
  run(AllOf([Leg(a, Yes)]), propose(Yes, [leg(a, yes())]))
}

test dv4_nine_legs_fail() fail {
  let ids = list.map(
    [1, 2, 3, 4, 5, 6, 7, 8, 9],
    fn(n) {
      builtin.cons_bytearray(
        n,
        #"ee000000000000000000000000000000000000000000000000000000000000",
      )
    },
  )
  let legs = list.indexed_map(
    ids,
    fn(i, m) { input(oref(tx_c, 10 + i), market_output(leg_datum(m, yes()))) },
  )
  run(AllOf(list.map(ids, fn(m) { Leg(m, Yes) })), propose(Yes, legs))
}

// ======================================== DV5: publish

fn run_publish(cert: certificate.Certificate) -> Bool {
  derived.derived.publish(outcome_hash, combo(), Void, cert, placeholder)
}

test dv5_register() {
  run_publish(
    RegisterCredential { credential: Script(derived_hash), deposit: Never },
  )
}

test dv5_deregister_rejected() {
  !run_publish(
    UnregisterCredential { credential: Script(derived_hash), refund: Never },
  )
}

test dv5_delegate_rejected() {
  !run_publish(
    DelegateCredential {
      credential: Script(derived_hash),
      delegate: DelegateBlockProduction { stake_pool: key_a },
    },
  )
}

// ======================================== the composition, both validators

fn run_outcome(md: MarketDatum, r: OutcomeSpend, tx: Transaction) -> Bool {
  outcome.outcome.spend(
    settings_policy,
    settings_name,
    Some(md),
    r,
    market_ref(),
    tx,
  )
}

test composed_derived_proposal_resolves_the_market() {
  let tx = propose(Yes, [leg(a, yes()), leg(b, yes())])
  and {
    run_outcome(
      derived_market(Open),
      ProposeResolution { outcome: Yes, out_ix: 0 },
      tx,
    ),
    run(combo(), tx),
  }
}

test composed_market_rejects_a_proposal_without_the_credential() {
  !run_outcome(
    derived_market(Open),
    ProposeResolution { outcome: Yes, out_ix: 0 },
    Transaction {
      ..propose(Yes, [leg(a, yes()), leg(b, yes())]),
      withdrawals: [],
    },
  )
}

test pr3_another_derived_instance_does_not_authorize() {
  // A52: an instance the attacker registered, whose own leg (c) ended Yes,
  // runs in a proposal of the market, whose resolver is another instance
  // with legs a and b still open. The attacker's instance accepts, as its
  // formula is decided; the market's own instance is not run, and the market
  // refuses the proposal because its resolver did not authorize it (PR3).
  let other: ByteArray = #"0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f"
  let tx = Transaction {
    ..propose(Yes, [leg(a, Open), leg(b, Open), leg(c, yes())]),
    withdrawals: [Pair(Script(other), 0)],
  }
  and {
    derived.derived.withdraw(
      outcome_hash,
      AllOf([Leg(c, Yes)]),
      Void,
      Script(other),
      tx,
    ),
    !run(combo(), tx),
    !run_outcome(
      derived_market(Open),
      ProposeResolution { outcome: Yes, out_ix: 0 },
      tx,
    ),
  }
}

test composed_market_rejects_a_second_proposal() {
  // Once proposed, the market is no longer Open (PR1): the legs cannot
  // propose it again.
  !run_outcome(
    derived_market(Proposed { outcome: Yes, finalize_after: 1_600 }),
    ProposeResolution { outcome: Yes, out_ix: 0 },
    propose(Yes, [leg(a, yes()), leg(b, yes())]),
  )
}

// ======================================== property

fn any_result() -> Fuzzer<Option<Outcome>> {
  fuzz.one_of([None, Some(Yes), Some(No), Some(VoidOutcome)])
}

fn results3() -> Fuzzer<(Option<Outcome>, Option<Outcome>, Option<Outcome>)> {
  fuzz.map3(any_result(), any_result(), any_result(), fn(x, y, z) { (x, y, z) })
}

fn lookup(rs: (Option<Outcome>, Option<Outcome>, Option<Outcome>)) {
  fn(m: ByteArray) {
    if m == a {
      rs.1st
    } else if m == b {
      rs.2nd
    } else {
      rs.3rd
    }
  }
}

/// Learning a leg's result never changes an outcome the formula has
/// decided: whatever is unknown, filling it in either keeps the decision or
/// decides what was undecided. So no proposer can pick an outcome by leaving
/// legs out, and two proposers can never prove different outcomes.
test prop_dv3_decided_outcomes_never_change(
  (known, full) via fuzz.both(results3(), results3()),
) {
  // `full` agrees with `known` wherever `known` is known.
  let pick = fn(k, f) {
    when k is {
      None -> f
      _ -> k
    }
  }
  let filled = (
    pick(known.1st, full.1st),
    pick(known.2nd, full.2nd),
    pick(known.3rd, full.3rd),
  )
  list.all(
    [combo(), range(), given(), AllOf([Leg(a, Yes), Leg(b, No), Leg(c, Yes)])],
    fn(f) {
      when determined(f, lookup(known)) is {
        None -> True
        decided -> determined(f, lookup(filled)) == decided
      }
    },
  )
}
