//// Validator-level tests for `curve` (spec/verdict.md §5, rules CV1-CV5) and
//// the paired must-reject cases A95 (rounding drain), A96 (trading after the
//// cutoff), A97 (owner impersonation and datum edits), A98 (another market's
//// tokens, a junk token, an emptied reserve) and A100 (two curves paying into
//// one continuation), A108 (both reserves paid in for the curve's ADA), A109
//// (a trade at the fee cap that skips the fee) and A110 (two curves swapping
//// continuations). Each mutation is checked against an accepted base.
//// The fixture market's cutoff is 1_000.

use aiken/fuzz
use aiken/interval
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{Assets, add, from_lovelace, merge}
use cardano/transaction.{
  Input, Output, OutputReference, Transaction, placeholder,
}
use curve
use verdict/curve.{
  Close, CurveDatum, CurveRedeemer, Trade, holds_invariant, max_fee_bps,
} as cv
use verdict/fixtures.{market_id, open_market, outcome_hash, pool_hash}
use verdict/tokens.{no_name, yes_name}
use verdict/types.{MarketDatum}
use verdict/vtest.{
  attacker_key, beacon_value, input, junk_policy, lookalike_policy,
  market_output, market_ref, min_ada, oref, output, positions, tx_a, tx_b, tx_c,
}

const owner_key: ByteArray =
  #"0101010101010101010101010101010101010101010101010101010101"

const owner_script: ByteArray =
  #"5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c"

const curve_hash: ByteArray =
  #"0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c"

const other_market: ByteArray =
  #"9999999999999999999999999999999999999999999999999999999999999999"

const own_ref: OutputReference =
  OutputReference { transaction_id: tx_a, output_index: 0 }

fn curve_addr() -> Address {
  address.from_script(curve_hash)
}

fn fresh(fee: Int) -> CurveDatum {
  CurveDatum {
    owner: VerificationKey(owner_key),
    market_id,
    fee_bps: fee,
    prev_input: None,
  }
}

fn chained(d: CurveDatum, r: OutputReference) -> CurveDatum {
  CurveDatum { ..d, prev_input: Some(r) }
}

/// `x` YES and `y` NO of the fixture market, plus lovelace.
fn reserves(x: Int, y: Int, lovelace: Int) -> Assets {
  from_lovelace(lovelace) |> merge(positions(market_id, x, y))
}

fn curve_output(d: CurveDatum, value: Assets) -> Output {
  output(curve_addr(), value, d)
}

fn curve_input(r: OutputReference, d: CurveDatum, value: Assets) -> Input {
  input(r, curve_output(d, value))
}

fn trade_tx(
  inputs: List<Input>,
  outputs: List<Output>,
  refs: List<Input>,
  hi: Option<Int>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    outputs,
    reference_inputs: refs,
    validity_range: when hi is {
      Some(h) -> interval.between(0, h)
      None -> interval.after(0)
    },
  }
}

fn run(
  d: CurveDatum,
  r: CurveRedeemer,
  own: OutputReference,
  tx: Transaction,
) -> Bool {
  curve.curve.spend(outcome_hash, pool_hash, Some(d), r, own, tx)
}

/// One curve moving from `x` YES / `y` NO to `x2` / `y2`, reading the open
/// fixture market, ending at `hi`.
fn swap(d: CurveDatum, x: Int, y: Int, x2: Int, y2: Int, hi: Option<Int>) {
  trade_tx(
    [curve_input(own_ref, d, reserves(x, y, min_ada))],
    [curve_output(chained(d, own_ref), reserves(x2, y2, min_ada))],
    [market_ref(open_market())],
    hi,
  )
}

fn trade(d: CurveDatum, tx: Transaction) -> Bool {
  run(d, Trade { out_ix: 0 }, own_ref, tx)
}

// ------------------------------------------------------------------ accepted

test cv5_buy_yes_at_the_curve_price() {
  // 100 YES and 100 NO, no fee: 25 NO in buys 20 YES (80 · 125 = 100 · 100).
  trade(fresh(0), swap(fresh(0), 100, 100, 80, 125, Some(900)))
}

test cv5_sell_yes_at_the_curve_price() {
  trade(fresh(0), swap(fresh(0), 100, 100, 125, 80, Some(900)))
}

test cv5_fee_stays_with_the_curve() {
  // 0.3%: 100_000 NO in buys 90_661 YES, not the 90_909 a fee-less curve
  // would give; one more YES is refused.
  let d = fresh(30)
  and {
    trade(d, swap(d, 1_000_000, 1_000_000, 909_339, 1_100_000, Some(900))),
    !trade(d, swap(d, 1_000_000, 1_000_000, 909_338, 1_100_000, Some(900))),
    !trade(d, swap(d, 1_000_000, 1_000_000, 909_091, 1_100_000, Some(900))),
  }
}

test trade_better_than_the_curve_accepted() {
  trade(fresh(0), swap(fresh(0), 100, 100, 80, 126, Some(900)))
}

test trade_adds_lovelace_accepted() {
  let d = fresh(0)
  let tx = trade_tx(
    [curve_input(own_ref, d, reserves(100, 100, min_ada))],
    [curve_output(chained(d, own_ref), reserves(80, 125, min_ada + 300_000))],
    [market_ref(open_market())],
    Some(900),
  )
  trade(d, tx)
}

test cv4_trade_ending_at_the_cutoff_accepted() {
  trade(fresh(0), swap(fresh(0), 100, 100, 80, 125, Some(1_000)))
}

test trade_of_a_traded_curve_accepted() {
  // A continuation is traded again: it names its own input in turn.
  let d = chained(fresh(0), oref(tx_c, 7))
  trade(d, swap(d, 80, 125, 100, 100, Some(900)))
}

test cv1_owner_closes() {
  let tx = Transaction { ..placeholder, extra_signatories: [owner_key] }
  run(fresh(0), Close, own_ref, tx)
}

test cv1_script_owner_closes_by_its_withdrawal() {
  let d = CurveDatum { ..fresh(0), owner: Script(owner_script) }
  let tx = Transaction {
    ..placeholder,
    withdrawals: [Pair(Script(owner_script), 0)],
  }
  run(d, Close, own_ref, tx)
}

// ------------------------------------------------------------------ CV5

test a95_rounding_drain_rejected() {
  // One YES more than the exact product allows.
  !trade(fresh(0), swap(fresh(0), 100, 100, 79, 125, Some(900)))
}

test a95_dust_trade_rejected() {
  // 1 NO for 1 YES at an even price: 999 · 1001 < 1000 · 1000.
  !trade(fresh(0), swap(fresh(0), 1_000, 1_000, 999, 1_001, Some(900)))
}

test a95_sell_one_more_rejected() {
  !trade(fresh(0), swap(fresh(0), 100, 100, 125, 79, Some(900)))
}

test a98_reserve_emptied_rejected() {
  // Paying a vast amount of NO cannot take the last YES.
  !trade(fresh(0), swap(fresh(0), 100, 100, 0, 1_000_000, Some(900)))
}

test a98_empty_curve_rejected() {
  // A curve with no YES has a product of zero; it never trades.
  !trade(fresh(0), swap(fresh(0), 0, 100, 0, 50, Some(900)))
}

test cv5_fee_above_the_cap_rejected() {
  let d = fresh(max_fee_bps + 1)
  !trade(d, swap(d, 100, 100, 100, 101, Some(900)))
}

test cv5_negative_fee_rejected() {
  // A negative fee would pay traders out of the maker's reserves.
  let d = fresh(-100)
  !trade(d, swap(d, 1_000_000, 1_000_000, 909_000, 1_100_000, Some(900)))
}

// ------------------------------------------------------------------ CV4

test a96_trade_after_the_cutoff_rejected() {
  !trade(fresh(0), swap(fresh(0), 100, 100, 80, 125, Some(1_001)))
}

test a96_trade_without_an_upper_bound_rejected() {
  !trade(fresh(0), swap(fresh(0), 100, 100, 80, 125, None))
}

test cv4_market_not_read_rejected() fail {
  let tx = swap(fresh(0), 100, 100, 80, 125, Some(900))
  trade(fresh(0), Transaction { ..tx, reference_inputs: [] })
}

test cv4_lookalike_beacon_rejected() fail {
  // The market's datum next to a beacon under another policy.
  let md = open_market()
  let fake = input(
    oref(tx_b, 0),
    output(
      address.from_script(outcome_hash),
      from_lovelace(min_ada) |> add(lookalike_policy, market_id, 1),
      md,
    ),
  )
  let tx = swap(fresh(0), 100, 100, 80, 125, Some(900))
  trade(fresh(0), Transaction { ..tx, reference_inputs: [fake] })
}

test cv4_beacon_at_another_address_rejected() fail {
  // A copy of the market with a later cutoff, at an address anyone controls.
  let md = MarketDatum { ..open_market(), cutoff: 100_000 }
  let fake = input(
    oref(tx_b, 0),
    output(
      Address {
        payment_credential: VerificationKey(attacker_key),
        stake_credential: None,
      },
      beacon_value(market_id),
      md,
    ),
  )
  let tx = swap(fresh(0), 100, 100, 80, 125, Some(5_000))
  trade(fresh(0), Transaction { ..tx, reference_inputs: [fake] })
}

test cv4_market_datum_naming_another_market_rejected() {
  let md = MarketDatum { ..open_market(), market_id: other_market }
  let refd = input(
    oref(tx_b, 0),
    Output { ..market_output(md), value: beacon_value(market_id) },
  )
  let tx = swap(fresh(0), 100, 100, 80, 125, Some(900))
  !trade(fresh(0), Transaction { ..tx, reference_inputs: [refd] })
}

// ------------------------------------------------------------------ CV1

test a97_close_without_the_owner_rejected() {
  !run(fresh(0), Close, own_ref, placeholder)
}

test a97_close_signed_by_another_key_rejected() {
  let tx = Transaction { ..placeholder, extra_signatories: [attacker_key] }
  !run(fresh(0), Close, own_ref, tx)
}

test a97_close_without_the_script_owner_running_rejected() {
  let d = CurveDatum { ..fresh(0), owner: Script(owner_script) }
  let tx = Transaction { ..placeholder, extra_signatories: [owner_script] }
  !run(d, Close, own_ref, tx)
}

// ------------------------------------------------------------------ CV2

fn edited(d: CurveDatum, next: CurveDatum) -> Transaction {
  trade_tx(
    [curve_input(own_ref, d, reserves(100, 100, min_ada))],
    [curve_output(next, reserves(80, 125, min_ada))],
    [market_ref(open_market())],
    Some(900),
  )
}

test a97_trade_that_takes_the_curve_over_rejected() {
  let d = fresh(0)
  let next = CurveDatum {
    ..chained(d, own_ref),
    owner: VerificationKey(attacker_key),
  }
  !trade(d, edited(d, next))
}

test cv2_trade_that_raises_the_fee_rejected() {
  let d = fresh(0)
  !trade(d, edited(d, CurveDatum { ..chained(d, own_ref), fee_bps: 500 }))
}

test cv2_trade_that_renames_the_market_rejected() {
  let d = fresh(0)
  !trade(
    d,
    edited(d, CurveDatum { ..chained(d, own_ref), market_id: other_market }),
  )
}

test cv2_continuation_not_chained_rejected() {
  let d = fresh(0)
  !trade(d, edited(d, d))
}

test cv2_continuation_at_another_address_rejected() {
  let d = fresh(0)
  let moved = Output {
    ..curve_output(chained(d, own_ref), reserves(80, 125, min_ada)),
    address: Address {
      payment_credential: Script(curve_hash),
      stake_credential: Some(Inline(VerificationKey(attacker_key))),
    },
  }
  let tx = trade_tx(
    [curve_input(own_ref, d, reserves(100, 100, min_ada))],
    [moved],
    [market_ref(open_market())],
    Some(900),
  )
  !trade(d, tx)
}

test cv2_continuation_with_a_reference_script_rejected() {
  let d = fresh(0)
  let bloated = Output {
    ..curve_output(chained(d, own_ref), reserves(80, 125, min_ada)),
    reference_script: Some(junk_policy),
  }
  let tx = trade_tx(
    [curve_input(own_ref, d, reserves(100, 100, min_ada))],
    [bloated],
    [market_ref(open_market())],
    Some(900),
  )
  !trade(d, tx)
}

test a100_two_curves_one_continuation() {
  // Each curve alone trades into its own continuation; two identical curves
  // cannot both point at one output.
  let d = fresh(0)
  let r2 = oref(tx_a, 1)
  let alone = swap(d, 100, 100, 80, 125, Some(900))
  let shared = trade_tx(
    [
      curve_input(own_ref, d, reserves(100, 100, min_ada)),
      curve_input(r2, d, reserves(100, 100, min_ada)),
    ],
    [curve_output(chained(d, own_ref), reserves(80, 125, min_ada))],
    [market_ref(open_market())],
    Some(900),
  )
  and {
    trade(d, alone),
    !run(d, Trade { out_ix: 0 }, r2, shared),
  }
}

// ------------------------------------------------------------------ CV3

test a98_another_markets_tokens_rejected() {
  // 25 NO of another market paid in place of this market's NO.
  let d = fresh(0)
  let paid = reserves(80, 100, min_ada)
    |> add(pool_hash, no_name(other_market), 25)
  let tx = trade_tx(
    [curve_input(own_ref, d, reserves(100, 100, min_ada))],
    [curve_output(chained(d, own_ref), paid)],
    [market_ref(open_market())],
    Some(900),
  )
  !trade(d, tx)
}

test a98_junk_token_added_rejected() {
  // A dust token left in the curve would grow its value with every trade.
  let d = fresh(0)
  let dusty = reserves(80, 125, min_ada) |> add(junk_policy, "dust", 1)
  let tx = trade_tx(
    [curve_input(own_ref, d, reserves(100, 100, min_ada))],
    [curve_output(chained(d, own_ref), dusty)],
    [market_ref(open_market())],
    Some(900),
  )
  !trade(d, tx)
}

test a98_lookalike_yes_rejected() {
  // YES-named tokens under another policy are not the market's YES.
  let d = fresh(0)
  let fake = from_lovelace(min_ada)
    |> add(pool_hash, no_name(market_id), 125)
    |> add(lookalike_policy, yes_name(market_id), 100)
  let tx = trade_tx(
    [curve_input(own_ref, d, reserves(100, 100, min_ada))],
    [curve_output(chained(d, own_ref), fake)],
    [market_ref(open_market())],
    Some(900),
  )
  !trade(d, tx)
}

test cv3_lovelace_taken_rejected() {
  let d = fresh(0)
  let tx = trade_tx(
    [curve_input(own_ref, d, reserves(100, 100, min_ada))],
    [curve_output(chained(d, own_ref), reserves(80, 125, min_ada - 1))],
    [market_ref(open_market())],
    Some(900),
  )
  !trade(d, tx)
}

// ------------------------------------------------------------------ A108-A110

test trade_adding_to_both_reserves_accepted() {
  // Paying both sides in is a gift to the maker: the product only grows.
  trade(fresh(30), swap(fresh(30), 100, 100, 101, 101, Some(900)))
}

test a108_both_reserves_grow_lovelace_taken_rejected() {
  // One YES and one NO in cannot buy the ADA the curve holds (CV3).
  let d = fresh(0)
  let tx = trade_tx(
    [curve_input(own_ref, d, reserves(100, 100, min_ada + 1_000_000))],
    [curve_output(chained(d, own_ref), reserves(101, 101, min_ada))],
    [market_ref(open_market())],
    Some(900),
  )
  !trade(d, tx)
}

test cv5_fee_at_the_bound_accepted() {
  // 10%, the cap: 100_000 NO in buys 82_568 YES, the most CV5 allows.
  let d = fresh(max_fee_bps)
  trade(d, swap(d, 1_000_000, 1_000_000, 917_432, 1_100_000, Some(900)))
}

test a109_fee_at_the_bound_charged_rejected() {
  // At the cap the same NO buys neither one YES more nor what a fee-less
  // curve would give.
  let d = fresh(max_fee_bps)
  and {
    !trade(d, swap(d, 1_000_000, 1_000_000, 917_431, 1_100_000, Some(900))),
    !trade(d, swap(d, 1_000_000, 1_000_000, 909_091, 1_100_000, Some(900))),
  }
}

test a110_two_curves_swapping_continuations_rejected() {
  // Two curves in one transaction, each pointed at the output that names the
  // other: neither output continues the curve that points at it. Pointed the
  // right way round, both trades are accepted.
  let d = fresh(0)
  let r2 = oref(tx_a, 1)
  let tx = trade_tx(
    [
      curve_input(own_ref, d, reserves(100, 100, min_ada)),
      curve_input(r2, d, reserves(100, 100, min_ada)),
    ],
    [
      curve_output(chained(d, r2), reserves(80, 125, min_ada)),
      curve_output(chained(d, own_ref), reserves(80, 125, min_ada)),
    ],
    [market_ref(open_market())],
    Some(900),
  )
  and {
    !run(d, Trade { out_ix: 0 }, own_ref, tx),
    !run(d, Trade { out_ix: 1 }, r2, tx),
    run(d, Trade { out_ix: 1 }, own_ref, tx),
    run(d, Trade { out_ix: 0 }, r2, tx),
  }
}

// ------------------------------------------------------------------ shape

test curve_missing_continuation() fail {
  let tx = swap(fresh(0), 100, 100, 80, 125, Some(900))
  trade(fresh(0), Transaction { ..tx, outputs: [] })
}

test curve_without_datum() fail {
  curve.curve.spend(
    outcome_hash,
    pool_hash,
    None,
    Close,
    own_ref,
    Transaction { ..placeholder, extra_signatories: [owner_key] },
  )
}

// ------------------------------------------------------------------ properties

/// Reserves, a trade size and a fee.
fn market_shape() -> Fuzzer<(Int, Int, Int, Int)> {
  fuzz.map4(
    fuzz.int_between(1, 1_000_000_000),
    fuzz.int_between(1, 1_000_000_000),
    fuzz.int_between(1, 1_000_000_000),
    fuzz.int_between(0, max_fee_bps),
    fn(x, y, a, f) { (x, y, a, f) },
  )
}

/// The most YES that `a` NO buys from reserves `x`, `y` at fee `f`, by
/// bisection on CV5 itself.
fn best_out(x: Int, y: Int, a: Int, f: Int) -> Int {
  search(x, y, a, f, 0, x - 1)
}

fn search(x: Int, y: Int, a: Int, f: Int, lo: Int, hi: Int) -> Int {
  if lo >= hi {
    lo
  } else {
    let mid = ( lo + hi + 1 ) / 2
    if holds_invariant(x, y, x - mid, y + a, f) {
      search(x, y, a, f, mid, hi)
    } else {
      search(x, y, a, f, lo, mid - 1)
    }
  }
}

test p25_accepted_trades_never_shrink_the_product(
  s via fuzz.both(market_shape(), fuzz.int_between(-1_000_000, 1_000_000)),
) {
  // Any move of the reserves by up to a million each way, in any direction.
  let ((x, y, a, f), b) = s
  let x2 = x + b
  let y2 = y + a % 2_000_001 - 1_000_000
  if holds_invariant(x, y, x2, y2, f) {
    x2 * y2 >= x * y
  } else {
    True
  }
}

test p26_a_split_trade_never_beats_the_whole(s via market_shape()) {
  // Buying YES with `a` NO at once gets at least as much as two halves.
  let (x, y, a, f) = s
  let half = a / 2
  let part1 = best_out(x, y, half, f)
  let part2 = best_out(x - part1, y + half, a - half, f)
  best_out(x, y, a, f) >= part1 + part2
}

test p28_the_validator_takes_the_most_cv5_allows_and_no_more(
  s via fuzz.both(market_shape(), fuzz.int_between(0, max_fee_bps)),
) {
  // The whole validator, on random reserves: the most YES that `a` NO buys at
  // fee `f` is accepted, one YES more is refused, and every lower fee `g`
  // accepts the same trade (the fee only ever asks for more).
  let ((x, y, a, f), g0) = s
  let g = g0 % ( f + 1 )
  let out = best_out(x, y, a, f)
  let df = fresh(f)
  let dg = fresh(g)
  and {
    trade(df, swap(df, x, y, x - out, y + a, Some(900))),
    trade(dg, swap(dg, x, y, x - out, y + a, Some(900))),
    !trade(df, swap(df, x, y, x - out - 1, y + a, Some(900))),
  }
}
