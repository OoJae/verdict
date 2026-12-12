//// Properties of the range-event kernel (`verdict/events`): payouts never
//// exceed what the vault backs, the result rule, the case table and position
//// names. See `event` in spec/verdict.md §5 and Appendix A (P16-P21).

use aiken/builtin
use aiken/collection/list
use aiken/fuzz
use verdict/events.{
  EkBurnSet, EkMint, EkRedeem, EventDatum, EventObservation, EventPending,
  EventResult, EventVoid, Options, Ranges, Winner, account_ok, classify,
  outcome_name, payout, result_of,
}
use verdict/fixtures.{key_addr, key_b, key_c, market_id, tusd}
use verdict/phase.{fee}
use verdict/types.{Effective, Final, No, Pending, TimedOut, VoidOutcome, Yes}

fn event(n: Int, unit: Int) -> EventDatum {
  EventDatum {
    event_id: market_id,
    question_hash: #"2222222222222222222222222222222222222222222222222222222222222222",
    kind: Options,
    markets: list.repeat(market_id, n),
    collateral: tusd(),
    unit,
    cutoff: 1_000,
    claim_deadline: 4_000,
    mint_fee_bps: 50,
    creator_share_bps: 3_000,
    fee_address: key_addr(key_b),
    creator: key_addr(key_c),
  }
}

fn max_of(xs: List<Int>) -> Int {
  list.foldl(xs, 0, fn(x, m) { if x > m { x } else { m } })
}

fn sum(xs: List<Int>) -> Int {
  list.foldl(xs, 0, fn(x, s) { s + x })
}

/// A result for an event with `n` outcomes: a winner among them, or Void.
fn any_result(n: Int) -> Fuzzer<EventResult> {
  fuzz.either(fuzz.int_between(0, n - 1) |> fuzz.map(Winner), fuzz.constant(EventVoid))
}

/// Burns of an event with 2 to 8 outcomes, with its result and unit.
fn burns() -> Fuzzer<(List<Int>, EventResult, Int)> {
  let n <- fuzz.and_then(fuzz.int_between(2, 8))
  let burnt <- fuzz.and_then(fuzz.list_between(fuzz.int_between(0, 20), n, n))
  let r <- fuzz.and_then(any_result(n))
  let unit <- fuzz.map(fuzz.int_between(n, 10_000_000))
  (burnt, r, unit)
}

// ---------------------------------------------------------------- P16, P20

test p16_payout_never_exceeds_backing(case via burns()) {
  let (burnt, r, unit) = case
  fuzz.label_when(r == EventVoid, @"void", @"winner")
  when payout(r, unit, burnt) is {
    // Each set backs unit, and the largest outcome supply bounds the sets
    // these tokens can be part of.
    Some(owed) -> owed >= 0 && owed <= unit * max_of(burnt)
    None -> False
  }
}

test p16_void_pays_a_floor_of_one_nth(case via burns()) {
  let (burnt, _, unit) = case
  let n = list.length(burnt)
  expect Some(owed) = payout(EventVoid, unit, burnt)
  // Complete sets pay unit each; otherwise floor(total * unit / n).
  owed * n <= sum(burnt) * unit && ( owed + 1 ) * n > sum(burnt) * unit || owed * n == sum(
    burnt,
  ) * unit
}

test p20_complete_sets_pay_unit_whatever_the_result(
  case via fuzz.tuple3(fuzz.int_between(2, 8), fuzz.int_between(1, 50), fuzz.int_between(8, 10_000_000)),
) {
  let (n, sets, unit) = case
  let burnt = list.repeat(sets, n)
  list.all(
    [Winner(0), Winner(n - 1), EventVoid, EventPending],
    fn(r) { payout(r, unit, burnt) == Some(sets * unit) },
  )
}

test p20_unpaired_burns_wait_for_the_result(case via burns()) {
  let (burnt, _, unit) = case
  let paired = list.all(burnt, fn(b) { Some(b) == list.head(burnt) })
  fuzz.label_when(paired, @"complete sets", @"unpaired")
  paired || payout(EventPending, unit, burnt) == None
}

// ---------------------------------------------------------------- P17

fn effective_fuzzer() -> Fuzzer<Effective> {
  fuzz.one_of(
    [Final(Yes), Final(No), Final(Yes), Final(No), Final(VoidOutcome), TimedOut, Pending],
  )
}

fn is_yes(e: Effective) -> Bool {
  e == Final(Yes)
}

test p17_result_rule(
  linked via fuzz.list_between(effective_fuzzer(), 1, 8),
) {
  let pending = list.any(linked, fn(e) { e == Pending })
  let void = list.any(linked, fn(e) { e == TimedOut || e == Final(VoidOutcome) })
  let m = list.length(linked)
  let yes = list.map(linked, is_yes)
  // Range k: exactly the k lowest thresholds answer Yes.
  let range_fits =
    fn(k) { list.indexed_map(yes, fn(i, y) { y == ( i < k ) }) |> list.all(fn(b) { b }) }
  // Option k: market k alone answers Yes.
  let option_fits =
    fn(k) { list.indexed_map(yes, fn(i, y) { y == ( i == k ) }) |> list.all(fn(b) { b }) }
  let ranges = result_of(Ranges, linked)
  let options = result_of(Options, linked)
  fuzz.label_when(pending, @"pending", when ranges is {
    Winner(_) -> @"ranges winner"
    _ -> @"ranges void"
  })
  if pending {
    ranges == EventPending && options == EventPending
  } else if void {
    ranges == EventVoid && options == EventVoid
  } else {
    and {
      when ranges is {
        Winner(k) -> k >= 0 && k <= m && range_fits(k)
        EventVoid -> !list.any(list.range(0, m), range_fits)
        EventPending -> False
      },
      when options is {
        Winner(k) -> k >= 0 && k < m && option_fits(k)
        EventVoid -> !list.any(list.range(0, m - 1), option_fits)
        EventPending -> False
      },
    }
  }
}

test p17_examples() {
  and {
    result_of(Ranges, [Final(Yes), Final(No), Final(No)]) == Winner(1),
    result_of(Ranges, [Final(No), Final(No), Final(No)]) == Winner(0),
    result_of(Ranges, [Final(Yes), Final(Yes), Final(Yes)]) == Winner(3),
    result_of(Ranges, [Final(No), Final(Yes), Final(No)]) == EventVoid,
    result_of(Options, [Final(No), Final(Yes), Final(No)]) == Winner(1),
    result_of(Options, [Final(Yes), Final(Yes), Final(No)]) == EventVoid,
    result_of(Options, [Final(No), Final(No), Final(No)]) == EventVoid,
    result_of(Options, [Final(No), TimedOut, Final(Yes)]) == EventVoid,
    result_of(Ranges, [Final(Yes), Pending, Final(VoidOutcome)]) == EventPending,
  }
}

// ---------------------------------------------------------------- P18, P21

fn observation() -> Fuzzer<(Int, EventObservation, EventResult)> {
  let n <- fuzz.and_then(fuzz.int_between(2, 8))
  let minted <-
    fuzz.and_then(
      fuzz.either(
        fuzz.int_between(-3, 3) |> fuzz.map(fn(q) { list.repeat(q, n) }),
        fuzz.list_between(fuzz.int_between(-3, 3), n, n),
      ),
    )
  let delta <- fuzz.and_then(fuzz.int_between(-5_000_000, 5_000_000))
  let lo <- fuzz.and_then(fuzz.option(fuzz.int_between(0, 5_000)))
  let hi <- fuzz.and_then(fuzz.option(fuzz.int_between(0, 5_000)))
  let r <- fuzz.map(fuzz.either(any_result(n), fuzz.constant(EventPending)))
  (n, EventObservation { minted, delta, lo, hi }, r)
}

test p18_only_mint_burn_and_redeem_are_ever_accepted(case via observation()) {
  let (n, ob, r) = case
  let ed = event(n, 1_000_000)
  let label = classify(ed, ob, r)
  let ok = account_ok(ed, ob, fn() { r }, fn() { True })
  fuzz.label_when(ok, @"accepted", @"rejected")
  !ok || label == EkMint || label == EkBurnSet || label == EkRedeem
}

test p18_settings_are_read_only_to_mint(case via observation()) {
  let (n, ob, r) = case
  let ed = event(n, 1_000_000)
  // With a paused config (mint_extra False), only a mint changes its answer.
  let paused = account_ok(ed, ob, fn() { r }, fn() { False })
  let live = account_ok(ed, ob, fn() { r }, fn() { True })
  paused == live || classify(ed, ob, r) == EkMint && live && !paused
}

test p21_mint_accepted_iff_it_pays_unit_plus_fee(
  case via fuzz.tuple3(fuzz.int_between(2, 8), fuzz.int_between(1, 100), fuzz.int_between(-3, 3)),
) {
  let (n, k, off) = case
  let ed = event(n, 1_000_000)
  let need = k * ed.unit + fee(k, ed.unit, ed.mint_fee_bps)
  let ob =
    EventObservation { minted: list.repeat(k, n), delta: need + off, lo: None, hi: Some(900) }
  account_ok(ed, ob, fn() { EventPending }, fn() { True }) == ( off >= 0 )
}

// ---------------------------------------------------------------- P19

test p19_names_are_31_bytes_and_distinct_per_outcome() {
  let names = list.map(list.range(0, 7), fn(k) { outcome_name(market_id, k) })
  and {
    list.all(names, fn(x) { builtin.length_of_bytearray(x) == 31 }),
    list.length(list.unique(names)) == 8,
    // 31 bytes: no position is ever a 32-byte beacon name.
    !list.has(names, market_id),
  }
}

test p19_names_differ_across_events(
  pair via fuzz.both(fuzz.bytearray_between(32, 32), fuzz.bytearray_between(32, 32)),
) {
  let (a, b) = pair
  let same_prefix = builtin.slice_bytearray(0, 30, a) == builtin.slice_bytearray(0, 30, b)
  fuzz.label_when(same_prefix, @"same 30-byte prefix", @"different ids")
  same_prefix || list.all(
    list.range(0, 7),
    fn(k) { list.all(list.range(0, 7), fn(j) { outcome_name(a, k) != outcome_name(b, j) }) },
  )
}
