//// Validator-level tests for `combo` (spec/verdict.md §5). Each rule has a
//// base transaction the handler accepts plus mutations it rejects, either by
//// returning False (`!..`) or by failing an `expect` (a `fail` test).
////
//// The quote: three legs (m1 Yes, m2 Yes, m3 No) on fixture markets
//// (timeout 2_000, challenge window 100, claim deadline 5_000), 50 tUSD from
//// the maker against 10 from the taker (pays 5 to 1), a 2 ADA deposit each,
//// takeable until 900, decided by the legs until 4_000. With a settle window
//// of 1_000, `settle_by` may be anywhere in [3_200, 5_000].

use aiken/collection/list
use aiken/interval.{Interval}
use aiken/primitive/bytearray
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{Assets, add, from_lovelace}
use cardano/transaction.{
  Input, Output, OutputReference, Transaction, placeholder,
}
use combo
use verdict/combo.{
  Cancel, ComboDatum, ComboPaid, ComboSpend, DropLeg, Expire, Leg, Maker, Party,
  RefundAll, Settle, Take, Taken, Taker,
} as cb
use verdict/fixtures.{key_addr, market, outcome_hash, tusd, tusd_policy}
use verdict/types.{
  AssetClass, Decided, Disputed, MarketDatum, No, Open, Proposed, Status,
  VoidOutcome, Yes,
}
use verdict/vtest.{
  attacker_key, beacon_value, input, junk_policy, lookalike_policy, oref, output,
  plain_output, tx_a, tx_b, tx_c, wallet_input,
}

const combo_hash: ByteArray =
  #"c0b0c0b0c0b0c0b0c0b0c0b0c0b0c0b0c0b0c0b0c0b0c0b0c0b0c0b0"

const window: Int = 1_000

const maker_key: ByteArray =
  #"3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a"

const taker_key: ByteArray =
  #"4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b"

const m1: ByteArray =
  #"1111111111111111111111111111111111111111111111111111111111111111"

const m2: ByteArray =
  #"2222222222222222222222222222222222222222222222222222222222222222"

const m3: ByteArray =
  #"3333333333333333333333333333333333333333333333333333333333333333"

const maker_stake: Int = 50_000_000

const taker_stake: Int = 10_000_000

const deposit: Int = 2_000_000

const settle_by: Int = 4_000

// ------------------------------------------------------------------ parties

fn maker_addr() -> Address {
  key_addr(maker_key)
}

fn taker_addr() -> Address {
  Address {
    payment_credential: VerificationKey(taker_key),
    stake_credential: Some(Inline(VerificationKey(taker_key))),
  }
}

fn attacker_addr() -> Address {
  key_addr(attacker_key)
}

fn combo_addr() -> Address {
  address.from_script(combo_hash)
}

// ------------------------------------------------------------------ datums

fn legs() -> List<Leg> {
  [
    Leg { market_id: m1, side: Yes },
    Leg { market_id: m2, side: Yes },
    Leg { market_id: m3, side: No },
  ]
}

fn quote() -> ComboDatum {
  ComboDatum {
    maker: maker_addr(),
    legs: legs(),
    on_void: RefundAll,
    stake: tusd(),
    maker_stake,
    taker_stake,
    deposit,
    take_until: 900,
    settle_by,
    taken: None,
  }
}

fn quote_oref() -> OutputReference {
  oref(tx_a, 0)
}

fn ticket_oref() -> OutputReference {
  oref(tx_a, 7)
}

fn ticket_of(q: ComboDatum) -> ComboDatum {
  ComboDatum {
    ..q,
    taken: Some(Taken { taker: taker_addr(), quote: quote_oref() }),
  }
}

fn ticket() -> ComboDatum {
  ticket_of(quote())
}

// ------------------------------------------------------------------ values

fn value(lovelace: Int, stake: Int) -> Assets {
  if stake == 0 {
    from_lovelace(lovelace)
  } else {
    from_lovelace(lovelace) |> add(tusd_policy, "tUSD", stake)
  }
}

fn quote_value() -> Assets {
  value(deposit, maker_stake)
}

fn ticket_value() -> Assets {
  value(2 * deposit, maker_stake + taker_stake)
}

// ------------------------------------------------------------------ markets

fn leg_market(id: ByteArray, s: Status) -> MarketDatum {
  MarketDatum { ..market(s), market_id: id }
}

fn market_out(id: ByteArray, s: Status) -> Output {
  output(address.from_script(outcome_hash), beacon_value(id), leg_market(id, s))
}

fn leg_ref(ix: Int, id: ByteArray, s: Status) -> Input {
  input(oref(tx_b, ix), market_out(id, s))
}

fn open_legs() -> List<Input> {
  [leg_ref(0, m1, Open), leg_ref(1, m2, Open), leg_ref(2, m3, Open)]
}

/// The three legs read as `s1`, `s2`, `s3`.
fn legs_as(s1: Status, s2: Status, s3: Status) -> List<Input> {
  [leg_ref(0, m1, s1), leg_ref(1, m2, s2), leg_ref(2, m3, s3)]
}

// ------------------------------------------------------------------ runners

fn run(
  d: ComboDatum,
  r: ComboSpend,
  own: OutputReference,
  tx: Transaction,
) -> Bool {
  combo.combo.spend(outcome_hash, window, Some(d), r, own, tx)
}

fn take(tx: Transaction) -> Bool {
  run(quote(), Take { out_ix: 0, taker: taker_addr() }, quote_oref(), tx)
}

fn take_as(d: ComboDatum, tx: Transaction) -> Bool {
  run(d, Take { out_ix: 0, taker: taker_addr() }, quote_oref(), tx)
}

fn settle(tx: Transaction) -> Bool {
  run(ticket(), Settle { maker_ix: 0, taker_ix: 1 }, ticket_oref(), tx)
}

fn settle_as(d: ComboDatum, tx: Transaction) -> Bool {
  run(d, Settle { maker_ix: 0, taker_ix: 1 }, ticket_oref(), tx)
}

fn expire(tx: Transaction) -> Bool {
  run(ticket(), Expire { maker_ix: 0, taker_ix: 1 }, ticket_oref(), tx)
}

// --------------------------------------------------------------- base transactions

fn quote_input_of(d: ComboDatum, v: Assets) -> Input {
  input(quote_oref(), output(combo_addr(), v, d))
}

fn ticket_output_of(d: ComboDatum, v: Assets) -> Output {
  output(combo_addr(), v, d)
}

/// The taker takes the quote, valid until 900 (= take_until).
fn take_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      quote_input_of(quote(), quote_value()),
      wallet_input(oref(tx_c, 1), taker_key),
    ],
    reference_inputs: open_legs(),
    outputs: [ticket_output_of(ticket(), ticket_value())],
    validity_range: interval.between(800, 900),
  }
}

fn pay(to: Address, lovelace: Int, stake: Int, party: Party) -> Output {
  output(to, value(lovelace, stake), ComboPaid { ticket: ticket_oref(), party })
}

/// The payouts when the maker wins, the taker wins, and both are refunded.
fn maker_wins() -> List<Output> {
  [
    pay(maker_addr(), deposit, maker_stake + taker_stake, Maker),
    pay(taker_addr(), deposit, 0, Taker),
  ]
}

fn taker_wins() -> List<Output> {
  [
    pay(maker_addr(), deposit, 0, Maker),
    pay(taker_addr(), deposit, maker_stake + taker_stake, Taker),
  ]
}

fn refunded() -> List<Output> {
  [
    pay(maker_addr(), deposit, maker_stake, Maker),
    pay(taker_addr(), deposit, taker_stake, Taker),
  ]
}

fn ticket_input() -> Input {
  input(ticket_oref(), ticket_output_of(ticket(), ticket_value()))
}

/// A settlement reading `refs`, paying `outs`, valid in [3_000, 3_500].
fn settle_tx(refs: List<Input>, outs: List<Output>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [ticket_input()],
    reference_inputs: refs,
    outputs: outs,
    validity_range: interval.between(3_000, 3_500),
  }
}

fn all_hit() -> List<Input> {
  legs_as(
    Decided { outcome: Yes },
    Decided { outcome: Yes },
    Decided { outcome: No },
  )
}

fn expire_tx(range: Interval) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [ticket_input()],
    outputs: refunded(),
    validity_range: range,
  }
}

// ================================================================ Take

test take_quote() {
  take(take_tx())
}

test take_quote_any_time_up_to_take_until() {
  // Any lower bound, as long as the upper bound is at most take_until.
  take(Transaction { ..take_tx(), validity_range: interval.between(0, 900) })
}

// --------------------------------------------------------------- CB1: terms

test cb1_ada_as_the_stake_rejected() {
  // CB2 refuses this too (a value without its lovelace never holds lovelace),
  // so terms_ok's own check is tested directly in verdict/combo_props.
  let q = ComboDatum { ..quote(), stake: AssetClass { policy: "", name: "" } }
  !take_as(
    q,
    Transaction {
      ..take_tx(),
      inputs: [quote_input_of(q, from_lovelace(deposit + maker_stake))],
      outputs: [
        ticket_output_of(
          ticket_of(q),
          from_lovelace(2 * deposit + maker_stake + taker_stake),
        ),
      ],
    },
  )
}

test cb1_zero_taker_stake_rejected() {
  let q = ComboDatum { ..quote(), taker_stake: 0 }
  !take_as(
    q,
    Transaction {
      ..take_tx(),
      outputs: [ticket_output_of(ticket_of(q), value(2 * deposit, maker_stake))],
    },
  )
}

test cb1_negative_maker_stake_rejected() {
  let q = ComboDatum { ..quote(), maker_stake: -1, taker_stake: 60_000_001 }
  !take_as(
    q,
    Transaction {
      ..take_tx(),
      inputs: [quote_input_of(q, value(deposit, -1))],
      outputs: [ticket_output_of(ticket_of(q), ticket_value())],
    },
  )
}

test cb1_zero_deposit_rejected() {
  let q = ComboDatum { ..quote(), deposit: 0 }
  !take_as(
    q,
    Transaction {
      ..take_tx(),
      inputs: [quote_input_of(q, value(0, maker_stake))],
      outputs: [
        ticket_output_of(ticket_of(q), value(0, maker_stake + taker_stake)),
      ],
    },
  )
}

fn with_legs(ls: List<Leg>, refs: List<Input>) -> Bool {
  let q = ComboDatum { ..quote(), legs: ls }
  take_as(
    q,
    Transaction {
      ..take_tx(),
      inputs: [quote_input_of(q, quote_value())],
      reference_inputs: refs,
      outputs: [ticket_output_of(ticket_of(q), ticket_value())],
    },
  )
}

test cb1_a_leg_on_void_rejected() {
  !with_legs(
    [
      Leg { market_id: m1, side: Yes },
      Leg { market_id: m2, side: VoidOutcome },
      Leg { market_id: m3, side: No },
    ],
    open_legs(),
  )
}

test cb1_a_market_twice_rejected() {
  !with_legs(
    [Leg { market_id: m1, side: Yes }, Leg { market_id: m1, side: No }],
    open_legs(),
  )
}

test cb1_no_legs_rejected() {
  !with_legs([], open_legs())
}

fn ids(n: Int) -> List<ByteArray> {
  if n == 0 {
    []
  } else {
    [
      bytearray.push(
        #"00000000000000000000000000000000000000000000000000000000000000",
        n,
      ),
      ..ids(n - 1)
    ]
  }
}

fn many(n: Int) -> Bool {
  let ms = ids(n)
  with_legs(
    list.map(ms, fn(id) { Leg { market_id: id, side: Yes } }),
    list.indexed_map(ms, fn(i, id) { leg_ref(i, id, Open) }),
  )
}

test cb1_one_leg_accepted() {
  many(1)
}

test cb1_eight_legs_accepted() {
  many(8)
}

test cb1_nine_legs_rejected() {
  !many(9)
}

test cb1_malformed_maker_rejected() {
  let q = ComboDatum {
    ..quote(),
    maker: key_addr(
      #"3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a",
    ),
  }
  !take_as(
    q,
    Transaction {
      ..take_tx(),
      inputs: [quote_input_of(q, quote_value())],
      outputs: [ticket_output_of(ticket_of(q), ticket_value())],
    },
  )
}

// --------------------------------------------------------------- CB2: the quote's value

test cb2_quote_short_of_its_stake_rejected() {
  !take(
    Transaction {
      ..take_tx(),
      inputs: [
        quote_input_of(quote(), value(deposit, maker_stake - 1)),
        wallet_input(oref(tx_c, 1), taker_key),
      ],
      outputs: [
        ticket_output_of(
          ticket(),
          value(2 * deposit, maker_stake + taker_stake - 1),
        ),
      ],
    },
  )
}

test cb2_quote_with_more_lovelace_than_its_deposit_rejected() {
  // The extra lovelace would leave with the taker.
  !take(
    Transaction {
      ..take_tx(),
      inputs: [
        quote_input_of(quote(), value(deposit + 1, maker_stake)),
        wallet_input(oref(tx_c, 1), taker_key),
      ],
    },
  )
}

test cb2_quote_with_a_junk_token_rejected() {
  !take(
    Transaction {
      ..take_tx(),
      inputs: [
        quote_input_of(quote(), quote_value() |> add(junk_policy, "junk", 1)),
        wallet_input(oref(tx_c, 1), taker_key),
      ],
    },
  )
}

// --------------------------------------------------------------- CB3: take_until (A82)

test a82_take_after_take_until_rejected() {
  !take(Transaction { ..take_tx(), validity_range: interval.between(800, 901) })
}

test a82_take_without_an_upper_bound_rejected() {
  !take(Transaction { ..take_tx(), validity_range: interval.after(800) })
}

// --------------------------------------------------------------- CB4: live legs (A83, A86)

fn with_refs(refs: List<Input>) -> Bool {
  take(Transaction { ..take_tx(), reference_inputs: refs })
}

test a83_leg_without_its_beacon_rejected() fail {
  with_refs(
    [
      leg_ref(0, m1, Open),
      input(
        oref(tx_b, 1),
        output(
          address.from_script(outcome_hash),
          from_lovelace(2_000_000),
          leg_market(m2, Open),
        ),
      ),
      leg_ref(2, m3, Open),
    ],
  )
}

test a83_leg_beacon_at_another_address_rejected() fail {
  with_refs(
    [
      leg_ref(0, m1, Open),
      input(
        oref(tx_b, 1),
        output(attacker_addr(), beacon_value(m2), leg_market(m2, Open)),
      ),
      leg_ref(2, m3, Open),
    ],
  )
}

test a83_leg_beacon_under_a_lookalike_policy_rejected() fail {
  with_refs(
    [
      leg_ref(0, m1, Open),
      input(
        oref(tx_b, 1),
        output(
          address.from_script(outcome_hash),
          from_lovelace(2_000_000) |> add(lookalike_policy, m2, 1),
          leg_market(m2, Open),
        ),
      ),
      leg_ref(2, m3, Open),
    ],
  )
}

test a83_leg_datum_naming_another_market_rejected() fail {
  with_refs(
    [
      leg_ref(0, m1, Open),
      input(
        oref(tx_b, 1),
        output(
          address.from_script(outcome_hash),
          beacon_value(m2),
          leg_market(m1, Open),
        ),
      ),
      leg_ref(2, m3, Open),
    ],
  )
}

test a83_leg_missing_rejected() fail {
  with_refs([leg_ref(0, m1, Open), leg_ref(2, m3, Open)])
}

test a83_leg_spent_not_referenced_rejected() fail {
  let tx = take_tx()
  take(
    Transaction {
      ..tx,
      inputs: [leg_ref(1, m2, Open), ..tx.inputs],
      reference_inputs: [leg_ref(0, m1, Open), leg_ref(2, m3, Open)],
    },
  )
}

test cb4_leg_already_proposed_rejected() {
  !with_refs(
    legs_as(Open, Proposed { outcome: Yes, finalize_after: 1_500 }, Open),
  )
}

test cb4_leg_already_decided_rejected() {
  !with_refs(legs_as(Open, Open, Decided { outcome: No }))
}

fn settle_by_at(t: Int) -> Bool {
  let q = ComboDatum { ..quote(), settle_by: t }
  take_as(
    q,
    Transaction {
      ..take_tx(),
      inputs: [quote_input_of(q, quote_value())],
      outputs: [ticket_output_of(ticket_of(q), ticket_value())],
    },
  )
}

test cb4_settle_by_at_both_ends_accepted() {
  // timeout 2_000 + 2 x window 100 + settle window 1_000; claim deadline 5_000.
  settle_by_at(3_200) && settle_by_at(5_000)
}

test a86_settle_by_inside_the_settle_window_rejected() {
  // A maker could otherwise let the refund open before the legs are final.
  !settle_by_at(3_199)
}

test a86_settle_by_past_a_leg_claim_deadline_rejected() {
  // The leg's creator could retire it before the ticket is settled.
  !settle_by_at(5_001)
}

test a86_settle_by_past_one_leg_claim_deadline_rejected() {
  let early = MarketDatum { ..leg_market(m3, Open), claim_deadline: 3_900 }
  !with_refs(
    [
      leg_ref(0, m1, Open),
      leg_ref(1, m2, Open),
      input(
        oref(tx_b, 2),
        output(address.from_script(outcome_hash), beacon_value(m3), early),
      ),
    ],
  )
}

// --------------------------------------------------------------- CB4: no take after a leg's cutoff (A94)

/// A take of `q`, valid in [`lo`, `hi`], reading `refs`.
fn take_of_at(q: ComboDatum, lo: Int, hi: Int, refs: List<Input>) -> Bool {
  take_as(
    q,
    Transaction {
      ..take_tx(),
      inputs: [
        quote_input_of(q, quote_value()),
        wallet_input(oref(tx_c, 1), taker_key),
      ],
      reference_inputs: refs,
      outputs: [ticket_output_of(ticket_of(q), ticket_value())],
      validity_range: interval.between(lo, hi),
    },
  )
}

fn take_until_at(take_until: Int, lo: Int, hi: Int, refs: List<Input>) -> Bool {
  take_of_at(ComboDatum { ..quote(), take_until }, lo, hi, refs)
}

/// The three legs, with m2's trading closing at `cutoff` (the others at 1_000).
fn m2_cutoff_at(cutoff: Int) -> List<Input> {
  let early = MarketDatum { ..leg_market(m2, Open), cutoff }
  [
    leg_ref(0, m1, Open),
    input(
      oref(tx_b, 1),
      output(address.from_script(outcome_hash), beacon_value(m2), early),
    ),
    leg_ref(2, m3, Open),
  ]
}

test cb4_take_until_at_every_leg_cutoff_accepted() {
  // Every fixture leg's trading closes at 1_000.
  take_until_at(1_000, 800, 1_000, open_legs())
}

test cb4_take_until_at_the_earliest_leg_cutoff_accepted() {
  take_until_at(900, 800, 900, m2_cutoff_at(900))
}

test a94_take_until_past_one_leg_cutoff_rejected() {
  // m2's trading closes at 899 and the quote is takeable until 900. Even a
  // take valid only until 850 is refused: the terms are what is checked.
  !take_until_at(900, 800, 850, m2_cutoff_at(899))
}

test a94_take_after_every_leg_cutoff_rejected() {
  // From 1_000 (= resolve_after) a leg's answer can be known.
  !take_until_at(1_800, 1_500, 1_800, open_legs())
}

test a94_take_after_a_leg_timed_out_rejected() {
  // The legs still say Open, but each has read TimedOut (Void) since 2_000:
  // under DropLeg the taker would get 5 to 1 on fewer legs, knowing it.
  !take_of_at(
    ComboDatum { ..quote(), on_void: DropLeg, take_until: 2_500 },
    2_100,
    2_500,
    open_legs(),
  )
}

test a94_take_until_after_settle_by_rejected() {
  // It would make a ticket refundable at once.
  !take_until_at(4_500, 4_100, 4_500, open_legs())
}

// --------------------------------------------------------------- CB5: the ticket (A84, A85)

fn with_ticket(o: Output) -> Bool {
  take(Transaction { ..take_tx(), outputs: [o] })
}

test a84_ticket_naming_another_maker_rejected() {
  !with_ticket(
    ticket_output_of(
      ComboDatum { ..ticket(), maker: attacker_addr() },
      ticket_value(),
    ),
  )
}

test a84_ticket_with_other_stakes_rejected() {
  !with_ticket(
    ticket_output_of(
      ComboDatum {
        ..ticket(),
        maker_stake: 10_000_000,
        taker_stake: 50_000_000,
      },
      ticket_value(),
    ),
  )
}

test a84_ticket_with_another_settle_by_rejected() {
  !with_ticket(
    ticket_output_of(
      ComboDatum { ..ticket(), settle_by: 3_300 },
      ticket_value(),
    ),
  )
}

test a84_ticket_dropping_a_leg_rejected() {
  !with_ticket(
    ticket_output_of(
      ComboDatum { ..ticket(), legs: [Leg { market_id: m1, side: Yes }] },
      ticket_value(),
    ),
  )
}

test a84_ticket_naming_another_taker_than_the_redeemer_rejected() {
  !with_ticket(
    ticket_output_of(
      ComboDatum {
        ..ticket(),
        taken: Some(Taken { taker: attacker_addr(), quote: quote_oref() }),
      },
      ticket_value(),
    ),
  )
}

test cb5_malformed_taker_rejected() {
  let bad = Address {
    payment_credential: VerificationKey(taker_key),
    stake_credential: Some(Inline(VerificationKey(#"4b4b"))),
  }
  !run(
    quote(),
    Take { out_ix: 0, taker: bad },
    quote_oref(),
    Transaction {
      ..take_tx(),
      outputs: [
        ticket_output_of(
          ComboDatum {
            ..quote(),
            taken: Some(Taken { taker: bad, quote: quote_oref() }),
          },
          ticket_value(),
        ),
      ],
    },
  )
}

test a84_ticket_short_of_the_taker_stake_rejected() {
  !with_ticket(
    ticket_output_of(
      ticket(),
      value(2 * deposit, maker_stake + taker_stake - 1),
    ),
  )
}

test a84_ticket_short_of_the_taker_deposit_rejected() {
  !with_ticket(
    ticket_output_of(ticket(), value(deposit, maker_stake + taker_stake)),
  )
}

test cb5_ticket_with_extra_lovelace_rejected() {
  // Settlement pays out exactly two deposits; extra lovelace would be the settler's.
  !with_ticket(
    ticket_output_of(
      ticket(),
      value(2 * deposit + 1, maker_stake + taker_stake),
    ),
  )
}

test cb5_ticket_with_extra_stake_rejected() {
  !with_ticket(
    ticket_output_of(
      ticket(),
      value(2 * deposit, maker_stake + taker_stake + 1),
    ),
  )
}

test a84_ticket_with_a_junk_token_rejected() {
  !with_ticket(
    ticket_output_of(ticket(), ticket_value() |> add(junk_policy, "junk", 1)),
  )
}

test a84_ticket_moved_to_a_stake_variant_rejected() {
  !with_ticket(
    output(
      Address {
        payment_credential: Script(combo_hash),
        stake_credential: Some(Inline(VerificationKey(attacker_key))),
      },
      ticket_value(),
      ticket(),
    ),
  )
}

test a84_ticket_to_the_taker_rejected() {
  !with_ticket(output(taker_addr(), ticket_value(), ticket()))
}

test cb5_ticket_with_a_reference_script_rejected() {
  !with_ticket(
    Output {
      ..ticket_output_of(ticket(), ticket_value()),
      reference_script: Some(combo_hash),
    },
  )
}

test cb5_ticket_without_an_inline_datum_rejected() {
  !with_ticket(plain_output(combo_addr(), ticket_value()))
}

test cb5_no_ticket_output_rejected() fail {
  take(Transaction { ..take_tx(), outputs: [] })
}

test a85_two_quotes_one_ticket() {
  // Two identical quotes; one ticket output naming one of them. The other
  // quote's take, pointed at the same output, is rejected.
  let second = oref(tx_a, 1)
  let tx = Transaction {
    ..take_tx(),
    inputs: [
      quote_input_of(quote(), quote_value()),
      input(second, output(combo_addr(), quote_value(), quote())),
      wallet_input(oref(tx_c, 1), taker_key),
    ],
  }
  and {
    take(tx),
    !run(quote(), Take { out_ix: 0, taker: taker_addr() }, second, tx),
  }
}

test take_a_ticket_again_rejected() fail {
  run(
    ticket(),
    Take { out_ix: 0, taker: attacker_addr() },
    ticket_oref(),
    Transaction {
      ..take_tx(),
      inputs: [ticket_input()],
      outputs: [
        ticket_output_of(
          ComboDatum {
            ..ticket(),
            taken: Some(Taken { taker: attacker_addr(), quote: ticket_oref() }),
          },
          value(3 * deposit, maker_stake + 2 * taker_stake),
        ),
      ],
    },
  )
}

test take_a_ticket_holding_a_quote_value_rejected() fail {
  // A ticket-shaped datum holding exactly what a quote holds: every other
  // check would pass, so only `taken = None` refuses it.
  let t = ticket()
  run(
    t,
    Take { out_ix: 0, taker: taker_addr() },
    ticket_oref(),
    Transaction {
      ..take_tx(),
      inputs: [
        input(ticket_oref(), ticket_output_of(t, quote_value())),
        wallet_input(oref(tx_c, 1), taker_key),
      ],
      outputs: [
        ticket_output_of(
          ComboDatum {
            ..t,
            taken: Some(Taken { taker: taker_addr(), quote: ticket_oref() }),
          },
          ticket_value(),
        ),
      ],
    },
  )
}

// ================================================================ Cancel (CB6, A87)

fn cancel_tx(signers: List<ByteArray>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [quote_input_of(quote(), quote_value())],
    extra_signatories: signers,
  }
}

test cancel_quote() {
  run(quote(), Cancel, quote_oref(), cancel_tx([maker_key]))
}

test cb6_cancel_without_the_maker_rejected() {
  !run(quote(), Cancel, quote_oref(), cancel_tx([taker_key, attacker_key]))
}

test cb6_script_maker_cancels_through_its_withdrawal() {
  let owner = #"5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c"
  let q = ComboDatum { ..quote(), maker: address.from_script(owner) }
  and {
    run(
      q,
      Cancel,
      quote_oref(),
      Transaction { ..cancel_tx([]), withdrawals: [Pair(Script(owner), 0)] },
    ),
    !run(q, Cancel, quote_oref(), cancel_tx([owner])),
  }
}

test a87_cancel_after_take_rejected() {
  !run(
    ticket(),
    Cancel,
    ticket_oref(),
    Transaction { ..cancel_tx([maker_key]), inputs: [ticket_input()] },
  )
}

// ================================================================ Settle

test settle_every_leg_hit_pays_the_taker() {
  settle(settle_tx(all_hit(), taker_wins()))
}

test settle_proposals_final_by_time_pay_the_taker() {
  settle(
    settle_tx(
      legs_as(
        Proposed { outcome: Yes, finalize_after: 1_500 },
        Proposed { outcome: Yes, finalize_after: 2_000 },
        Proposed { outcome: No, finalize_after: 3_000 },
      ),
      taker_wins(),
    ),
  )
}

test settle_a_miss_pays_the_maker_at_once() {
  // Only the missed leg is read; the others are not even Open-checked.
  settle(
    Transaction {
      ..settle_tx([leg_ref(1, m2, Decided { outcome: No })], maker_wins()),
      validity_range: interval.between(1_000, 1_100),
    },
  )
}

test settle_a_miss_while_other_legs_are_pending() {
  settle(
    settle_tx(
      legs_as(
        Disputed { proposed: Yes, decide_by: 9_000 },
        Proposed { outcome: Yes, finalize_after: 9_000 },
        Decided { outcome: Yes },
      ),
      maker_wins(),
    ),
  )
}

test settle_a_miss_beats_a_void_leg() {
  settle(
    settle_tx(
      legs_as(Decided { outcome: VoidOutcome }, Decided { outcome: No }, Open),
      maker_wins(),
    ),
  )
}

test cb9_void_leg_refunds_both() {
  settle(
    settle_tx(
      legs_as(
        Decided { outcome: Yes },
        Decided { outcome: VoidOutcome },
        Decided { outcome: No },
      ),
      refunded(),
    ),
  )
}

test cb9_timed_out_leg_reads_as_void() {
  // m2 never got a proposal before its timeout (2_000).
  settle(
    settle_tx(
      legs_as(Decided { outcome: Yes }, Open, Decided { outcome: No }),
      refunded(),
    ),
  )
}

test cb9_disputed_leg_past_decide_by_reads_as_void() {
  settle(
    settle_tx(
      legs_as(
        Decided { outcome: Yes },
        Disputed { proposed: No, decide_by: 2_150 },
        Decided { outcome: No },
      ),
      refunded(),
    ),
  )
}

fn dropping() -> ComboDatum {
  ComboDatum { ..ticket(), on_void: DropLeg }
}

fn dropping_tx(refs: List<Input>, outs: List<Output>) -> Transaction {
  Transaction {
    ..settle_tx(refs, outs),
    inputs: [input(ticket_oref(), ticket_output_of(dropping(), ticket_value()))],
  }
}

test cb9_drop_leg_lets_the_others_decide() {
  settle_as(
    dropping(),
    dropping_tx(
      legs_as(
        Decided { outcome: Yes },
        Decided { outcome: VoidOutcome },
        Decided { outcome: No },
      ),
      taker_wins(),
    ),
  )
}

test cb9_drop_leg_every_leg_void_refunds() {
  let void = Decided { outcome: VoidOutcome }
  and {
    settle_as(dropping(), dropping_tx(legs_as(void, void, Open), refunded())),
    !settle_as(dropping(), dropping_tx(legs_as(void, void, Open), taker_wins())),
  }
}

test cb9_drop_leg_still_loses_on_a_miss() {
  settle_as(
    dropping(),
    dropping_tx(
      legs_as(
        Decided { outcome: VoidOutcome },
        Decided { outcome: Yes },
        Decided { outcome: Yes },
      ),
      maker_wins(),
    ),
  )
}

// --------------------------------------------------------------- A88: before final

test a88_settle_with_a_leg_in_its_challenge_window_rejected() fail {
  settle(
    settle_tx(
      legs_as(
        Decided { outcome: Yes },
        Proposed { outcome: Yes, finalize_after: 3_001 },
        Decided { outcome: No },
      ),
      taker_wins(),
    ),
  )
}

test a88_settle_with_a_leg_open_before_its_timeout_rejected() fail {
  settle(
    Transaction {
      ..settle_tx(
        legs_as(Decided { outcome: Yes }, Open, Decided { outcome: No }),
        refunded(),
      ),
      validity_range: interval.between(2_000, 2_100),
    },
  )
}

test a88_settle_with_a_disputed_leg_before_decide_by_rejected() fail {
  settle(
    settle_tx(
      legs_as(
        Decided { outcome: Yes },
        Disputed { proposed: No, decide_by: 3_100 },
        Decided { outcome: No },
      ),
      refunded(),
    ),
  )
}

test a88_settle_without_a_lower_bound_rejected() fail {
  settle(
    Transaction {
      ..settle_tx(
        legs_as(
          Proposed { outcome: Yes, finalize_after: 1_500 },
          Decided { outcome: Yes },
          Decided { outcome: No },
        ),
        taker_wins(),
      ),
      validity_range: interval.before(3_500),
    },
  )
}

test a88_settle_leaving_out_a_leg_rejected() fail {
  settle(
    settle_tx(
      [
        leg_ref(0, m1, Decided { outcome: Yes }),
        leg_ref(2, m3, Decided { outcome: No }),
      ],
      taker_wins(),
    ),
  )
}

test settle_a_quote_rejected() fail {
  settle_as(quote(), settle_tx(all_hit(), taker_wins()))
}

// --------------------------------------------------------------- A89: the wrong side

test a89_all_hit_paid_to_the_maker_rejected() {
  !settle(settle_tx(all_hit(), maker_wins()))
}

test a89_a_miss_paid_to_the_taker_rejected() {
  !settle(
    settle_tx(
      legs_as(
        Decided { outcome: Yes },
        Decided { outcome: No },
        Decided { outcome: No },
      ),
      taker_wins(),
    ),
  )
}

test a89_a_refund_when_the_legs_decide_rejected() {
  !settle(settle_tx(all_hit(), refunded()))
}

test a89_a_void_leg_paid_to_the_taker_rejected() {
  !settle(
    settle_tx(
      legs_as(
        Decided { outcome: Yes },
        Decided { outcome: VoidOutcome },
        Decided { outcome: No },
      ),
      taker_wins(),
    ),
  )
}

// --------------------------------------------------------------- A90: forged leg results

test a90_settle_on_a_lookalike_hit_rejected() fail {
  // m2's real market is not read; a UTxO at the outcome address without the
  // beacon claims it was decided Yes. The leg stays unknown.
  settle(
    settle_tx(
      [
        leg_ref(0, m1, Decided { outcome: Yes }),
        input(
          oref(tx_b, 1),
          output(
            address.from_script(outcome_hash),
            from_lovelace(2_000_000),
            leg_market(m2, Decided { outcome: Yes }),
          ),
        ),
        leg_ref(2, m3, Decided { outcome: No }),
      ],
      taker_wins(),
    ),
  )
}

test a90_settle_on_a_beacon_under_a_lookalike_policy_rejected() fail {
  settle(
    settle_tx(
      [
        leg_ref(0, m1, Decided { outcome: Yes }),
        input(
          oref(tx_b, 1),
          output(
            address.from_script(outcome_hash),
            from_lovelace(2_000_000) |> add(lookalike_policy, m2, 1),
            leg_market(m2, Decided { outcome: Yes }),
          ),
        ),
        leg_ref(2, m3, Decided { outcome: No }),
      ],
      taker_wins(),
    ),
  )
}

test a90_settle_on_a_miss_read_from_another_address_rejected() fail {
  // A market datum with a miss, next to a beacon the attacker holds.
  settle(
    settle_tx(
      [
        input(
          oref(tx_b, 1),
          output(
            attacker_addr(),
            beacon_value(m2),
            leg_market(m2, Decided { outcome: No }),
          ),
        ),
      ],
      maker_wins(),
    ),
  )
}

// --------------------------------------------------------------- A91: double satisfaction

test a91_two_tickets_one_pair_of_payments() {
  // Two identical tickets; the payments name one of them. The other's
  // settlement, pointed at the same outputs, is rejected.
  let second = oref(tx_a, 8)
  let tx = Transaction {
    ..settle_tx(all_hit(), taker_wins()),
    inputs: [
      ticket_input(),
      input(second, ticket_output_of(ticket(), ticket_value())),
    ],
  }
  and {
    settle(tx),
    !run(ticket(), Settle { maker_ix: 0, taker_ix: 1 }, second, tx),
  }
}

test a91_one_output_for_both_parties_rejected() {
  // The maker is the taker: one output cannot carry both tags.
  let self_dealt = ComboDatum { ..ticket(), maker: taker_addr() }
  !run(
    self_dealt,
    Settle { maker_ix: 0, taker_ix: 0 },
    ticket_oref(),
    Transaction {
      ..settle_tx(
        all_hit(),
        [pay(taker_addr(), deposit, maker_stake + taker_stake, Taker)],
      ),
      inputs: [
        input(ticket_oref(), ticket_output_of(self_dealt, ticket_value())),
      ],
    },
  )
}

test a91_payment_tagged_for_another_ticket_rejected() {
  !settle(
    settle_tx(
      all_hit(),
      [
        pay(maker_addr(), deposit, 0, Maker),
        output(
          taker_addr(),
          value(deposit, maker_stake + taker_stake),
          ComboPaid { ticket: oref(tx_a, 8), party: Taker },
        ),
      ],
    ),
  )
}

test a91_untagged_payment_rejected() {
  !settle(
    settle_tx(
      all_hit(),
      [
        pay(maker_addr(), deposit, 0, Maker),
        plain_output(taker_addr(), value(deposit, maker_stake + taker_stake)),
      ],
    ),
  )
}

test a91_payment_tagged_for_the_other_party_rejected() {
  !settle(
    settle_tx(
      all_hit(),
      [
        pay(maker_addr(), deposit, 0, Taker),
        pay(taker_addr(), deposit, maker_stake + taker_stake, Maker),
      ],
    ),
  )
}

// --------------------------------------------------------------- A92: the payout address

test a92_winnings_paid_to_another_address_rejected() {
  !settle(
    settle_tx(
      all_hit(),
      [
        pay(maker_addr(), deposit, 0, Maker),
        pay(attacker_addr(), deposit, maker_stake + taker_stake, Taker),
      ],
    ),
  )
}

test a92_winnings_paid_without_the_taker_stake_credential_rejected() {
  !settle(
    settle_tx(
      all_hit(),
      [
        pay(maker_addr(), deposit, 0, Maker),
        pay(key_addr(taker_key), deposit, maker_stake + taker_stake, Taker),
      ],
    ),
  )
}

test a92_deposit_paid_to_another_address_rejected() {
  !settle(
    settle_tx(
      all_hit(),
      [
        pay(attacker_addr(), deposit, 0, Maker),
        pay(taker_addr(), deposit, maker_stake + taker_stake, Taker),
      ],
    ),
  )
}

// --------------------------------------------------------------- CB10: amounts

test cb10_winnings_short_by_one_rejected() {
  !settle(
    settle_tx(
      all_hit(),
      [
        pay(maker_addr(), deposit, 0, Maker),
        pay(taker_addr(), deposit, maker_stake + taker_stake - 1, Taker),
      ],
    ),
  )
}

test cb10_loser_deposit_short_rejected() {
  !settle(
    settle_tx(
      all_hit(),
      [
        pay(maker_addr(), deposit - 1, 0, Maker),
        pay(taker_addr(), deposit, maker_stake + taker_stake, Taker),
      ],
    ),
  )
}

test cb10_payment_indices_out_of_range_rejected() fail {
  run(
    ticket(),
    Settle { maker_ix: 0, taker_ix: 2 },
    ticket_oref(),
    settle_tx(all_hit(), taker_wins()),
  )
}

test cb10_settler_may_add_to_a_payment() {
  settle(
    settle_tx(
      all_hit(),
      [
        pay(maker_addr(), deposit + 500_000, 0, Maker),
        pay(taker_addr(), deposit, maker_stake + taker_stake, Taker),
      ],
    ),
  )
}

// --------------------------------------------------------------- CB7: settle_by

test cb7_settle_at_settle_by_accepted() {
  settle(
    Transaction {
      ..settle_tx(all_hit(), taker_wins()),
      validity_range: interval.between(3_000, 4_000),
    },
  )
}

test a93_settle_after_settle_by_rejected() {
  !settle(
    Transaction {
      ..settle_tx(all_hit(), taker_wins()),
      validity_range: interval.between(3_000, 4_001),
    },
  )
}

test a93_settle_without_an_upper_bound_rejected() {
  !settle(
    Transaction {
      ..settle_tx(all_hit(), taker_wins()),
      validity_range: interval.after(3_000),
    },
  )
}

// ================================================================ Expire (CB11, A93)

test expire_after_settle_by_refunds_both() {
  expire(expire_tx(interval.after(4_001)))
}

test expire_needs_no_market() {
  // The legs may be retired by then; Expire reads nothing.
  expire(expire_tx(interval.between(9_000, 9_100)))
}

test a93_expire_at_settle_by_rejected() {
  !expire(expire_tx(interval.after(4_000)))
}

test a93_expire_before_settle_by_rejected() {
  !expire(expire_tx(interval.between(3_000, 3_500)))
}

test a93_expire_without_a_lower_bound_rejected() {
  !expire(expire_tx(interval.before(9_000)))
}

test a93_expire_paying_the_pot_to_one_side_rejected() {
  !expire(
    Transaction { ..expire_tx(interval.after(4_001)), outputs: maker_wins() },
  ) && !expire(
    Transaction { ..expire_tx(interval.after(4_001)), outputs: taker_wins() },
  )
}

test a93_expire_paying_another_address_rejected() {
  !expire(
    Transaction {
      ..expire_tx(interval.after(4_001)),
      outputs: [
        pay(maker_addr(), deposit, maker_stake, Maker),
        pay(attacker_addr(), deposit, taker_stake, Taker),
      ],
    },
  )
}

test expire_a_quote_rejected() fail {
  run(
    quote(),
    Expire { maker_ix: 0, taker_ix: 1 },
    quote_oref(),
    Transaction {
      ..expire_tx(interval.after(4_001)),
      inputs: [quote_input_of(quote(), quote_value())],
    },
  )
}
