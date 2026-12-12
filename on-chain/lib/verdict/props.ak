//// Properties and unit tests for the pure kernel (spec/verdict.md §4-§6).
//// Each property emits labels so `aiken check` shows which cases it hit.

use aiken/builtin
use aiken/fuzz
use cardano/address.{Address, Inline, Pointer, Script, VerificationKey}
use verdict/accountant.{
  KAccountAfterDeadline, KBurnSet, KMerge, KMint, KMintLate, KMintUnequal,
  KMixed, KRedeem, KTouch, KUnpairedPending, Observation, account_ok, classify,
  sweep_split,
}
use verdict/config.{config_ok}
use verdict/fixtures.{
  bounds, default_config, key_a, key_addr, market, market_id, open_market, tusd,
}
use verdict/phase.{effective, fee, payout}
use verdict/tokens.{no_name, wf_addr, wf_cred, yes_name}
use verdict/types.{
  AssetClass, Decided, MarketConfig, Disputed, Effective, Final, No, Open, Outcome, Pending,
  Proposed, Status, TimedOut, VoidOutcome, Yes,
}

fn always() -> Bool {
  True
}

fn never() -> Bool {
  False
}

fn ob(y: Int, n: Int, pin: Int, pout: Int, delta: Int, lo: Option<Int>, hi: Option<Int>) {
  Observation {
    yes_minted: y,
    no_minted: n,
    pools_in: pin,
    pools_out: pout,
    delta,
    lo,
    hi,
  }
}

// ---------------------------------------------------------------- tokens (P11)

test p11_names_are_32_bytes_and_distinct() {
  and {
    builtin.length_of_bytearray(yes_name(market_id)) == 32,
    builtin.length_of_bytearray(no_name(market_id)) == 32,
    yes_name(market_id) != no_name(market_id),
  }
}

test p11_names_injective(
  pair via fuzz.both(fuzz.bytearray_between(32, 32), fuzz.bytearray_between(32, 32)),
) {
  let (a, b) = pair
  fuzz.label_when(a == b, @"same id", @"different ids")
  ( a == b ) || yes_name(a) != yes_name(b) && no_name(a) != no_name(b) && yes_name(
    a,
  ) != no_name(b)
}

// -------------------------------------------------------- well-formedness (P15)

test p15_wf_cred_exactly_28(n via fuzz.int_between(0, 40)) {
  fuzz.label_when(n == 28, @"28 bytes", @"other length")
  let h = builtin.slice_bytearray(0, n, #"000000000000000000000000000000000000000000000000000000000000000000000000000000000000")
  wf_cred(VerificationKey(h)) == ( n == 28 ) && wf_cred(Script(h)) == ( n == 28 )
}

test p15_wf_addr_shapes() {
  let good = key_addr(key_a)
  and {
    wf_addr(good),
    wf_addr(
      Address {
        payment_credential: VerificationKey(key_a),
        stake_credential: Some(Inline(Script(key_a))),
      },
    ),
    !wf_addr(
      Address {
        payment_credential: VerificationKey(key_a),
        stake_credential: Some(Pointer(1, 2, 3)),
      },
    ),
    !wf_addr(
      Address {
        payment_credential: VerificationKey(#"aa"),
        stake_credential: None,
      },
    ),
    !wf_addr(
      Address {
        payment_credential: VerificationKey(key_a),
        stake_credential: Some(Inline(Script(#"aabb"))),
      },
    ),
  }
}

// --------------------------------------------------------------- fees (P7)

test p7_fee_rounds_up_by_less_than_one(
  args via fuzz.both(fuzz.int_between(1, 1_000_000), fuzz.int_between(0, 200)),
) {
  let (k, bps) = args
  let unit = 1_000_000
  let f = fee(k, unit, bps)
  fuzz.label_when(k * unit * bps % 10000 == 0, @"exact", @"rounded up")
  f * 10000 >= k * unit * bps && ( f - 1 ) * 10000 < k * unit * bps
}

// ------------------------------------------------------------ sweep split (P8)

test p8_sweep_split_sums(
  args via fuzz.both(fuzz.int_between(0, 1_000_000_000), fuzz.int_between(0, 5_000)),
) {
  let (r, bps) = args
  let (protocol, creator) = sweep_split(r, bps)
  fuzz.label_when(creator == 0, @"zero creator share", @"positive creator share")
  protocol + creator == r && creator >= 0 && protocol >= creator
}

// ----------------------------------------------------------- payouts (P12, P4)

fn any_effective() -> Fuzzer<Effective> {
  fuzz.one_of(
    [Final(Yes), Final(No), Final(VoidOutcome), TimedOut, Pending],
  )
}

test p12_complete_sets_always_pay_unit(
  args via fuzz.both(any_effective(), fuzz.int_between(0, 1_000)),
) {
  let (e, k) = args
  fuzz.label_when(e == Pending, @"pending", @"resolved")
  payout(e, 2, k, k) == Some(k * 2)
}

test p4_payout_never_exceeds_backing(
  args via fuzz.both(
    any_effective(),
    fuzz.both(fuzz.int_between(0, 1_000), fuzz.int_between(0, 1_000)),
  ),
) {
  let (e, (y, n)) = args
  let unit = 2
  fuzz.label_when(y == n, @"paired", @"unpaired")
  when payout(e, unit, y, n) is {
    // Burning y YES and n NO frees at most unit * max(y, n) of backing.
    Some(p) -> p >= 0 && p <= unit * if y > n {
        y
      } else {
        n
      }
    None -> e == Pending && y != n
  }
}

// -------------------------------------------------- effective resolution (P10)

test p10_status_before_time() {
  and {
    // A Proposed market past the timeout is still governed by its proposal.
    effective(Proposed { outcome: Yes, finalize_after: 2_100 }, 2_000, Some(2_050)) == Pending,
    effective(Proposed { outcome: Yes, finalize_after: 2_100 }, 2_000, Some(2_100)) == Final(
      Yes,
    ),
    effective(Open, 2_000, Some(2_000)) == Pending,
    effective(Open, 2_000, Some(2_001)) == TimedOut,
    effective(Open, 2_000, None) == Pending,
    effective(Disputed { proposed: No, decide_by: 2_200 }, 2_000, Some(2_199)) == Pending,
    effective(Disputed { proposed: No, decide_by: 2_200 }, 2_000, Some(2_200)) == Final(
      VoidOutcome,
    ),
    effective(Decided { outcome: No }, 2_000, None) == Final(No),
  }
}

test p10_final_is_monotone_in_time(
  args via fuzz.both(fuzz.int_between(0, 5_000), fuzz.int_between(0, 5_000)),
) {
  let (a, b) = args
  let (l1, l2) =
    if a <= b {
      (a, b)
    } else {
      (b, a)
    }
  let st = Proposed { outcome: No, finalize_after: 2_500 }
  let e1 = effective(st, 2_000, Some(l1))
  let e2 = effective(st, 2_000, Some(l2))
  fuzz.label_when(e1 == Pending, @"early", @"final")
  e1 == Pending || e1 == e2
}

// ---------------------------------------------------- classification (P2, P13)

test p13_classify_is_total(
  args via fuzz.both(
    fuzz.both(fuzz.int_between(-5, 5), fuzz.int_between(-5, 5)),
    fuzz.both(fuzz.int_between(0, 3), fuzz.int_between(0, 6_000)),
  ),
) {
  let ((y, n), (pin, t)) = args
  let label = classify(open_market(), ob(y, n, pin, 1, 0, Some(t), Some(t)))
  fuzz.label(
    when label is {
      KMint -> @"mint"
      KMintUnequal -> @"mint_unequal"
      KMixed -> @"mixed"
      KBurnSet -> @"burn_set"
      KRedeem -> @"redeem"
      KUnpairedPending -> @"unpaired_pending"
      KMerge -> @"merge"
      KTouch -> @"touch"
      KMintLate -> @"mint_late"
      KAccountAfterDeadline -> @"after_deadline"
    },
  )
  True
}

test p2_unequal_or_mixed_mints_rejected(
  args via fuzz.both(fuzz.int_between(-50, 50), fuzz.int_between(1, 50)),
) {
  let (other, k) = args
  let delta = 1_000_000_000_000
  let o = ob(k, other, 0, 1, delta, Some(0), Some(500))
  fuzz.label_when(other < 0, @"mixed", @"unequal or equal")
  if other == k {
    account_ok(open_market(), o, always)
  } else {
    !account_ok(open_market(), o, always)
  }
}

// ------------------------------------------------------------ mints (P5, K11)

test p5_mint_requires_collateral_plus_fee(
  args via fuzz.both(fuzz.int_between(1, 100), fuzz.int_between(-3, 3)),
) {
  let (k, slack) = args
  let md = open_market()
  let need = k * md.unit + fee(k, md.unit, md.mint_fee_bps)
  let accepted = account_ok(md, ob(k, k, 0, 1, need + slack, None, Some(1_000)), always)
  fuzz.label_when(slack >= 0, @"enough", @"short")
  accepted == ( slack >= 0 )
}

test k1_mint_gated_by_settings_and_roles() {
  let md = open_market()
  let need = md.unit + fee(1, md.unit, md.mint_fee_bps)
  !account_ok(md, ob(1, 1, 0, 1, need, None, Some(900)), never)
}

test k11_mint_after_cutoff_or_unbounded_rejected() {
  let md = open_market()
  let lots = 1_000_000_000
  and {
    account_ok(md, ob(1, 1, 0, 1, lots, None, Some(1_000)), always),
    !account_ok(md, ob(1, 1, 0, 1, lots, None, Some(1_001)), always),
    !account_ok(md, ob(1, 1, 0, 1, lots, None, None), always),
    !account_ok(
      market(Proposed { outcome: Yes, finalize_after: 3_000 }),
      ob(1, 1, 0, 1, lots, None, Some(900)),
      always,
    ),
  }
}

// ---------------------------------------------------------- burns (K4-K9, K12)

test k4_burn_set_any_time_before_deadline() {
  let md = market(Proposed { outcome: Yes, finalize_after: 2_100 })
  and {
    account_ok(md, ob(-3, -3, 1, 0, -3 * md.unit, None, Some(1_500)), never),
    !account_ok(md, ob(-3, -3, 1, 0, -3 * md.unit - 1, None, Some(1_500)), never),
  }
}

test k5_redeem_yes_pays_unit_per_winner() {
  let md = market(Decided { outcome: Yes })
  and {
    account_ok(md, ob(-4, 0, 1, 1, -4 * md.unit, None, Some(4_000)), never),
    !account_ok(md, ob(-4, 0, 1, 1, -4 * md.unit - 1, None, Some(4_000)), never),
    // Losing tokens pay nothing.
    account_ok(md, ob(0, -4, 1, 1, 0, None, Some(4_000)), never),
    !account_ok(md, ob(0, -4, 1, 1, -1, None, Some(4_000)), never),
  }
}

test k7_void_pays_half() {
  let md = market(Disputed { proposed: Yes, decide_by: 2_300 })
  and {
    // After decide_by with no arbitration, the market is Void.
    account_ok(md, ob(-3, 0, 1, 1, -3 * md.unit / 2, Some(2_300), Some(2_400)), never),
    !account_ok(md, ob(-3, 0, 1, 1, -3 * md.unit / 2 - 1, Some(2_300), Some(2_400)), never),
  }
}

test k8_timeout_pays_half() {
  let md = open_market()
  and {
    account_ok(md, ob(0, -2, 1, 1, -md.unit, Some(2_001), Some(2_500)), never),
    !account_ok(md, ob(0, -2, 1, 1, -md.unit, Some(2_000), Some(2_500)), never),
  }
}

test k9_unpaired_pending_rejected() {
  let md = market(Proposed { outcome: Yes, finalize_after: 2_100 })
  and {
    // Inside the challenge window.
    !account_ok(md, ob(-1, 0, 1, 1, 0, Some(2_050), Some(2_150)), never),
    // No lower bound at all.
    !account_ok(md, ob(-1, 0, 1, 1, 0, None, Some(2_150)), never),
  }
}

test k12_no_accounting_after_claim_deadline() {
  let md = market(Decided { outcome: Yes })
  and {
    !account_ok(md, ob(-1, -1, 1, 0, 0, Some(4_000), Some(5_001)), never),
    !account_ok(md, ob(-1, -1, 1, 0, 0, Some(4_000), None), never),
  }
}

// ------------------------------------------------------------ merges (K10)

test k10_merge_must_reduce_pool_count() {
  let md = open_market()
  and {
    account_ok(md, ob(0, 0, 2, 1, 0, None, Some(1_500)), never),
    !account_ok(md, ob(0, 0, 2, 1, -1, None, Some(1_500)), never),
    // Touches: recreate one pool, deposit into a fresh one, no-op.
    !account_ok(md, ob(0, 0, 1, 1, 0, None, Some(1_500)), never),
    !account_ok(md, ob(0, 0, 0, 1, 5, None, Some(1_500)), never),
    !account_ok(md, ob(0, 0, 0, 0, 0, None, Some(1_500)), never),
  }
}

// ------------------------------------------------------------ config (P9)

test p9_default_config_in_bounds() {
  config_ok(bounds(), default_config())
}

test p9_config_bounds_enforced() {
  let c = default_config()
  and {
    !config_ok(bounds(), MarketConfig { ..c, mint_fee_bps: 201 }),
    !config_ok(bounds(), MarketConfig { ..c, creator_share_bps: 5_001 }),
    !config_ok(bounds(), MarketConfig { ..c, allowed_collateral: [] }),
    !config_ok(
      bounds(),
      MarketConfig { ..c, allowed_collateral: [AssetClass { policy: "", name: "" }] },
    ),
    !config_ok(bounds(), MarketConfig { ..c, allowed_collateral: [tusd(), tusd()] }),
    !config_ok(bounds(), MarketConfig { ..c, min_unit: 3 }),
    !config_ok(bounds(), MarketConfig { ..c, challenge_window: 9 }),
    !config_ok(bounds(), MarketConfig { ..c, min_claim_window: 29 }),
    !config_ok(
      bounds(),
      MarketConfig { ..c, min_trading_window: 366 * 86_400_000 },
    ),
    !config_ok(
      bounds(),
      MarketConfig {
        ..c,
        fee_address: Address {
          payment_credential: Script(key_a),
          stake_credential: None,
        },
      },
    ),
    !config_ok(bounds(), MarketConfig { ..c, guardian: Script(#"aabb") }),
  }
}

test p9_random_fees_accepted_iff_in_bounds(
  args via fuzz.both(fuzz.int_between(-10, 400), fuzz.int_between(-10, 6_000)),
) {
  let (fee_bps, share) = args
  let ok = fee_bps >= 0 && fee_bps <= 200 && share >= 0 && share <= 5_000
  fuzz.label_when(ok, @"in bounds", @"out of bounds")
  config_ok(
    bounds(),
    MarketConfig { ..default_config(), mint_fee_bps: fee_bps, creator_share_bps: share },
  ) == ok
}

// Silence unused-import warnings for types referenced only in patterns.
test fixture_types_compile() {
  let _s: Status = Open
  let _o: Outcome = VoidOutcome
  True
}

// ------------------------------------------------- spec gaps (added tests)

test p11_names_are_tag_byte_then_first_31_bytes() {
  let first_31 = #"01020304050607080910111213141516171819202122232425262728293031"
  and {
    yes_name(market_id) == builtin.cons_bytearray(1, first_31),
    no_name(market_id) == builtin.cons_bytearray(0, first_31),
  }
}

test k6_redeem_no_pays_unit_per_winner() {
  let md = market(Decided { outcome: No })
  and {
    account_ok(md, ob(0, -4, 1, 1, -4 * md.unit, None, Some(4_000)), never),
    !account_ok(md, ob(0, -4, 1, 1, -4 * md.unit - 1, None, Some(4_000)), never),
    // Losing tokens pay nothing.
    account_ok(md, ob(-4, 0, 1, 1, 0, None, Some(4_000)), never),
    !account_ok(md, ob(-4, 0, 1, 1, -1, None, Some(4_000)), never),
  }
}

test k2_one_sided_mint_rejected_in_any_shape() {
  let md = open_market()
  let lots = 1_000_000_000
  and {
    // A merge shape (2 pools in, 1 out) must not carry a YES-only or NO-only mint.
    !account_ok(md, ob(1, 0, 2, 1, lots, None, Some(900)), always),
    !account_ok(md, ob(0, 1, 2, 1, lots, None, Some(900)), always),
    // The same merge without a mint is accepted.
    account_ok(md, ob(0, 0, 2, 1, lots, None, Some(900)), always),
  }
}

test k10_merge_needs_one_pool_out() {
  let md = open_market()
  and {
    account_ok(md, ob(0, 0, 2, 1, 0, None, Some(1_500)), never),
    // Two empty pools spent and none recreated is a touch.
    !account_ok(md, ob(0, 0, 2, 0, 0, None, Some(1_500)), never),
  }
}

test p8_sweep_split_creator_rounds_down() {
  and {
    sweep_split(10_001, 3_000) == (7_001, 3_000),
    sweep_split(10_000, 3_000) == (7_000, 3_000),
  }
}

test p9_config_bounds_edges() {
  let c = default_config()
  let day = 86_400_000
  let asset = fn(i) { AssetClass { policy: tusd().policy, name: builtin.cons_bytearray(i, "") } }
  let eight = [asset(1), asset(2), asset(3), asset(4), asset(5), asset(6), asset(7), asset(8)]
  let name_32 = #"0000000000000000000000000000000000000000000000000000000000000000"
  and {
    // CF2: at most 8 assets; a name of at most 32 bytes.
    config_ok(bounds(), MarketConfig { ..c, allowed_collateral: eight }),
    !config_ok(bounds(), MarketConfig { ..c, allowed_collateral: [asset(9), ..eight] }),
    config_ok(bounds(), MarketConfig { ..c, allowed_collateral: [AssetClass { ..tusd(), name: name_32 }] }),
    !config_ok(
      bounds(),
      MarketConfig { ..c, allowed_collateral: [AssetClass { ..tusd(), name: builtin.cons_bytearray(0, name_32) }] },
    ),
    // CF3: 0 < min_unit <= 10^12.
    !config_ok(bounds(), MarketConfig { ..c, min_unit: 0 }),
    !config_ok(bounds(), MarketConfig { ..c, min_unit: -2 }),
    config_ok(bounds(), MarketConfig { ..c, min_unit: 1_000_000_000_000 }),
    !config_ok(bounds(), MarketConfig { ..c, min_unit: 1_000_000_000_002 }),
    // CF4: 0 <= creation fee <= 100 ADA.
    config_ok(bounds(), MarketConfig { ..c, creation_fee_lovelace: 100_000_000 }),
    !config_ok(bounds(), MarketConfig { ..c, creation_fee_lovelace: 100_000_001 }),
    !config_ok(bounds(), MarketConfig { ..c, creation_fee_lovelace: -1 }),
    // CF7: challenge window ceiling of 7 days.
    config_ok(bounds(), MarketConfig { ..c, challenge_window: 7 * day }),
    !config_ok(bounds(), MarketConfig { ..c, challenge_window: 7 * day + 1 }),
    // CF8: claim window ceiling of 365 days.
    config_ok(bounds(), MarketConfig { ..c, min_claim_window: 365 * day }),
    !config_ok(bounds(), MarketConfig { ..c, min_claim_window: 365 * day + 1 }),
    // CF9: trading and resolution windows between the floor and 365 days.
    !config_ok(bounds(), MarketConfig { ..c, min_trading_window: 9 }),
    config_ok(bounds(), MarketConfig { ..c, min_trading_window: 365 * day }),
    !config_ok(bounds(), MarketConfig { ..c, min_resolution_window: 9 }),
    config_ok(bounds(), MarketConfig { ..c, min_resolution_window: 365 * day }),
    !config_ok(bounds(), MarketConfig { ..c, min_resolution_window: 365 * day + 1 }),
    // CF10: a well-formed key address.
    !config_ok(
      bounds(),
      MarketConfig { ..c, fee_address: key_addr(#"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb") },
    ),
  }
}

test p7_fee_rounds_up_on_any_unit(
  args via fuzz.both(fuzz.int_between(1, 1_000), fuzz.both(fuzz.int_between(1, 500_000), fuzz.int_between(0, 200))),
) {
  let (k, (half_unit, bps)) = args
  let unit = 2 * half_unit
  let f = fee(k, unit, bps)
  fuzz.label_when(k * unit * bps % 10000 == 0, @"exact", @"rounded up")
  f * 10000 >= k * unit * bps && ( f - 1 ) * 10000 < k * unit * bps
}

test p9_collateral_policy_must_be_28_bytes() {
  let c = default_config()
  and {
    config_ok(bounds(), MarketConfig { ..c, allowed_collateral: [tusd()] }),
    !config_ok(
      bounds(),
      MarketConfig { ..c, allowed_collateral: [AssetClass { ..tusd(), policy: #"77" }] },
    ),
  }
}

test p9_fee_and_share_lower_bounds() {
  let c = default_config()
  and {
    config_ok(bounds(), MarketConfig { ..c, mint_fee_bps: 0, creator_share_bps: 0 }),
    !config_ok(bounds(), MarketConfig { ..c, mint_fee_bps: -1 }),
    !config_ok(bounds(), MarketConfig { ..c, creator_share_bps: -1 }),
  }
}
