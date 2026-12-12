//// Properties of the combo settlement rule (`verdict/combo`, spec/verdict.md
//// §5 `combo` and Appendix A). Each property emits labels so `aiken check`
//// shows which cases it hit.

use aiken/collection/list
use aiken/fuzz
use verdict/combo.{
  Decision, DropLeg, Hit, LegResult, LegVoid, MakerWins, Miss, OnVoid, Refund,
  RefundAll, TakerWins, Unknown, decide, leg_result, shares,
}
use verdict/phase.{effective}
use verdict/types.{
  Decided, Disputed, Final, No, Open, Pending, Proposed, TimedOut, VoidOutcome,
  Yes,
}

fn any_result() -> Fuzzer<LegResult> {
  fuzz.one_of([Hit, Miss, LegVoid, Unknown])
}

fn known_result() -> Fuzzer<LegResult> {
  fuzz.one_of([Hit, Miss, LegVoid])
}

fn any_rule() -> Fuzzer<OnVoid> {
  fuzz.one_of([RefundAll, DropLeg])
}

fn any_decision() -> Fuzzer<Decision> {
  fuzz.one_of([MakerWins, TakerWins, Refund])
}

/// `results` with each Unknown replaced, in order, by the next of `later`.
fn fill(results: List<LegResult>, later: List<LegResult>) -> List<LegResult> {
  when results is {
    [] -> []
    [Unknown, ..rest] ->
      when later is {
        [x, ..more] -> [x, ..fill(rest, more)]
        [] -> [Unknown, ..fill(rest, [])]
      }
    [r, ..rest] -> [r, ..fill(rest, later)]
  }
}

// ---------------------------------------------------------------- shares (P16)

test p16_shares_add_up_to_the_pot(
  args via fuzz.tuple3(
    fuzz.int_between(1, 1_000_000_000),
    fuzz.int_between(1, 1_000_000_000),
    any_decision(),
  ),
) {
  let (m, t, d) = args
  let (to_maker, to_taker) = shares(d, m, t)
  fuzz.label_when(d == Refund, @"refund", @"one side wins")
  and {
    to_maker + to_taker == m + t,
    to_maker >= 0,
    to_taker >= 0,
  }
}

test p16_each_share_by_decision() {
  and {
    shares(MakerWins, 50, 10) == (60, 0),
    shares(TakerWins, 50, 10) == (0, 60),
    shares(Refund, 50, 10) == (50, 10),
  }
}

// ---------------------------------------------------------- decisions (P17)

test p17_a_decision_stands_as_legs_are_read(
  args via fuzz.tuple3(
    fuzz.list_between(any_result(), 1, 8),
    fuzz.list_between(known_result(), 8, 8),
    any_rule(),
  ),
) {
  let (now, later, rule) = args
  let early = decide(now, rule)
  fuzz.label_when(early == None, @"undecided", @"decided")
  when early is {
    None -> True
    Some(d) -> decide(fill(now, later), rule) == Some(d)
  }
}

test p17_a_miss_decides_for_the_maker(
  args via fuzz.both(fuzz.list_between(any_result(), 0, 7), any_rule()),
) {
  let (others, rule) = args
  fuzz.label_when(list.has(others, Unknown), @"others pending", @"others known")
  decide([Miss, ..others], rule) == Some(MakerWins) && decide(
    list.concat(others, [Miss]),
    rule,
  ) == Some(MakerWins)
}

test p17_undecided_while_a_leg_is_unknown_and_none_missed(
  args via fuzz.both(
    fuzz.list_between(fuzz.one_of([Hit, LegVoid, Unknown]), 0, 7),
    any_rule(),
  ),
) {
  let (others, rule) = args
  decide([Unknown, ..others], rule) == None
}

test p17_the_case_table() {
  and {
    decide([Hit, Hit, Hit], RefundAll) == Some(TakerWins),
    decide([Hit, Miss, Hit], RefundAll) == Some(MakerWins),
    decide([Hit, LegVoid, Hit], RefundAll) == Some(Refund),
    decide([Hit, LegVoid, Hit], DropLeg) == Some(TakerWins),
    decide([LegVoid, LegVoid], DropLeg) == Some(Refund),
    decide([LegVoid, LegVoid], RefundAll) == Some(Refund),
    decide([Miss, LegVoid], DropLeg) == Some(MakerWins),
    decide([Miss, Unknown], RefundAll) == Some(MakerWins),
    decide([Hit, Unknown], DropLeg) == None,
    decide([], RefundAll) == None,
    decide([], DropLeg) == None,
  }
}

test p17_leg_results_from_effective_resolution() {
  and {
    leg_result(Final(Yes), Yes) == Hit,
    leg_result(Final(No), No) == Hit,
    leg_result(Final(No), Yes) == Miss,
    leg_result(Final(Yes), No) == Miss,
    leg_result(Final(VoidOutcome), Yes) == LegVoid,
    leg_result(TimedOut, No) == LegVoid,
    leg_result(Pending, Yes) == Unknown,
  }
}

test p17_a_leg_reads_as_the_pool_pays() {
  // Fixture times: timeout 2_000; a proposal final at 1_500; a dispute
  // decided by 1_600.
  let read = fn(s, lo) { leg_result(effective(s, 2_000, Some(lo)), Yes) }
  and {
    read(Open, 2_000) == Unknown,
    read(Open, 2_001) == LegVoid,
    read(Proposed { outcome: Yes, finalize_after: 1_500 }, 1_499) == Unknown,
    read(Proposed { outcome: Yes, finalize_after: 1_500 }, 1_500) == Hit,
    read(Proposed { outcome: No, finalize_after: 1_500 }, 1_500) == Miss,
    read(Disputed { proposed: Yes, decide_by: 1_600 }, 1_599) == Unknown,
    read(Disputed { proposed: Yes, decide_by: 1_600 }, 1_600) == LegVoid,
    read(Decided { outcome: No }, 0) == Miss,
  }
}

// ------------------------------------------------------------ order (P18)

test p18_the_order_of_legs_does_not_matter(
  args via fuzz.tuple3(
    fuzz.list_between(any_result(), 1, 8),
    fuzz.int_between(0, 7),
    any_rule(),
  ),
) {
  let (results, k, rule) = args
  let rotated = list.concat(list.drop(results, k), list.take(results, k))
  fuzz.label_when(decide(results, rule) == None, @"undecided", @"decided")
  and {
    decide(list.reverse(results), rule) == decide(results, rule),
    decide(rotated, rule) == decide(results, rule),
  }
}
