//// Validator-level tests for `pool` and its accountant case table
//// (spec/verdict.md §5) as paired must-reject cases. Each case is a base transaction the handler
//// accepts plus a mutation it rejects. A handler rejects either by
//// returning False (`!run(..)`) or by failing an `expect` (a `fail` test).
////
//// Fixture market (lib/verdict/fixtures.ak): unit 1_000_000, mint fee 50 bps
//// (fee(1) = 5_000), cutoff 1_000, resolve_after 1_000, resolution timeout
//// 2_000, challenge window 100, claim deadline D = 5_000, creator share 30%.

use aiken/interval
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{add, from_asset, from_lovelace}
use cardano/certificate.{
  Certificate, DelegateBlockProduction, DelegateCredential, RegisterCredential,
  UnregisterCredential,
}
use cardano/transaction.{Output, Transaction, placeholder}
use pool
use verdict/fixtures.{
  default_config, key_addr, market, market_id, open_market, outcome_hash,
  pool_hash, settings_name, settings_policy, tusd_policy,
}
use verdict/tokens.{yes_name}
use verdict/types.{
  Account, Creator, Decided, MarketDatum, No, PoolDatum, Proposed,
  Protocol, Single, SweepRole, SweepTag, Yes,
}
use verdict/vtest.{
  attacker_key, default_settings_ref, junk_policy, lookalike_policy,
  market_ref, min_ada, oref, output, plain_output, pool_addr, pool_input,
  pool_output, pool_tx, positions, settings_ref, settings_ref_under, snapshot,
  tusd_value, tx_a, unit, withdraw_pool,
}

const fee1: Int = 5_000

fn run(tx: Transaction) -> Bool {
  pool.pool.withdraw(
    outcome_hash,
    settings_policy,
    settings_name,
    Account { markets: [market_id] },
    Script(pool_hash),
    tx,
  )
}

fn run_markets(markets: List<ByteArray>, tx: Transaction) -> Bool {
  pool.pool.withdraw(
    outcome_hash,
    settings_policy,
    settings_name,
    Account { markets },
    Script(pool_hash),
    tx,
  )
}

fn refs(md: MarketDatum) {
  [market_ref(md), default_settings_ref()]
}

// =========================================================== K1 mint

/// One complete set minted into a fresh pool, well before the cutoff.
fn k1_base_with(md: MarketDatum, outs: List<Output>) -> Transaction {
  pool_tx(
    [],
    refs(md),
    outs,
    positions(market_id, 1, 1),
    interval.between(0, 900),
  )
}

fn k1_base() -> Transaction {
  k1_base_with(open_market(), [pool_output(open_market(), unit + fee1)])
}

test k1_mint_fresh_pool() {
  run(k1_base())
}

test k1_mint_at_cutoff_with_lo_unbounded() {
  // P6b: no lower bound is needed; hi == cutoff is the last valid slot.
  run(Transaction { ..k1_base(), validity_range: interval.before(1_000) })
}

test k1_mint_short_by_one_rejected() {
  !run(k1_base_with(open_market(), [pool_output(open_market(), unit + fee1 - 1)]))
}

test k1_mint_tops_up_existing_pool() {
  let md = open_market()
  run(
    pool_tx(
      [pool_input(0, md, 4 * unit)],
      refs(md),
      [pool_output(md, 6 * unit + 10_000)],
      positions(market_id, 2, 2),
      interval.between(0, 900),
    ),
  )
}

// ---------------------------------------------- A1 look-alike / foreign beacon

test a1_beacon_under_lookalike_policy_rejected() fail {
  let md = open_market()
  let fake =
    vtest.input(
      oref(vtest.tx_b, 0),
      output(
        vtest.outcome_addr(),
        from_lovelace(min_ada) |> add(lookalike_policy, market_id, 1),
        md,
      ),
    )
  run(Transaction { ..k1_base(), reference_inputs: [fake, default_settings_ref()] })
}

test a1_beacon_at_foreign_address_rejected() fail {
  let md = open_market()
  let foreign =
    vtest.input(
      oref(vtest.tx_b, 0),
      output(key_addr(attacker_key), vtest.beacon_value(market_id), md),
    )
  run(
    Transaction { ..k1_base(), reference_inputs: [foreign, default_settings_ref()] },
  )
}

// ---------------------------------------------------- A3 / K11 mint late

test a3_mint_one_slot_after_cutoff_rejected() {
  !run(Transaction { ..k1_base(), validity_range: interval.between(0, 1_001) })
}

test a3_mint_with_unbounded_hi_rejected() {
  !run(Transaction { ..k1_base(), validity_range: interval.after(0) })
}

test k11_mint_on_proposed_market_rejected() {
  let md = market(Proposed { outcome: Yes, finalize_after: 1_600 })
  !run(k1_base_with(md, [pool_output(md, unit + fee1)]))
}

// ------------------------------------------------- A6 / A6b / A7 / A8 unclean

fn with_output(o: Output) -> Transaction {
  k1_base_with(open_market(), [o])
}

test a6_junk_token_in_pool_output_rejected() fail {
  let o = pool_output(open_market(), unit + fee1)
  run(with_output(Output { ..o, value: o.value |> add(junk_policy, "junk", 1) }))
}

test a6b_sibling_token_in_pool_output_rejected() fail {
  let o = pool_output(open_market(), unit + fee1)
  run(with_output(Output { ..o, value: o.value |> add(tusd_policy, "tUSDx", 1) }))
}

test a6b_sibling_token_paid_instead_of_collateral_rejected() fail {
  // The output carries the right quantity under the collateral policy but
  // the wrong name.
  let o =
    output(
      pool_addr(),
      from_lovelace(min_ada) |> add(tusd_policy, "tUSDx", unit + fee1),
      snapshot(open_market()),
    )
  run(with_output(o))
}

test a7_stake_credential_on_pool_output_rejected() fail {
  let o = pool_output(open_market(), unit + fee1)
  let staked =
    Address {
      payment_credential: Script(pool_hash),
      stake_credential: Some(Inline(VerificationKey(attacker_key))),
    }
  run(with_output(Output { ..o, address: staked }))
}

test a8_reference_script_on_pool_output_rejected() fail {
  let o = pool_output(open_market(), unit + fee1)
  run(
    with_output(
      Output {
        ..o,
        reference_script: Some(
          #"0123456789abcdef0123456789abcdef0123456789abcdef01234567",
        ),
      },
    ),
  )
}

test k1_pool_output_without_datum_rejected() fail {
  run(with_output(plain_output(pool_addr(), tusd_value(unit + fee1))))
}

// ---------------------------------------------------------- A9 / A10

test a9_unequal_mint_rejected() {
  let md = open_market()
  !run(
    pool_tx(
      [],
      refs(md),
      [pool_output(md, 10 * unit + 50_000)],
      positions(market_id, 10, 9),
      interval.between(0, 900),
    ),
  )
}

test a10_mint_yes_burn_no_rejected() {
  let md = open_market()
  !run(
    pool_tx(
      [pool_input(0, md, 3 * unit)],
      refs(md),
      [pool_output(md, 3 * unit)],
      positions(market_id, 1, -1),
      interval.between(0, 900),
    ),
  )
}

// ------------------------------------------------------------ A20 / A22

test a20_mint_while_paused_rejected() {
  let paused = settings_ref(vtest_paused())
  !run(Transaction { ..k1_base(), reference_inputs: [market_ref(open_market()), paused] })
}

fn vtest_paused() {
  types.MarketConfig { ..default_config(), paused: True }
}

test a22_settings_nft_under_lookalike_policy_rejected() fail {
  let fake = settings_ref_under(lookalike_policy, default_config())
  run(Transaction { ..k1_base(), reference_inputs: [market_ref(open_market()), fake] })
}

test k1_mint_without_settings_rejected() fail {
  run(Transaction { ..k1_base(), reference_inputs: [market_ref(open_market())] })
}

// ------------------------------------------------------- A33 / K16 roles

fn k1_on(md: MarketDatum) -> Bool {
  run(k1_base_with(md, [pool_output(md, unit + fee1)]))
}

test a33_pool_as_resolver_rejected() {
  !k1_on(MarketDatum { ..open_market(), resolver: Single(Script(pool_hash)) })
}

test a33_pool_as_guardian_rejected() {
  !k1_on(MarketDatum { ..open_market(), guardian: Script(pool_hash) })
}

test a33_pool_as_creator_rejected() {
  !k1_on(MarketDatum { ..open_market(), creator: address.from_script(pool_hash) })
}

test a33_outcome_as_creator_rejected() {
  !k1_on(
    MarketDatum { ..open_market(), creator: address.from_script(outcome_hash) },
  )
}

test a33_pool_as_fee_address_rejected() {
  !k1_on(
    MarketDatum { ..open_market(), fee_address: address.from_script(pool_hash) },
  )
}

test a33_outcome_as_fee_address_rejected() {
  !k1_on(
    MarketDatum {
      ..open_market(),
      fee_address: address.from_script(outcome_hash),
    },
  )
}

// ------------------------------------------------------------------- A44

test a44_two_pool_outputs_rejected() fail {
  let md = open_market()
  run(k1_base_with(md, [pool_output(md, unit), pool_output(md, fee1)]))
}

// =========================================================== K4 burn set

fn k4_tx(md: MarketDatum, out_q: Int) -> Transaction {
  pool_tx(
    [pool_input(0, md, 3 * unit + fee1)],
    [market_ref(md)],
    [pool_output(md, out_q)],
    positions(market_id, -1, -1),
    interval.before(4_000),
  )
}

test k4_burn_set_without_settings_or_lower_bound() {
  run(k4_tx(open_market(), 2 * unit + fee1))
}

test k4_burn_set_overpaid_rejected() {
  !run(k4_tx(open_market(), 2 * unit + fee1 - 1))
}

test k4_burn_set_after_resolution() {
  run(k4_tx(market(Decided { outcome: No }), 2 * unit + fee1))
}

// ------------------------------------------- A6b sibling token in a pool input

fn sibling_input_tx(out_q: Int) -> Transaction {
  let md = open_market()
  let p = pool_input(0, md, 3 * unit)
  let with_sibling =
    vtest.input(
      p.output_reference,
      Output { ..p.output, value: p.output.value |> add(tusd_policy, "tUSDx", 5 * unit) },
    )
  pool_tx(
    [with_sibling],
    [market_ref(md)],
    [pool_output(md, out_q)],
    positions(market_id, -1, -1),
    interval.between(0, 4_000),
  )
}

test a6b_sibling_in_input_not_counted() {
  run(sibling_input_tx(2 * unit))
}

test a6b_sibling_in_input_cannot_fund_payout_rejected() {
  !run(sibling_input_tx(2 * unit - 1))
}

// ------------------------------------------------------------- A27

test a27_non_canonical_pool_datum_rejected() fail {
  let md = open_market()
  let bad: PoolDatum = PoolDatum { ..snapshot(md), creator_share_bps: 0 }
  let p =
    vtest.input(oref(tx_a, 0), output(pool_addr(), tusd_value(3 * unit), bad))
  run(Transaction { ..k4_tx(md, 2 * unit), inputs: [p] })
}

test a27_foreign_market_pool_input_rejected() fail {
  // A pool input of another market cannot join this market's equation.
  let md = open_market()
  let other: PoolDatum = PoolDatum { ..snapshot(md), market_id: #"ff" }
  let p = vtest.input(oref(tx_a, 1), output(pool_addr(), tusd_value(unit), other))
  let base = k4_tx(md, 2 * unit + fee1)
  run(Transaction { ..base, inputs: [p, ..base.inputs] })
}

// =========================================================== K5 redeem

fn decided_yes() -> MarketDatum {
  market(Decided { outcome: Yes })
}

fn k5_tx(y: Int, n: Int, out_q: Int, lo: Int, hi: Int) -> Transaction {
  let md = decided_yes()
  pool_tx(
    [pool_input(0, md, 3 * unit + fee1)],
    [market_ref(md)],
    [pool_output(md, out_q)],
    positions(market_id, y, n),
    interval.between(lo, hi),
  )
}

test k5_redeem_yes_after_decided() {
  run(k5_tx(-2, 0, unit + fee1, 2_500, 3_000))
}

test k5_redeem_overpaid_rejected() {
  !run(k5_tx(-2, 0, unit + fee1 - 1, 2_500, 3_000))
}

test k5_redeem_losing_side_pays_nothing() {
  // Burning NO on a Yes market is accepted only when nothing leaves.
  run(k5_tx(0, -2, 3 * unit + fee1, 2_500, 3_000))
}

test k5_redeem_losing_side_paid_rejected() {
  !run(k5_tx(0, -2, unit + fee1, 2_500, 3_000))
}

// ---------------------------------------------------------- A14 / K12

test a14_redeem_up_to_deadline() {
  run(k5_tx(-2, 0, unit + fee1, 4_900, 5_000))
}

test a14_redeem_straddling_deadline_rejected() {
  !run(k5_tx(-2, 0, unit + fee1, 4_900, 5_001))
}

test a14_redeem_after_deadline_rejected() {
  // lo > D selects SWEEP mode, which forbids a pool output.
  !run(k5_tx(-2, 0, unit + fee1, 5_001, 5_100))
}

test a14_redeem_with_unbounded_hi_rejected() {
  !run(Transaction { ..k5_tx(-2, 0, unit + fee1, 2_500, 3_000), validity_range: interval.after(2_500) })
}

// ------------------------------------------------------------------ A2

fn a2_tx(out_q: Int) -> Transaction {
  let md = decided_yes()
  pool_tx(
    [pool_input(0, md, 2 * unit), pool_input(1, md, 2 * unit)],
    [market_ref(md)],
    [pool_output(md, out_q)],
    positions(market_id, -1, 0),
    interval.between(2_500, 3_000),
  )
}

test a2_two_pool_inputs_pay_once() {
  run(a2_tx(3 * unit))
}

test a2_two_pool_inputs_paying_twice_rejected() {
  !run(a2_tx(2 * unit))
}

// =========================================== K8 timeout / A13 / A38 / A12

fn single_burn_tx(md: MarketDatum, out_q: Int, lo: Int, hi: Int) -> Transaction {
  pool_tx(
    [pool_input(0, md, 3 * unit)],
    [market_ref(md)],
    [pool_output(md, out_q)],
    positions(market_id, -1, 0),
    interval.between(lo, hi),
  )
}

test k8_timeout_half_claim() {
  run(single_burn_tx(open_market(), 3 * unit - unit / 2, 2_001, 2_500))
}

test k8_timeout_full_claim_rejected() {
  !run(single_burn_tx(open_market(), 2 * unit, 2_001, 2_500))
}

test a13_unpaired_redeem_straddling_timeout_rejected() {
  !run(single_burn_tx(open_market(), 3 * unit - unit / 2, 1_900, 2_500))
}

test a13_unpaired_redeem_without_lower_bound_rejected() {
  !run(
    Transaction {
      ..single_burn_tx(open_market(), 3 * unit - unit / 2, 2_001, 2_500),
      validity_range: interval.before(2_500),
    },
  )
}

test a38_timeout_claim_on_late_proposal_rejected() {
  // Proposed one slot before rt: after rt the market is governed by its
  // proposal (Pending until f), not by the timeout.
  let md = market(Proposed { outcome: Yes, finalize_after: 1_999 + 100 })
  !run(single_burn_tx(md, 3 * unit - unit / 2, 2_001, 2_050))
}

test a12_unpaired_burn_after_challenge_window() {
  let md = market(Proposed { outcome: Yes, finalize_after: 1_600 })
  run(single_burn_tx(md, 2 * unit, 1_600, 1_700))
}

test a12_unpaired_burn_during_challenge_window_rejected() {
  let md = market(Proposed { outcome: Yes, finalize_after: 1_600 })
  !run(single_burn_tx(md, 2 * unit, 1_599, 1_700))
}

// =========================================================== K10 merge

fn merge_tx(ins: List<Int>, out_q: Int) -> Transaction {
  let md = open_market()
  pool_tx(
    list_inputs(md, ins, 0),
    [market_ref(md)],
    [pool_output(md, out_q)],
    assets.zero,
    interval.between(0, 4_000),
  )
}

fn list_inputs(md: MarketDatum, qs: List<Int>, ix: Int) {
  when qs is {
    [] -> []
    [q, ..rest] -> [pool_input(ix, md, q), ..list_inputs(md, rest, ix + 1)]
  }
}

test k10_merge_two_pools() {
  run(merge_tx([unit, 2 * unit], 3 * unit))
}

test a40_merge_with_negative_delta_rejected() {
  !run(merge_tx([unit, 2 * unit], 3 * unit - 1))
}

test k10_merge_after_deadline_rejected() {
  !run(Transaction { ..merge_tx([unit, 2 * unit], 3 * unit), validity_range: interval.between(4_000, 5_001) })
}

// ------------------------------------------------------------- A11 / A39

test a39_spend_one_pool_and_recreate_rejected() {
  !run(merge_tx([unit], unit))
}

test a11_no_op_accountant_rejected() {
  let md = open_market()
  !run(pool_tx([], [market_ref(md)], [], assets.zero, interval.between(0, 900)))
}

test a11_deposit_into_new_pool_rejected() {
  let md = open_market()
  !run(
    pool_tx(
      [],
      [market_ref(md)],
      [pool_output(md, unit)],
      assets.zero,
      interval.between(0, 900),
    ),
  )
}

// ------------------------------------------------------------------ A69
//
// Anyone can pay a UTxO to the pool address with any datum, and SWEEP takes
// the claim deadline and the payees from the pools' own datum. So the market's
// collateral must never reach a pool output that carries another PoolDatum:
// AC3 requires the output's datum to be canonical(md) (pool.ak:52, 206).

/// A PoolDatum for the fixture market that a sweep pays out at once, all of
/// it to the attacker: claim deadline 0, the attacker as creator and fee address.
fn planted_pool_datum() -> PoolDatum {
  PoolDatum {
    ..snapshot(open_market()),
    claim_deadline: 0,
    creator: key_addr(attacker_key),
    fee_address: key_addr(attacker_key),
  }
}

fn planted_pool_output(q: Int) -> Output {
  output(pool_addr(), tusd_value(q), planted_pool_datum())
}

// Base: k10_merge_two_pools. The merge keeps every unit (delta 0), so only
// the output's datum is wrong.
test a69_merge_into_planted_pool_output_rejected() fail {
  run(
    Transaction {
      ..merge_tx([unit, 2 * unit], 3 * unit),
      outputs: [planted_pool_output(3 * unit)],
    },
  )
}

// Base: k1_mint_fresh_pool. The minter's deposit would back the new set from
// a pool the minter can sweep back at once.
test a69_mint_into_planted_pool_output_rejected() fail {
  run(with_output(planted_pool_output(unit + fee1)))
}

// Base: k4_burn_set_without_settings_or_lower_bound. One field off is enough:
// the rest of the collateral would go to a pool whose claim deadline is one
// millisecond early.
test a69_burn_leaving_rest_in_early_deadline_pool_rejected() fail {
  let md = open_market()
  let early: PoolDatum = PoolDatum {
    ..snapshot(md),
    claim_deadline: md.claim_deadline - 1,
  }
  run(
    Transaction {
      ..k4_tx(md, 2 * unit + fee1),
      outputs: [output(pool_addr(), tusd_value(2 * unit + fee1), early)],
    },
  )
}

// The threat the three rejections above block is real: a pool carrying the
// planted datum is swept to the attacker by anyone, at any time after 0.
test a69_planted_pool_sweeps_to_attacker_at_once() {
  let p = vtest.input(oref(tx_a, 0), planted_pool_output(3 * unit))
  run(
    pool_tx(
      [p],
      [],
      [
        output(
          key_addr(attacker_key),
          tusd_value(2_100_000),
          sweep_tag(Protocol),
        ),
        output(key_addr(attacker_key), tusd_value(900_000), sweep_tag(Creator)),
      ],
      assets.zero,
      interval.after(1),
    ),
  )
}

// =========================================================== K13 sweep

fn sweep_tag(role: SweepRole) -> Data {
  let tag: Data = SweepTag { market_id, role }
  tag
}

/// Two identical pools holding 10 units in total; the creator gets 30%
/// (3 units) and the protocol 70% (7 units).
fn sweep_tx(outs: List<Output>, lo: Int) -> Transaction {
  let md = open_market()
  pool_tx(
    [pool_input(0, md, 4 * unit), pool_input(1, md, 6 * unit)],
    [],
    outs,
    assets.zero,
    interval.after(lo),
  )
}

fn protocol_out(q: Int) -> Output {
  output(open_market().fee_address, tusd_value(q), sweep_tag(Protocol))
}

fn creator_out(q: Int) -> Output {
  output(open_market().creator, tusd_value(q), sweep_tag(Creator))
}

test k13_sweep_with_tagged_outputs() {
  run(sweep_tx([protocol_out(7 * unit), creator_out(3 * unit)], 5_001))
}

test k13_sweep_with_burns() {
  run(
    Transaction {
      ..sweep_tx([protocol_out(7 * unit), creator_out(3 * unit)], 5_001),
      mint: positions(market_id, -4, -1),
    },
  )
}

test k13_sweep_zero_creator_share_needs_no_output() {
  let md = MarketDatum { ..open_market(), creator_share_bps: 0 }
  run(
    pool_tx(
      [pool_input(0, md, 10 * unit)],
      [],
      [protocol_out(10 * unit)],
      assets.zero,
      interval.after(5_001),
    ),
  )
}

test a15_sweep_at_deadline_rejected() {
  // lo == D is ACCOUNT mode; with the beacon present the shape is a touch.
  !run(
    Transaction {
      ..sweep_tx([protocol_out(7 * unit), creator_out(3 * unit)], 5_000),
      reference_inputs: [market_ref(open_market())],
      validity_range: interval.between(5_000, 5_000),
    },
  )
}

test a15_sweep_before_deadline_without_beacon_rejected() fail {
  run(sweep_tx([protocol_out(7 * unit), creator_out(3 * unit)], 4_000))
}

test a15_untagged_protocol_output_rejected() {
  !run(
    sweep_tx(
      [
        plain_output(open_market().fee_address, tusd_value(7 * unit)),
        creator_out(3 * unit),
      ],
      5_001,
    ),
  )
}

test a15_short_protocol_output_rejected() {
  !run(sweep_tx([protocol_out(7 * unit - 1), creator_out(3 * unit)], 5_001))
}

test a15_protocol_tag_for_other_market_rejected() {
  let wrong = output(open_market().fee_address, tusd_value(7 * unit), SweepTag { market_id: #"ff", role: Protocol })
  !run(sweep_tx([wrong, creator_out(3 * unit)], 5_001))
}

test a15_one_output_for_both_roles_rejected() {
  !run(sweep_tx([protocol_out(10 * unit)], 5_001))
}

test a15_creator_share_paid_to_attacker_rejected() {
  let stolen = output(key_addr(attacker_key), tusd_value(3 * unit), sweep_tag(Creator))
  !run(sweep_tx([protocol_out(7 * unit), stolen], 5_001))
}

test k13_sweep_recreating_pool_rejected() {
  !run(
    sweep_tx(
      [protocol_out(7 * unit), creator_out(3 * unit), pool_output(open_market(), 0)],
      5_001,
    ),
  )
}

test k13_sweep_minting_rejected() {
  !run(
    Transaction {
      ..sweep_tx([protocol_out(7 * unit), creator_out(3 * unit)], 5_001),
      mint: positions(market_id, 1, 1),
    },
  )
}

// ------------------------------------------------------------------ A28

test a28_sweep_mixing_pool_datums_rejected() fail {
  let md = open_market()
  let mixed: PoolDatum = PoolDatum { ..snapshot(md), creator: key_addr(attacker_key) }
  let p = vtest.input(oref(tx_a, 2), output(pool_addr(), tusd_value(unit), mixed))
  let base = sweep_tx([protocol_out(7 * unit), creator_out(3 * unit)], 5_001)
  run(Transaction { ..base, inputs: [p, ..base.inputs] })
}

// ======================================================== K17 pure burn

fn pure_burn_tx(mint, range) -> Transaction {
  Transaction {
    ..placeholder,
    mint: mint,
    withdrawals: withdraw_pool(),
    validity_range: range,
  }
}

test k17_pure_burn() {
  run(pure_burn_tx(positions(market_id, -1, 0), interval.everything))
}

test a45_pure_burn_after_deadline() {
  run(pure_burn_tx(positions(market_id, -3, -2), interval.after(9_000)))
}

test k17_pure_burn_with_a_mint_rejected() fail {
  // Not a pure burn; ACCOUNT mode then needs the beacon.
  run(pure_burn_tx(positions(market_id, -1, 1), interval.everything))
}

test k17_pure_burn_of_another_market_rejected() fail {
  run(
    pure_burn_tx(
      from_asset(pool_hash, yes_name(#"ff"), -1),
      interval.everything,
    ),
  )
}

test k17_pure_burn_with_pool_output_is_not_pure() {
  // A pool output turns it into ACCOUNT mode; a burn of an unpaired
  // position while Pending is K9.
  let md = open_market()
  !run(
    Transaction {
      ..pure_burn_tx(positions(market_id, -1, 0), interval.between(0, 900)),
      outputs: [pool_output(md, unit)],
      reference_inputs: [market_ref(md)],
    },
  )
}

// ========================================================= A23 / K15 / W1

test a23_pool_spend_with_withdrawal() {
  pool.pool.spend(
    outcome_hash,
    settings_policy,
    settings_name,
    None,
    "",
    oref(tx_a, 0),
    k4_tx(open_market(), 2 * unit + fee1),
  )
}

test a23_pool_spend_without_withdrawal_rejected() {
  !pool.pool.spend(
    outcome_hash,
    settings_policy,
    settings_name,
    None,
    "",
    oref(tx_a, 0),
    Transaction { ..k4_tx(open_market(), 2 * unit + fee1), withdrawals: [] },
  )
}

test a23_pool_mint_with_withdrawal() {
  pool.pool.mint(outcome_hash, settings_policy, settings_name, "", pool_hash, k1_base())
}

test a23_pool_mint_without_withdrawal_rejected() {
  !pool.pool.mint(
    outcome_hash,
    settings_policy,
    settings_name,
    "",
    pool_hash,
    Transaction { ..k1_base(), withdrawals: [] },
  )
}

test a23_two_market_redeemer_rejected() fail {
  run_markets([market_id, #"ff"], k1_base())
}

test w1_wrong_account_credential_rejected() fail {
  pool.pool.withdraw(
    outcome_hash,
    settings_policy,
    settings_name,
    Account { markets: [market_id] },
    VerificationKey(attacker_key),
    k1_base(),
  )
}

test w3_foreign_name_under_pool_policy_rejected() fail {
  run(
    Transaction {
      ..k1_base(),
      mint: positions(market_id, 1, 1) |> add(pool_hash, "other", 1),
    },
  )
}

// ================================================================ A29

fn run_publish(c: Certificate) -> Bool {
  pool.pool.publish(outcome_hash, settings_policy, settings_name, "", c, placeholder)
}

test a29_register_pool_credential() {
  run_publish(RegisterCredential { credential: Script(pool_hash), deposit: Never })
}

test a29_deregister_pool_credential_rejected() {
  !run_publish(
    UnregisterCredential { credential: Script(pool_hash), refund: Never },
  )
}

test a29_delegate_pool_credential_rejected() {
  !run_publish(
    DelegateCredential {
      credential: Script(pool_hash),
      delegate: DelegateBlockProduction { stake_pool: attacker_key },
    },
  )
}

// ================================================ must-accept controls

test a30_burn_set_while_paused() {
  let md = open_market()
  run(
    Transaction {
      ..k4_tx(md, 2 * unit + fee1),
      reference_inputs: [market_ref(md), settings_ref(vtest_paused())],
    },
  )
}

test a30_redeem_while_paused() {
  let base = k5_tx(-2, 0, unit + fee1, 2_500, 3_000)
  run(
    Transaction {
      ..base,
      reference_inputs: [market_ref(decided_yes()), settings_ref(vtest_paused())],
    },
  )
}

test a32_sweep_after_retire_needs_no_beacon() {
  // The sweep base has no reference inputs at all: the beacon may be burned.
  let tx = sweep_tx([protocol_out(7 * unit), creator_out(3 * unit)], 5_001)
  tx.reference_inputs == [] && run(tx)
}

test a46_mint_with_credited_reward_account() {
  run(Transaction { ..k1_base(), withdrawals: [Pair(Script(pool_hash), 5_000_000)] })
}

test w2_pool_input_without_datum_rejected() fail {
  // A UTxO sent to the pool address without an inline PoolDatum fails W2,
  // so it can never be spent (in ACCOUNT or SWEEP mode).
  let md = open_market()
  let bare = vtest.input(oref(tx_a, 3), plain_output(pool_addr(), tusd_value(unit)))
  let base = merge_tx([unit, 2 * unit], 3 * unit)
  run(Transaction { ..base, inputs: [bare, ..base.inputs], outputs: [pool_output(md, 4 * unit)] })
}

// ======================================================= spec gaps (added)

test ac1_market_spent_instead_of_referenced_rejected() fail {
  // AC1 reads the market only from a reference input, so the accountant can
  // never share a transaction with a status change of the same market.
  let md = open_market()
  let base = k4_tx(md, 2 * unit + fee1)
  run(
    Transaction {
      ..base,
      inputs: [vtest.market_input(md), ..base.inputs],
      reference_inputs: [],
    },
  )
}

test k2_yes_only_mint_in_a_merge_rejected() {
  let md = open_market()
  !run(
    pool_tx(
      [pool_input(0, md, unit), pool_input(1, md, 2 * unit)],
      refs(md),
      [pool_output(md, 4 * unit)],
      positions(market_id, 1, 0),
      interval.between(0, 900),
    ),
  )
}

test k2_no_only_mint_in_a_merge_rejected() {
  let md = open_market()
  !run(
    pool_tx(
      [pool_input(0, md, unit), pool_input(1, md, 2 * unit)],
      refs(md),
      [pool_output(md, 4 * unit)],
      positions(market_id, 0, 1),
      interval.between(0, 900),
    ),
  )
}

test k10_merge_two_pools_into_none_rejected() {
  let md = open_market()
  !run(
    pool_tx(
      [pool_input(0, md, 0), pool_input(1, md, 0)],
      [market_ref(md)],
      [],
      assets.zero,
      interval.between(0, 4_000),
    ),
  )
}

test k13_sweep_creator_cut_rounds_down() {
  // 10_000_001 swept at 30%: the creator gets 3_000_000, the protocol 7_000_001.
  let md = open_market()
  run(
    pool_tx(
      [pool_input(0, md, 10 * unit + 1)],
      [],
      [protocol_out(7 * unit + 1), creator_out(3 * unit)],
      assets.zero,
      interval.after(5_001),
    ),
  )
}

test k13_sweep_protocol_short_by_rounding_rejected() {
  let md = open_market()
  !run(
    pool_tx(
      [pool_input(0, md, 10 * unit + 1)],
      [],
      [protocol_out(7 * unit), creator_out(3 * unit + 1)],
      assets.zero,
      interval.after(5_001),
    ),
  )
}

test k4_burn_set_emptying_the_pool() {
  // Three sets burnt take all three units; no pool output is needed.
  let md = open_market()
  run(
    pool_tx(
      [pool_input(0, md, 3 * unit)],
      [market_ref(md)],
      [],
      positions(market_id, -3, -3),
      interval.between(0, 4_000),
    ),
  )
}

test k17_burn_that_spends_a_pool_is_not_pure_rejected() {
  // With a pool input it is ACCOUNT mode (K4): one set cannot take three units.
  let md = open_market()
  !run(
    pool_tx(
      [pool_input(0, md, 3 * unit)],
      [market_ref(md)],
      [],
      positions(market_id, -1, -1),
      interval.between(0, 4_000),
    ),
  )
}

test w2_sweep_of_another_markets_pools_rejected() fail {
  // Pools of market #"ff" swept under Account([market_id]).
  let other = MarketDatum { ..open_market(), market_id: #"ff" }
  run(
    pool_tx(
      [pool_input(0, other, 10 * unit)],
      [],
      [protocol_out(7 * unit), creator_out(3 * unit)],
      assets.zero,
      interval.after(5_001),
    ),
  )
}

fn staked(o: Output) -> Output {
  Output {
    ..o,
    address: Address {
      payment_credential: Script(pool_hash),
      stake_credential: Some(Inline(VerificationKey(attacker_key))),
    },
  }
}

test w2_staked_pool_input_is_counted_rejected() {
  // A UTxO at the pool script with a stake credential is still a pool input:
  // its collateral cannot leave outside the equation.
  let md = open_market()
  let p = pool_input(1, md, 5 * unit)
  let base = k4_tx(md, 2 * unit + fee1)
  !run(
    Transaction {
      ..base,
      inputs: [vtest.input(p.output_reference, staked(p.output)), ..base.inputs],
    },
  )
}

test a7_extra_staked_pool_output_rejected() fail {
  // A second output at the pool script, even with a stake credential, breaks AC3.
  let md = open_market()
  run(k1_base_with(md, [pool_output(md, unit + fee1), staked(pool_output(md, 0))]))
}

test k17_pure_burn_with_a_yes_mint_rejected() fail {
  // Not a pure burn; ACCOUNT mode then needs the beacon.
  run(pure_burn_tx(positions(market_id, 1, -1), interval.everything))
}

test a28_sweep_mixing_pool_datums_paid_by_first_rejected() fail {
  // A planted empty pool, listed ahead of the others, whose snapshot sends the creator's
  // 30% of the canonical pools to the attacker.
  let md = open_market()
  let planted: PoolDatum = PoolDatum { ..snapshot(md), creator: key_addr(attacker_key) }
  let p = vtest.input(oref(tx_a, 2), output(pool_addr(), tusd_value(0), planted))
  let stolen = output(key_addr(attacker_key), tusd_value(3 * unit), sweep_tag(Creator))
  let base = sweep_tx([protocol_out(7 * unit), stolen], 5_001)
  run(Transaction { ..base, inputs: [p, ..base.inputs] })
}

test k13_sweep_minting_yes_only_rejected() {
  !run(
    Transaction {
      ..sweep_tx([protocol_out(7 * unit), creator_out(3 * unit)], 5_001),
      mint: positions(market_id, 1, 0),
    },
  )
}

test k13_sweep_minting_no_only_rejected() {
  !run(
    Transaction {
      ..sweep_tx([protocol_out(7 * unit), creator_out(3 * unit)], 5_001),
      mint: positions(market_id, 0, 1),
    },
  )
}

test a15_short_creator_output_rejected() {
  !run(sweep_tx([protocol_out(7 * unit), creator_out(3 * unit - 1)], 5_001))
}

/// Burn the last set and leave a pool output holding `token` instead of
/// collateral: the equation balances (K4), so only AC3 can reject.
fn last_set_leaving(policy: ByteArray, name: ByteArray) -> Transaction {
  let md = open_market()
  let o =
    output(pool_addr(), from_lovelace(min_ada) |> add(policy, name, 1), snapshot(md))
  pool_tx(
    [pool_input(0, md, unit)],
    [market_ref(md)],
    [o],
    positions(market_id, -1, -1),
    interval.between(0, 4_000),
  )
}

test k4_last_set_leaving_an_empty_pool() {
  let md = open_market()
  run(
    pool_tx(
      [pool_input(0, md, unit)],
      [market_ref(md)],
      [pool_output(md, 0)],
      positions(market_id, -1, -1),
      interval.between(0, 4_000),
    ),
  )
}

test a6b_sibling_name_in_balanced_pool_output_rejected() fail {
  run(last_set_leaving(tusd_policy, "tUSDx"))
}

test a6_lookalike_policy_in_balanced_pool_output_rejected() fail {
  run(last_set_leaving(junk_policy, "tUSD"))
}

/// A market whose unit makes the 50 bps mint fee fractional:
/// 1_000_002 * 50 / 10_000 = 5_000.01, so fee(1) = 5_001.
fn odd_fee_market() -> MarketDatum {
  MarketDatum { ..open_market(), unit: 1_000_002 }
}

test k1_mint_fee_rounded_up() {
  let md = odd_fee_market()
  run(k1_base_with(md, [pool_output(md, 1_000_002 + 5_001)]))
}

test k1_mint_fee_rounded_down_rejected() {
  let md = odd_fee_market()
  !run(k1_base_with(md, [pool_output(md, 1_000_002 + 5_000)]))
}
