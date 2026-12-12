//// Validator-level tests for `order` (spec/verdict.md §5, rules F1-F6) and the
//// paired must-reject cases A31 (one continuation for two fills, price
//// violation, third-asset leak, non-owner cancel) and A31c (fill after
//// valid_until). Each mutation is checked against an accepted base case.

use aiken/fuzz
use aiken/interval
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{add, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use order
use verdict/fixtures.{market_id, pool_hash, tusd_policy}
use verdict/tokens.{no_name, yes_name}
use verdict/types.{AssetClass}
use verdict/venue.{Cancel, Fill, OrderDatum, OrderRedeemer}
use verdict/vtest.{attacker_key, junk_policy, min_ada, oref, tx_a, tx_b}

const owner_key: ByteArray =
  #"0101010101010101010101010101010101010101010101010101010101"

const order_hash: ByteArray =
  #"0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d"

const owner_script: ByteArray =
  #"5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c"

fn order_addr() -> Address {
  address.from_script(order_hash)
}

fn yes() -> AssetClass {
  AssetClass { policy: pool_hash, name: yes_name(market_id) }
}

fn tusd() -> AssetClass {
  AssetClass { policy: tusd_policy, name: "tUSD" }
}

/// An ask: 10 YES offered at 0.62 tUSD each (620_000 base units per YES).
fn ask(valid_until: Option<Int>) -> OrderDatum {
  OrderDatum {
    owner: VerificationKey(owner_key),
    offer: yes(),
    ask: tusd(),
    price_num: 620_000,
    price_den: 1,
    min_fill: 10,
    valid_until,
    prev_input: None,
  }
}

const own_ref: OutputReference =
  OutputReference { transaction_id: tx_a, output_index: 0 }

fn order_value(yes_q: Int, tusd_q: Int, lovelace: Int) {
  let v = from_lovelace(lovelace)
  let v = if yes_q == 0 {
    v
  } else {
    add(v, pool_hash, yes_name(market_id), yes_q)
  }
  if tusd_q == 0 {
    v
  } else {
    add(v, tusd_policy, "tUSD", tusd_q)
  }
}

fn order_output(d: OrderDatum, value) -> Output {
  let data: Data = d
  Output {
    address: order_addr(),
    value,
    datum: InlineDatum(data),
    reference_script: None,
  }
}

fn order_input(r: OutputReference, d: OrderDatum, value) -> Input {
  Input { output_reference: r, output: order_output(d, value) }
}

fn chained(d: OrderDatum, r: OutputReference) -> OrderDatum {
  OrderDatum { ..d, prev_input: Some(r) }
}

fn fill_tx(
  inputs: List<Input>,
  outputs: List<Output>,
  hi: Option<Int>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    outputs,
    validity_range: when hi is {
      Some(h) -> interval.between(0, h)
      None -> interval.after(0)
    },
  }
}

fn run(
  d: OrderDatum,
  r: OrderRedeemer,
  own: OutputReference,
  tx: Transaction,
) -> Bool {
  order.order.spend(#"00", Some(d), r, own, tx)
}

/// The base fill: all 10 YES taken for exactly 6.2 tUSD.
fn base(d: OrderDatum, given: Int, hi: Option<Int>) -> Transaction {
  fill_tx(
    [order_input(own_ref, d, order_value(10, 0, min_ada))],
    [order_output(chained(d, own_ref), order_value(0, given, min_ada))],
    hi,
  )
}

// ------------------------------------------------------------------ accepted

test fill_full_at_price() {
  run(ask(None), Fill { out_ix: 0 }, own_ref, base(ask(None), 6_200_000, None))
}

test fill_better_price() {
  run(ask(None), Fill { out_ix: 0 }, own_ref, base(ask(None), 6_500_000, None))
}

test fill_adds_lovelace() {
  let d = ask(None)
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(10, 0, min_ada))],
    [
      order_output(
        chained(d, own_ref),
        order_value(0, 6_200_000, min_ada + 500_000),
      ),
    ],
    None,
  )
  run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test fill_partial_above_min_fill() {
  let d = OrderDatum { ..ask(None), min_fill: 3 }
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(10, 0, min_ada))],
    [order_output(chained(d, own_ref), order_value(6, 2_480_000, min_ada))],
    None,
  )
  run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test fill_refill_keeps_proceeds() {
  // An order that was partly filled before (it holds proceeds) is filled again.
  let d = OrderDatum {
    ..ask(None),
    min_fill: 1,
    prev_input: Some(oref(tx_b, 3)),
  }
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(4, 3_720_000, min_ada))],
    [order_output(chained(d, own_ref), order_value(0, 6_200_000, min_ada))],
    None,
  )
  run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test fill_ends_at_valid_until() {
  run(
    ask(Some(5_000)),
    Fill { out_ix: 0 },
    own_ref,
    base(ask(Some(5_000)), 6_200_000, Some(5_000)),
  )
}

test fill_bid_for_no() {
  // A bid: 3.8 tUSD offered for 10 NO at 0.38 (taken·380_000 <= given·1 per NO).
  let no = AssetClass { policy: pool_hash, name: no_name(market_id) }
  let d = OrderDatum {
    owner: VerificationKey(owner_key),
    offer: tusd(),
    ask: no,
    price_num: 1,
    price_den: 380_000,
    min_fill: 3_800_000,
    valid_until: None,
    prev_input: None,
  }
  let in_v = from_lovelace(min_ada) |> add(tusd_policy, "tUSD", 3_800_000)
  let out_v = from_lovelace(min_ada) |> add(pool_hash, no_name(market_id), 10)
  let tx = fill_tx(
    [order_input(own_ref, d, in_v)],
    [order_output(chained(d, own_ref), out_v)],
    None,
  )
  run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test cancel_by_owner_key() {
  let tx = Transaction {
    ..base(ask(None), 0, None),
    outputs: [],
    extra_signatories: [owner_key],
  }
  run(ask(None), Cancel, own_ref, tx)
}

test cancel_by_owner_script() {
  let d = OrderDatum { ..ask(None), owner: Script(owner_script) }
  let tx = Transaction {
    ..base(d, 0, None),
    outputs: [],
    withdrawals: [Pair(Script(owner_script), 0)],
  }
  run(d, Cancel, own_ref, tx)
}

// ------------------------------------------------------------------ rejected

// A31: one continuation for two fills. Two orders with the same terms pay
// into a single output; that output can be chained to only one of them.
test a31_two_fills_one_continuation() {
  let d = ask(None)
  let r2 = oref(tx_a, 1)
  let tx = fill_tx(
    [
      order_input(own_ref, d, order_value(10, 0, min_ada)),
      order_input(r2, d, order_value(10, 0, min_ada)),
    ],
    [order_output(chained(d, own_ref), order_value(0, 6_200_000, min_ada))],
    None,
  )
  and {
    run(d, Fill { out_ix: 0 }, own_ref, tx),
    !run(d, Fill { out_ix: 0 }, r2, tx),
  }
}

test a31_price_violation() {
  !run(ask(None), Fill { out_ix: 0 }, own_ref, base(ask(None), 6_199_999, None))
}

test a31_third_asset_leak() {
  // The order also held a third asset; the continuation drops it.
  let d = ask(None)
  let held = order_value(10, 0, min_ada) |> add(junk_policy, "x", 7)
  let tx = fill_tx(
    [order_input(own_ref, d, held)],
    [order_output(chained(d, own_ref), order_value(0, 6_200_000, min_ada))],
    None,
  )
  !run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test a31_third_asset_added() {
  let d = ask(None)
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(10, 0, min_ada))],
    [
      order_output(
        chained(d, own_ref),
        order_value(0, 6_200_000, min_ada) |> add(junk_policy, "x", 1),
      ),
    ],
    None,
  )
  !run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test a31_non_owner_cancel() {
  let tx = Transaction {
    ..base(ask(None), 0, None),
    outputs: [],
    extra_signatories: [attacker_key],
  }
  !run(ask(None), Cancel, own_ref, tx)
}

test a31_script_owner_cancel_without_withdrawal() {
  let d = OrderDatum { ..ask(None), owner: Script(owner_script) }
  let tx = Transaction { ..base(d, 0, None), outputs: [] }
  !run(d, Cancel, own_ref, tx)
}

test a31c_fill_after_valid_until() {
  !run(
    ask(Some(5_000)),
    Fill { out_ix: 0 },
    own_ref,
    base(ask(Some(5_000)), 6_200_000, Some(5_001)),
  )
}

test a31c_fill_unbounded_with_valid_until() {
  !run(
    ask(Some(5_000)),
    Fill { out_ix: 0 },
    own_ref,
    base(ask(Some(5_000)), 6_200_000, None),
  )
}

test fill_rejects_other_address() {
  // Same script, but a stake credential is added to the continuation.
  let d = ask(None)
  let cont = Output {
    ..order_output(chained(d, own_ref), order_value(0, 6_200_000, min_ada)),
    address: Address {
      payment_credential: Script(order_hash),
      stake_credential: Some(Inline(VerificationKey(attacker_key))),
    },
  }
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(10, 0, min_ada))],
    [cont],
    None,
  )
  !run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test fill_rejects_reference_script() {
  let d = ask(None)
  let cont = Output {
    ..order_output(chained(d, own_ref), order_value(0, 6_200_000, min_ada)),
    reference_script: Some(junk_policy),
  }
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(10, 0, min_ada))],
    [cont],
    None,
  )
  !run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test fill_rejects_unchained_datum() {
  let d = ask(None)
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(10, 0, min_ada))],
    [order_output(d, order_value(0, 6_200_000, min_ada))],
    None,
  )
  !run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test fill_rejects_changed_terms() {
  // The continuation lowers the price for the next taker.
  let d = ask(None)
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(10, 0, min_ada))],
    [
      order_output(
        OrderDatum { ..chained(d, own_ref), price_num: 1 },
        order_value(0, 6_200_000, min_ada),
      ),
    ],
    None,
  )
  !run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test fill_rejects_lovelace_taken() {
  let d = ask(None)
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(10, 0, min_ada))],
    [order_output(chained(d, own_ref), order_value(0, 6_200_000, min_ada - 1))],
    None,
  )
  !run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test fill_rejects_below_min_fill() {
  // min_fill = 10 (the whole order): taking 5 leaves 5 behind.
  let d = ask(None)
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(10, 0, min_ada))],
    [order_output(chained(d, own_ref), order_value(5, 3_100_000, min_ada))],
    None,
  )
  !run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test fill_rejects_nothing_taken() {
  !run(
    ask(None),
    Fill { out_ix: 0 },
    own_ref,
    fill_tx(
      [order_input(own_ref, ask(None), order_value(10, 0, min_ada))],
      [order_output(chained(ask(None), own_ref), order_value(10, 1, min_ada))],
      None,
    ),
  )
}

test fill_rejects_proceeds_taken() {
  // A filler takes the remaining offer and part of the earlier proceeds.
  let d = OrderDatum {
    ..ask(None),
    min_fill: 1,
    prev_input: Some(oref(tx_b, 3)),
  }
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(4, 3_720_000, min_ada))],
    [order_output(chained(d, own_ref), order_value(0, 3_720_000, min_ada))],
    None,
  )
  !run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test fill_rejects_zero_denominator() {
  let d = OrderDatum { ..ask(None), price_num: 0, price_den: 0 }
  !run(d, Fill { out_ix: 0 }, own_ref, base(d, 0, None))
}

test fill_rejects_zero_price() {
  // At price 0 the offer would be given away; the validator refuses the fill.
  let d = OrderDatum { ..ask(None), price_num: 0 }
  !run(d, Fill { out_ix: 0 }, own_ref, base(d, 0, None))
}

test fill_rejects_negative_price() {
  // At a negative price, F3 alone would let a filler take the remaining
  // offer and the earlier proceeds: 4 YES and 3.72 tUSD.
  let d = OrderDatum {
    ..ask(None),
    price_num: -1_000_000,
    min_fill: 1,
    prev_input: Some(oref(tx_b, 3)),
  }
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(4, 3_720_000, min_ada))],
    [order_output(chained(d, own_ref), order_value(0, 0, min_ada))],
    None,
  )
  !run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test f3_fractional_price_rounds_for_the_owner() {
  // 1/3 base unit per YES: 10 YES cost 3.33..., so 4 base units, never 3.
  let d = OrderDatum { ..ask(None), price_num: 1, price_den: 3 }
  run(d, Fill { out_ix: 0 }, own_ref, base(d, 4, None)) && !run(
    d,
    Fill { out_ix: 0 },
    own_ref,
    base(d, 3, None),
  )
}

test f3_negative_denominator_rejected() {
  // With a negative denominator the product test alone would let a filler
  // take the remaining 4 YES and 4 base units of the earlier proceeds.
  let d = OrderDatum {
    ..ask(None),
    price_num: 1,
    price_den: -1,
    min_fill: 1,
    prev_input: Some(oref(tx_b, 3)),
  }
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(4, 3_720_000, min_ada))],
    [order_output(chained(d, own_ref), order_value(0, 3_719_996, min_ada))],
    None,
  )
  !run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test f3_reversed_fill_rejected() {
  // An order whose min_fill is negative: a "fill" that puts 10 YES back and
  // takes the 6.2 tUSD of proceeds out passes the price and min_fill tests,
  // and only "something is taken" stops it.
  let d = OrderDatum { ..ask(None), min_fill: -100, prev_input: Some(oref(tx_b, 3)) }
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(0, 6_200_000, min_ada))],
    [order_output(chained(d, own_ref), order_value(10, 0, min_ada))],
    None,
  )
  !run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test f4_last_fill_below_min_fill_accepted() {
  // 5 YES left of an order whose min_fill is 10: taking all of them is fine.
  let d = OrderDatum { ..ask(None), prev_input: Some(oref(tx_b, 3)) }
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(5, 3_100_000, min_ada))],
    [order_output(chained(d, own_ref), order_value(0, 6_200_000, min_ada))],
    None,
  )
  run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test f4_partial_fill_of_exactly_min_fill_accepted() {
  let d = OrderDatum { ..ask(None), min_fill: 4 }
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(10, 0, min_ada))],
    [order_output(chained(d, own_ref), order_value(6, 2_480_000, min_ada))],
    None,
  )
  run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test fill_rejects_lovelace_offer() {
  let d = OrderDatum { ..ask(None), offer: AssetClass { policy: "", name: "" } }
  !run(d, Fill { out_ix: 0 }, own_ref, base(d, 6_200_000, None))
}

test fill_missing_continuation() fail {
  run(ask(None), Fill { out_ix: 1 }, own_ref, base(ask(None), 6_200_000, None))
}

test fill_without_datum() fail {
  order.order.spend(
    #"00",
    None,
    Fill { out_ix: 0 },
    own_ref,
    base(ask(None), 6_200_000, None),
  )
}

// ------------------------------------------------------------------ property

/// F3: for any whole fill of an ask, the venue accepts exactly the payments
/// at or above the price (sampled within 2_000 base units of it).
test prop_fill_iff_price(
  (n, delta) via fuzz.both(
    fuzz.int_between(1, 1_000),
    fuzz.int_between(-2_000, 2_000),
  ),
) {
  let given = n * 620_000 + delta
  let d = OrderDatum { ..ask(None), price_num: 620_000, min_fill: n }
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(n, 0, min_ada))],
    [order_output(chained(d, own_ref), order_value(0, given, min_ada))],
    None,
  )
  let accepted = run(d, Fill { out_ix: 0 }, own_ref, tx)
  let pays = delta >= 0
  fuzz.label(
    if pays {
      @"pays"
    } else {
      @"short"
    },
  )
  accepted == pays
}

// ======================================================= spec gaps (added)

test fill_partial_at_exactly_min_fill() {
  let d = OrderDatum { ..ask(None), min_fill: 4 }
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(10, 0, min_ada))],
    [order_output(chained(d, own_ref), order_value(6, 2_480_000, min_ada))],
    None,
  )
  run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test fill_partial_one_below_min_fill_rejected() {
  let d = OrderDatum { ..ask(None), min_fill: 5 }
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(10, 0, min_ada))],
    [order_output(chained(d, own_ref), order_value(6, 2_480_000, min_ada))],
    None,
  )
  !run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test fill_rejects_empty_refill_of_a_filled_order() {
  // Nothing of `offer` is left (F4 holds), so only F3's taken > 0 stops a
  // "fill" that takes nothing and only rewrites prev_input.
  let d = OrderDatum { ..ask(None), prev_input: Some(oref(tx_b, 3)) }
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(0, 6_200_000, min_ada))],
    [order_output(chained(d, own_ref), order_value(0, 6_200_000, min_ada))],
    None,
  )
  !run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test fill_rejects_negative_denominator() {
  // With price_den = -1, a "fill" that takes all 10 YES and the 6.2 tUSD of
  // earlier proceeds satisfies given * den >= taken * num; only F3's
  // price_den > 0 stops it.
  let d = OrderDatum { ..ask(None), price_den: -1, prev_input: Some(oref(tx_b, 3)) }
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(10, 6_200_000, min_ada))],
    [order_output(chained(d, own_ref), order_value(0, 0, min_ada))],
    None,
  )
  !run(d, Fill { out_ix: 0 }, own_ref, tx)
}

test fill_takes_the_rest_below_min_fill() {
  // 4 YES left and min_fill 10: taking all 4 is still a fill (F4).
  let d = OrderDatum { ..ask(None), prev_input: Some(oref(tx_b, 3)) }
  let tx = fill_tx(
    [order_input(own_ref, d, order_value(4, 3_720_000, min_ada))],
    [order_output(chained(d, own_ref), order_value(0, 6_200_000, min_ada))],
    None,
  )
  run(d, Fill { out_ix: 0 }, own_ref, tx)
}
