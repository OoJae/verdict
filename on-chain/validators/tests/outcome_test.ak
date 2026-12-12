//// Validator-level tests for `outcome` (spec/verdict.md §5) as paired
//// must-reject cases. Each case is a base transaction the handler accepts plus a
//// mutation it rejects, either by returning False (`!..`) or by failing an
//// `expect` (a `fail` test).
////
//// Fixture market (lib/verdict/fixtures.ak): resolver key_a, guardian
//// Script(guardian_hash), creator key_c, fee address key_b, cutoff 1_000,
//// resolve_after 1_000, resolution timeout 2_000, challenge window 100,
//// claim deadline 5_000. Fixture config: creation fee 2 ADA, min unit 2,
//// min trading / resolution windows 10, min claim window 30.

use aiken/interval
use cardano/address.{Address, Credential, Inline, Pointer, Script, VerificationKey}
use cardano/assets.{add, from_asset, from_lovelace}
use cardano/transaction.{Output, OutputReference, Transaction, placeholder}
use contracts_library/dao/utils.{token_name_from_ref}
use outcome
use pool
use verdict/fixtures.{
  default_config, guardian_hash, key_a, key_addr, key_b, key_c, market,
  market_id, open_market, outcome_hash, pool_hash, settings_name,
  settings_policy, tusd,
}
use verdict/types.{
  Account, Arbitrate, AssetClass, CreateMarket, CreationFee, Decided, Disputed,
  MarketConfig, MarketDatum, No, OutcomeMint, OutcomeSpend, PerOutcome,
  ProposeResolution, Proposed, Retire, RetireBeacon, Single, Status, Veto,
  VoidOutcome, Yes,
}
use verdict/vtest.{
  attacker_key, beacon_value, junk_policy,
  lookalike_policy, market_input, market_output, min_ada, oref, output,
  plain_output, positions, settings_ref, settings_ref_under, tx_b, tx_c,
  wallet_input,
}

fn run_mint(r: OutcomeMint, tx: Transaction) -> Bool {
  outcome.outcome.mint(settings_policy, settings_name, r, outcome_hash, tx)
}

fn run_spend(md: MarketDatum, r: OutcomeSpend, tx: Transaction) -> Bool {
  outcome.outcome.spend(
    settings_policy,
    settings_name,
    Some(md),
    r,
    oref(tx_b, 0),
    tx,
  )
}

// ====================================================== CreateMarket

fn seed() -> OutputReference {
  oref(tx_c, 7)
}

fn new_id() -> ByteArray {
  token_name_from_ref(seed())
}

/// The fixture market, re-keyed to the beacon name derived from the seed.
fn new_market() -> MarketDatum {
  MarketDatum { ..open_market(), market_id: new_id() }
}

fn fee_output(tag_id: ByteArray, lovelace: Int) -> Output {
  output(key_addr(key_b), from_lovelace(lovelace), CreationFee { market_id: tag_id })
}

fn create_tx_with(
  md: MarketDatum,
  cfg: MarketConfig,
  signers: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [wallet_input(seed(), key_c)],
    reference_inputs: [settings_ref(cfg)],
    outputs: [market_output(md), fee_output(new_id(), 2_000_000)],
    mint: from_asset(outcome_hash, new_id(), 1),
    validity_range: interval.between(0, 900),
    extra_signatories: signers,
  }
}

fn create_tx(md: MarketDatum) -> Transaction {
  create_tx_with(md, default_config(), [key_a])
}

fn create(tx: Transaction) -> Bool {
  run_mint(CreateMarket { seed: seed(), out_ix: 0 }, tx)
}

test create_market() {
  create(create_tx(new_market()))
}

test create_market_without_creation_fee_when_zero() {
  let cfg = MarketConfig { ..default_config(), creation_fee_lovelace: 0 }
  create(
    Transaction {
      ..create_tx_with(new_market(), cfg, [key_a]),
      outputs: [market_output(new_market())],
    },
  )
}

test create_market_per_outcome_resolver() {
  let md =
    MarketDatum {
      ..new_market(),
      resolver: PerOutcome {
        yes: VerificationKey(key_a),
        no: VerificationKey(attacker_key),
        void: Script(#"12121212121212121212121212121212121212121212121212121212"),
      },
    }
  create(create_tx_with(md, default_config(), [key_a, attacker_key]))
}

// ---------------------------------------------------------- A16 C1/C2

test a16_seed_not_spent_rejected() fail {
  create(
    Transaction {
      ..create_tx(new_market()),
      inputs: [wallet_input(oref(tx_c, 8), key_c)],
    },
  )
}

test a16_two_beacons_rejected() fail {
  let md = new_market()
  let base = create_tx(md)
  create(
    Transaction {
      ..base,
      mint: from_asset(outcome_hash, new_id(), 2),
      outputs: [
        output(
          vtest.outcome_addr(),
          from_lovelace(min_ada) |> add(outcome_hash, new_id(), 2),
          md,
        ),
        ..base.outputs
      ],
    },
  )
}

test a16_second_name_in_same_mint_rejected() fail {
  create(
    Transaction {
      ..create_tx(new_market()),
      mint: from_asset(outcome_hash, new_id(), 1) |> add(outcome_hash, "x", 1),
    },
  )
}

test a16_arbitrary_name_rejected() fail {
  let md = MarketDatum { ..new_market(), market_id: market_id }
  create(
    Transaction {
      ..create_tx(md),
      mint: from_asset(outcome_hash, market_id, 1),
    },
  )
}

// --------------------------------------------------------------- C3/C4

test c3_market_output_with_junk_token_rejected() {
  let md = new_market()
  let o = market_output(md)
  let base = create_tx(md)
  !create(
    Transaction {
      ..base,
      outputs: [
        Output { ..o, value: o.value |> add(junk_policy, "junk", 1) },
        fee_output(new_id(), 2_000_000),
      ],
    },
  )
}

test c3_market_output_at_staked_address_rejected() {
  let md = new_market()
  let o = market_output(md)
  let staked =
    Address {
      payment_credential: Script(outcome_hash),
      stake_credential: Some(Inline(VerificationKey(attacker_key))),
    }
  !create(
    Transaction {
      ..create_tx(md),
      outputs: [Output { ..o, address: staked }, fee_output(new_id(), 2_000_000)],
    },
  )
}

test c3_market_output_with_reference_script_rejected() {
  let md = new_market()
  let o = market_output(md)
  !create(
    Transaction {
      ..create_tx(md),
      outputs: [
        Output {
          ..o,
          reference_script: Some(
            #"0123456789abcdef0123456789abcdef0123456789abcdef01234567",
          ),
        },
        fee_output(new_id(), 2_000_000),
      ],
    },
  )
}

test c4_market_not_open_rejected() {
  let md = MarketDatum { ..new_market(), status: Decided { outcome: Yes } }
  !create(create_tx(md))
}

test c4_short_question_hash_rejected() {
  let md =
    MarketDatum {
      ..new_market(),
      question_hash: #"11111111111111111111111111111111111111111111111111111111111111",
    }
  !create(create_tx(md))
}

// ----------------------------------------------------------------- A5 C6

test a5_odd_unit_rejected() {
  !create(create_tx(MarketDatum { ..new_market(), unit: 1_000_001 }))
}

test a5_unit_below_min_rejected() {
  !create(create_tx(MarketDatum { ..new_market(), unit: 0 }))
}

test a5_ada_collateral_rejected() {
  !create(
    create_tx(
      MarketDatum { ..new_market(), collateral: AssetClass { policy: "", name: "" } },
    ),
  )
}

test a5_sibling_collateral_rejected() {
  !create(
    create_tx(
      MarketDatum {
        ..new_market(),
        collateral: AssetClass { ..tusd(), name: "tUSDx" },
      },
    ),
  )
}

// ------------------------------------------------------- A20 / A22 C5 C7

test a20_create_while_paused_rejected() {
  let cfg = MarketConfig { ..default_config(), paused: True }
  !create(create_tx_with(new_market(), cfg, [key_a]))
}

test a20_snapshot_mint_fee_mismatch_rejected() {
  !create(create_tx(MarketDatum { ..new_market(), mint_fee_bps: 0 }))
}

test a20_snapshot_challenge_window_mismatch_rejected() {
  !create(create_tx(MarketDatum { ..new_market(), challenge_window: 99 }))
}

test a20_snapshot_fee_address_mismatch_rejected() {
  !create(
    create_tx(MarketDatum { ..new_market(), fee_address: key_addr(attacker_key) }),
  )
}

test a20_snapshot_guardian_mismatch_rejected() {
  !create(
    create_tx(MarketDatum { ..new_market(), guardian: VerificationKey(attacker_key) }),
  )
}

test a20_snapshot_creator_share_mismatch_rejected() {
  !create(create_tx(MarketDatum { ..new_market(), creator_share_bps: 5_000 }))
}

test a22_settings_under_lookalike_policy_rejected() fail {
  create(
    Transaction {
      ..create_tx(new_market()),
      reference_inputs: [settings_ref_under(lookalike_policy, default_config())],
    },
  )
}

test c5_settings_missing_rejected() fail {
  create(Transaction { ..create_tx(new_market()), reference_inputs: [] })
}

// ---------------------------------------------------------------- C8

test c8_trading_window_too_short_rejected() {
  // cutoff 1_000 < hi 991 + min_trading_window 10
  !create(
    Transaction { ..create_tx(new_market()), validity_range: interval.between(0, 991) },
  )
}

test c8_last_valid_hi() {
  create(
    Transaction { ..create_tx(new_market()), validity_range: interval.between(0, 990) },
  )
}

test c8_unbounded_hi_rejected() fail {
  create(Transaction { ..create_tx(new_market()), validity_range: interval.after(0) })
}

test c8_resolve_before_cutoff_rejected() {
  !create(create_tx(MarketDatum { ..new_market(), resolve_after: 999 }))
}

test c8_resolution_window_too_short_rejected() {
  !create(create_tx(MarketDatum { ..new_market(), resolution_timeout: 1_009 }))
}

test c8_claim_window_too_short_rejected() {
  // rt 2_000 + 2 * 100 + 30 = 2_230
  !create(create_tx(MarketDatum { ..new_market(), claim_deadline: 2_229 }))
}

test c8_claim_window_minimum() {
  create(create_tx(MarketDatum { ..new_market(), claim_deadline: 2_230 }))
}

// ---------------------------------------------------- A37 C9 / A36 C10

test a37_resolver_is_outcome_script_rejected() {
  !create(
    create_tx(MarketDatum { ..new_market(), resolver: Single(Script(outcome_hash)) }),
  )
}

test a37_guardian_is_outcome_script_rejected() {
  // The config also names Script(outcome) so only C9 can reject.
  let cfg = MarketConfig { ..default_config(), guardian: Script(outcome_hash) }
  !create(
    create_tx_with(
      MarketDatum { ..new_market(), guardian: Script(outcome_hash) },
      cfg,
      [key_a],
    ),
  )
}

test c9_resolver_equals_guardian_rejected() {
  !create(
    create_tx(MarketDatum { ..new_market(), resolver: Single(Script(guardian_hash)) }),
  )
}

test c9_per_outcome_void_equals_guardian_rejected() {
  let md =
    MarketDatum {
      ..new_market(),
      resolver: PerOutcome {
        yes: VerificationKey(key_a),
        no: VerificationKey(key_a),
        void: Script(guardian_hash),
      },
    }
  !create(create_tx(md))
}

test a36_29_byte_creator_rejected() {
  !create(
    create_tx(
      MarketDatum {
        ..new_market(),
        creator: key_addr(
          #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
        ),
      },
    ),
  )
}

test a36_pointer_stake_credential_rejected() {
  let creator =
    Address {
      payment_credential: VerificationKey(key_c),
      stake_credential: Some(
        Pointer { slot_number: 1, transaction_index: 0, certificate_index: 0 },
      ),
    }
  !create(create_tx(MarketDatum { ..new_market(), creator: creator }))
}

test a36_29_byte_resolver_rejected() {
  let long_key = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  !create(
    create_tx_with(
      MarketDatum { ..new_market(), resolver: Single(VerificationKey(long_key)) },
      default_config(),
      [long_key],
    ),
  )
}

// --------------------------------------------------------------- A36b C11

test a36b_resolver_key_missing_from_signers_rejected() {
  !create(create_tx_with(new_market(), default_config(), []))
}

test a36b_per_outcome_key_missing_from_signers_rejected() {
  let md =
    MarketDatum {
      ..new_market(),
      resolver: PerOutcome {
        yes: VerificationKey(key_a),
        no: VerificationKey(attacker_key),
        void: VerificationKey(key_a),
      },
    }
  !create(create_tx_with(md, default_config(), [key_a]))
}

// ---------------------------------------------------------------- C12

test c12_creation_fee_missing_rejected() {
  !create(
    Transaction { ..create_tx(new_market()), outputs: [market_output(new_market())] },
  )
}

test c12_creation_fee_untagged_rejected() {
  !create(
    Transaction {
      ..create_tx(new_market()),
      outputs: [
        market_output(new_market()),
        plain_output(key_addr(key_b), from_lovelace(2_000_000)),
      ],
    },
  )
}

test c12_creation_fee_tagged_for_other_market_rejected() {
  !create(
    Transaction {
      ..create_tx(new_market()),
      outputs: [market_output(new_market()), fee_output(market_id, 2_000_000)],
    },
  )
}

test c12_creation_fee_short_rejected() {
  !create(
    Transaction {
      ..create_tx(new_market()),
      outputs: [market_output(new_market()), fee_output(new_id(), 1_999_999)],
    },
  )
}

test c12_creation_fee_to_wrong_address_rejected() {
  let wrong =
    output(
      key_addr(attacker_key),
      from_lovelace(2_000_000),
      CreationFee { market_id: new_id() },
    )
  !create(
    Transaction {
      ..create_tx(new_market()),
      outputs: [market_output(new_market()), wrong],
    },
  )
}

// ================================================================ Propose

fn with_status(md: MarketDatum, s: Status) -> MarketDatum {
  MarketDatum { ..md, status: s }
}

fn spend_tx(
  md: MarketDatum,
  outputs: List<Output>,
  lo: Int,
  hi: Int,
  signers: List<ByteArray>,
  withdrawals: Pairs<Credential, Int>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [market_input(md)],
    outputs: outputs,
    validity_range: interval.between(lo, hi),
    extra_signatories: signers,
    withdrawals: withdrawals,
  }
}

fn propose_tx(md: MarketDatum, f: Int, lo: Int, hi: Int) -> Transaction {
  spend_tx(
    md,
    [market_output(with_status(md, Proposed { outcome: Yes, finalize_after: f }))],
    lo,
    hi,
    [key_a],
    [],
  )
}

fn propose(md: MarketDatum, tx: Transaction) -> Bool {
  run_spend(md, ProposeResolution { outcome: Yes, out_ix: 0 }, tx)
}

test propose_resolution() {
  propose(open_market(), propose_tx(open_market(), 1_600, 1_000, 1_500))
}

test propose_at_resolution_timeout() {
  propose(open_market(), propose_tx(open_market(), 2_100, 1_900, 2_000))
}

test a4_propose_before_resolve_after_rejected() {
  !propose(open_market(), propose_tx(open_market(), 1_600, 999, 1_500))
}

test a4_propose_after_timeout_rejected() {
  !propose(open_market(), propose_tx(open_market(), 2_101, 1_900, 2_001))
}

test a4_propose_without_lower_bound_rejected() fail {
  propose(
    open_market(),
    Transaction {
      ..propose_tx(open_market(), 1_600, 1_000, 1_500),
      validity_range: interval.before(1_500),
    },
  )
}

test pr3_propose_without_resolver_signature_rejected() {
  !propose(
    open_market(),
    Transaction {
      ..propose_tx(open_market(), 1_600, 1_000, 1_500),
      extra_signatories: [attacker_key],
    },
  )
}

test pr3_per_outcome_wrong_key_rejected() {
  // The YES key cannot propose NO.
  let md =
    MarketDatum {
      ..open_market(),
      resolver: PerOutcome {
        yes: VerificationKey(key_a),
        no: VerificationKey(attacker_key),
        void: VerificationKey(attacker_key),
      },
    }
  let tx =
    spend_tx(
      md,
      [market_output(with_status(md, Proposed { outcome: No, finalize_after: 1_600 }))],
      1_000,
      1_500,
      [key_a],
      [],
    )
  !run_spend(md, ProposeResolution { outcome: No, out_ix: 0 }, tx)
}

test pr3_per_outcome_right_key() {
  let md =
    MarketDatum {
      ..open_market(),
      resolver: PerOutcome {
        yes: VerificationKey(key_a),
        no: VerificationKey(attacker_key),
        void: VerificationKey(attacker_key),
      },
    }
  let tx =
    spend_tx(
      md,
      [market_output(with_status(md, Proposed { outcome: No, finalize_after: 1_600 }))],
      1_000,
      1_500,
      [attacker_key],
      [],
    )
  run_spend(md, ProposeResolution { outcome: No, out_ix: 0 }, tx)
}

// ----------------------------------------------------------------- A17 PR4

fn propose_with_output(o: Output) -> Bool {
  let md = open_market()
  propose(md, Transaction { ..propose_tx(md, 1_600, 1_000, 1_500), outputs: [o] })
}

test a17_propose_that_edits_a_term_rejected() {
  let md = open_market()
  let edited =
    MarketDatum {
      ..md,
      creator: key_addr(attacker_key),
      status: Proposed { outcome: Yes, finalize_after: 1_600 },
    }
  !propose_with_output(market_output(edited))
}

test a17_propose_that_extends_claim_deadline_rejected() {
  let md = open_market()
  let edited =
    MarketDatum {
      ..md,
      claim_deadline: 9_000,
      status: Proposed { outcome: Yes, finalize_after: 1_600 },
    }
  !propose_with_output(market_output(edited))
}

test a17_propose_that_strips_lovelace_rejected() {
  let next = with_status(open_market(), Proposed { outcome: Yes, finalize_after: 1_600 })
  !propose_with_output(
    output(
      vtest.outcome_addr(),
      from_lovelace(min_ada - 1) |> add(outcome_hash, market_id, 1),
      next,
    ),
  )
}

test a17_propose_that_burns_the_beacon_rejected() {
  let md = open_market()
  let next = with_status(md, Proposed { outcome: Yes, finalize_after: 1_600 })
  !propose(
    md,
    Transaction {
      ..propose_tx(md, 1_600, 1_000, 1_500),
      outputs: [output(vtest.outcome_addr(), from_lovelace(min_ada), next)],
      mint: from_asset(outcome_hash, market_id, -1),
    },
  )
}

test a17_propose_to_another_address_rejected() {
  let next = with_status(open_market(), Proposed { outcome: Yes, finalize_after: 1_600 })
  !propose_with_output(
    output(key_addr(attacker_key), beacon_value(market_id), next),
  )
}

test a17_propose_with_junk_in_continuation_rejected() {
  let next = with_status(open_market(), Proposed { outcome: Yes, finalize_after: 1_600 })
  !propose_with_output(
    output(
      vtest.outcome_addr(),
      beacon_value(market_id) |> add(junk_policy, "junk", 1),
      next,
    ),
  )
}

test a17_propose_with_extra_lovelace() {
  let next = with_status(open_market(), Proposed { outcome: Yes, finalize_after: 1_600 })
  propose_with_output(
    output(
      vtest.outcome_addr(),
      from_lovelace(min_ada + 1) |> add(outcome_hash, market_id, 1),
      next,
    ),
  )
}

test pr4_propose_outcome_mismatch_rejected() {
  // Redeemer says Yes, continuation records No.
  let next = with_status(open_market(), Proposed { outcome: No, finalize_after: 1_600 })
  !propose_with_output(market_output(next))
}

// ----------------------------------------------------------------- A41

test a41_finalize_after_not_hi_plus_cw_rejected() {
  !propose(open_market(), propose_tx(open_market(), 1_601, 1_000, 1_500))
}

test a41_finalize_after_earlier_rejected() {
  !propose(open_market(), propose_tx(open_market(), 1_599, 1_000, 1_500))
}

// ----------------------------------------------------------------- A19

test a19_repropose_on_proposed_market_rejected() {
  let md = market(Proposed { outcome: No, finalize_after: 1_600 })
  !propose(md, propose_tx(md, 1_600, 1_000, 1_500))
}

test a19_propose_on_decided_market_rejected() {
  let md = market(Decided { outcome: No })
  !propose(md, propose_tx(md, 1_600, 1_000, 1_500))
}

// ------------------------------------------------- spend precondition

test spend_market_without_beacon_rejected() fail {
  // A UTxO at the outcome address without its beacon cannot be spent.
  let md = open_market()
  let base = propose_tx(md, 1_600, 1_000, 1_500)
  let fake =
    vtest.input(oref(tx_b, 0), output(vtest.outcome_addr(), from_lovelace(min_ada), md))
  propose(md, Transaction { ..base, inputs: [fake] })
}

// =================================================================== Veto

fn guardian_withdrawal() -> Pairs<Credential, Int> {
  [Pair(Script(guardian_hash), 0)]
}

fn proposed() -> MarketDatum {
  market(Proposed { outcome: Yes, finalize_after: 1_600 })
}

fn veto_tx(decide_by: Int, lo: Int, hi: Int) -> Transaction {
  let md = proposed()
  spend_tx(
    md,
    [market_output(with_status(md, Disputed { proposed: Yes, decide_by }))],
    lo,
    hi,
    [],
    guardian_withdrawal(),
  )
}

fn veto(tx: Transaction) -> Bool {
  run_spend(proposed(), Veto { out_ix: 0 }, tx)
}

test veto_by_guardian() {
  veto(veto_tx(1_600, 1_200, 1_500))
}

test veto_last_slot_before_finalize() {
  veto(veto_tx(1_699, 1_200, 1_599))
}

test a18_veto_by_non_guardian_rejected() {
  !veto(
    Transaction {
      ..veto_tx(1_600, 1_200, 1_500),
      withdrawals: [],
      extra_signatories: [attacker_key, key_a],
    },
  )
}

test a18_veto_at_finalize_after_rejected() {
  !veto(veto_tx(1_700, 1_200, 1_600))
}

test a18_veto_on_open_market_rejected() fail {
  let md = open_market()
  run_spend(
    md,
    Veto { out_ix: 0 },
    spend_tx(
      md,
      [market_output(with_status(md, Disputed { proposed: Yes, decide_by: 1_600 }))],
      1_200,
      1_500,
      [],
      guardian_withdrawal(),
    ),
  )
}

test a41_decide_by_not_hi_plus_cw_rejected() {
  !veto(veto_tx(1_601, 1_200, 1_500))
}

test vt3_veto_changes_proposed_outcome_rejected() {
  let md = proposed()
  !veto(
    Transaction {
      ..veto_tx(1_600, 1_200, 1_500),
      outputs: [
        market_output(with_status(md, Disputed { proposed: No, decide_by: 1_600 })),
      ],
    },
  )
}

// ============================================================== Arbitrate

fn disputed() -> MarketDatum {
  market(Disputed { proposed: Yes, decide_by: 1_700 })
}

fn arbitrate_tx(lo: Int, hi: Int) -> Transaction {
  let md = disputed()
  spend_tx(
    md,
    [market_output(with_status(md, Decided { outcome: No }))],
    lo,
    hi,
    [],
    guardian_withdrawal(),
  )
}

fn arbitrate(tx: Transaction) -> Bool {
  run_spend(disputed(), Arbitrate { outcome: No, out_ix: 0 }, tx)
}

test arbitrate_by_guardian() {
  arbitrate(arbitrate_tx(1_600, 1_650))
}

test arbitrate_last_slot() {
  arbitrate(arbitrate_tx(1_600, 1_699))
}

test a42_arbitrate_by_non_guardian_rejected() {
  !arbitrate(
    Transaction {
      ..arbitrate_tx(1_600, 1_650),
      withdrawals: [],
      extra_signatories: [key_a],
    },
  )
}

test a42_arbitrate_at_decide_by_rejected() {
  !arbitrate(arbitrate_tx(1_600, 1_700))
}

test a42_arbitrate_on_proposed_market_rejected() fail {
  let md = proposed()
  run_spend(
    md,
    Arbitrate { outcome: No, out_ix: 0 },
    spend_tx(
      md,
      [market_output(with_status(md, Decided { outcome: No }))],
      1_200,
      1_500,
      [],
      guardian_withdrawal(),
    ),
  )
}

test ar3_arbitrate_records_other_outcome_rejected() {
  let md = disputed()
  !arbitrate(
    Transaction {
      ..arbitrate_tx(1_600, 1_650),
      outputs: [market_output(with_status(md, Decided { outcome: VoidOutcome }))],
    },
  )
}

// ================================================================= Retire

fn retire_tx(lo: Int, signers: List<ByteArray>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [market_input(open_market())],
    outputs: [plain_output(key_addr(key_c), from_lovelace(min_ada))],
    mint: from_asset(outcome_hash, market_id, -1),
    validity_range: interval.after(lo),
    extra_signatories: signers,
  }
}

fn retire(tx: Transaction) -> Bool {
  run_spend(open_market(), Retire, tx)
}

test retire_after_deadline() {
  retire(retire_tx(5_001, [key_c]))
}

test retire_beacon_mint() {
  run_mint(RetireBeacon, retire_tx(5_001, [key_c]))
}

test a24_retire_at_deadline_rejected() {
  !retire(retire_tx(5_000, [key_c]))
}

test a24_retire_by_non_creator_rejected() {
  !retire(retire_tx(5_001, [key_a, attacker_key]))
}

test rt2_retire_without_burn_rejected() {
  !retire(Transaction { ..retire_tx(5_001, [key_c]), mint: assets.zero })
}

test rb2_retire_beacon_without_market_input_rejected() {
  !run_mint(
    RetireBeacon,
    Transaction { ..retire_tx(5_001, [key_c]), inputs: [wallet_input(seed(), key_c)] },
  )
}

test rb1_retire_beacon_burning_two_rejected() fail {
  run_mint(
    RetireBeacon,
    Transaction {
      ..retire_tx(5_001, [key_c]),
      mint: from_asset(outcome_hash, market_id, -1) |> add(outcome_hash, "x", -1),
    },
  )
}

// ===================================================== A33 control (K16)

/// A market whose resolver is `Script(pool)`: anyone satisfies that
/// credential with a pure burn (K17), so anyone can propose. This is why K16
/// refuses to mint positions on such a market (see pool_test a33_*).
fn poisoned() -> MarketDatum {
  MarketDatum { ..open_market(), resolver: Single(Script(pool_hash)) }
}

fn poisoned_propose_tx() -> Transaction {
  let md = poisoned()
  Transaction {
    ..spend_tx(
      md,
      [market_output(with_status(md, Proposed { outcome: Yes, finalize_after: 1_600 }))],
      1_000,
      1_500,
      [attacker_key],
      [Pair(Script(pool_hash), 0)],
    ),
    mint: positions(market_id, -1, 0),
  }
}

test a33_control_pool_resolver_satisfied_by_pure_burn() {
  let tx = poisoned_propose_tx()
  and {
    run_spend(poisoned(), ProposeResolution { outcome: Yes, out_ix: 0 }, tx),
    pool.pool.withdraw(
      outcome_hash,
      settings_policy,
      settings_name,
      Account { markets: [market_id] },
      Script(pool_hash),
      tx,
    ),
  }
}

// ======================================================= spec gaps (added)

test c4_datum_names_another_market_rejected() {
  // The output holds the new beacon, but its datum names another market.
  let md = MarketDatum { ..new_market(), market_id: market_id }
  !create(
    Transaction {
      ..create_tx(new_market()),
      outputs: [
        output(vtest.outcome_addr(), beacon_value(new_id()), md),
        fee_output(new_id(), 2_000_000),
      ],
    },
  )
}

test a5_unit_at_min() {
  let cfg = MarketConfig { ..default_config(), min_unit: 1_000_000 }
  create(create_tx_with(new_market(), cfg, [key_a]))
}

test a5_unit_one_step_below_min_rejected() {
  let cfg = MarketConfig { ..default_config(), min_unit: 1_000_002 }
  !create(create_tx_with(new_market(), cfg, [key_a]))
}

test c8_resolution_window_minimum() {
  // resolve_after 1_000 + min_resolution_window 10
  create(create_tx(MarketDatum { ..new_market(), resolution_timeout: 1_010 }))
}

test c9_per_outcome_yes_equals_guardian_rejected() {
  let md =
    MarketDatum {
      ..new_market(),
      resolver: PerOutcome {
        yes: Script(guardian_hash),
        no: VerificationKey(key_a),
        void: VerificationKey(key_a),
      },
    }
  !create(create_tx(md))
}

test rb1_retire_beacon_minting_a_second_beacon_rejected() fail {
  run_mint(
    RetireBeacon,
    Transaction {
      ..retire_tx(5_001, [key_c]),
      mint: from_asset(outcome_hash, market_id, 1),
    },
  )
}

test pr2_propose_without_upper_bound_rejected() fail {
  // Even with finalize_after at its latest possible value, rt + cw.
  propose(
    open_market(),
    Transaction {
      ..propose_tx(open_market(), 2_100, 1_000, 1_500),
      validity_range: interval.after(1_000),
    },
  )
}

test a17_propose_with_reference_script_in_continuation_rejected() {
  let o =
    market_output(with_status(open_market(), Proposed { outcome: Yes, finalize_after: 1_600 }))
  !propose_with_output(
    Output {
      ..o,
      reference_script: Some(
        #"0123456789abcdef0123456789abcdef0123456789abcdef01234567",
      ),
    },
  )
}

test vt1_veto_without_upper_bound_rejected() fail {
  // Even with decide_by at its latest possible value, f - 1 + cw.
  veto(Transaction { ..veto_tx(1_699, 1_200, 1_599), validity_range: interval.after(1_200) })
}

test a18_veto_on_disputed_market_rejected() fail {
  // A second veto would push decide_by back.
  let md = disputed()
  run_spend(
    md,
    Veto { out_ix: 0 },
    spend_tx(
      md,
      [market_output(with_status(md, Disputed { proposed: Yes, decide_by: 1_600 }))],
      1_200,
      1_500,
      [],
      guardian_withdrawal(),
    ),
  )
}

test a18_veto_on_decided_market_rejected() fail {
  let md = market(Decided { outcome: Yes })
  run_spend(
    md,
    Veto { out_ix: 0 },
    spend_tx(
      md,
      [market_output(with_status(md, Disputed { proposed: Yes, decide_by: 1_600 }))],
      1_200,
      1_500,
      [],
      guardian_withdrawal(),
    ),
  )
}

test ar1_arbitrate_without_upper_bound_rejected() fail {
  arbitrate(Transaction { ..arbitrate_tx(1_600, 1_650), validity_range: interval.after(1_600) })
}

test a42_arbitrate_on_open_market_rejected() fail {
  let md = open_market()
  run_spend(
    md,
    Arbitrate { outcome: No, out_ix: 0 },
    spend_tx(
      md,
      [market_output(with_status(md, Decided { outcome: No }))],
      1_200,
      1_500,
      [],
      guardian_withdrawal(),
    ),
  )
}

test a42_arbitrate_on_decided_market_rejected() fail {
  // A decided market's outcome is final (I6).
  let md = market(Decided { outcome: Yes })
  run_spend(
    md,
    Arbitrate { outcome: No, out_ix: 0 },
    spend_tx(
      md,
      [market_output(with_status(md, Decided { outcome: No }))],
      1_200,
      1_500,
      [],
      guardian_withdrawal(),
    ),
  )
}

test a24_retire_without_lower_bound_rejected() fail {
  retire(Transaction { ..retire_tx(5_001, [key_c]), validity_range: interval.before(9_000) })
}

test rt2_retire_burning_another_beacon_rejected() {
  !retire(
    Transaction {
      ..retire_tx(5_001, [key_c]),
      mint: from_asset(outcome_hash, #"ff", -1),
    },
  )
}

test rt2_retire_with_a_second_name_in_the_mint_rejected() {
  !retire(
    Transaction {
      ..retire_tx(5_001, [key_c]),
      mint: from_asset(outcome_hash, market_id, -1) |> add(outcome_hash, "x", 1),
    },
  )
}

test a16_second_beacon_paid_elsewhere_rejected() fail {
  // Two beacons minted: one in a well-formed market output, one to a wallet.
  let md = new_market()
  create(
    Transaction {
      ..create_tx(md),
      mint: from_asset(outcome_hash, new_id(), 2),
      outputs: [
        market_output(md),
        fee_output(new_id(), 2_000_000),
        plain_output(key_addr(attacker_key), beacon_value(new_id())),
      ],
    },
  )
}

test c4_long_question_hash_rejected() {
  let md =
    MarketDatum {
      ..new_market(),
      question_hash: #"111111111111111111111111111111111111111111111111111111111111111111",
    }
  !create(create_tx(md))
}

test rb2_retire_beacon_with_another_markets_utxo_rejected() {
  // The only outcome input holds another market's beacon.
  let other = MarketDatum { ..open_market(), market_id: #"ff" }
  !run_mint(
    RetireBeacon,
    Transaction { ..retire_tx(5_001, [key_c]), inputs: [market_input(other)] },
  )
}

fn per_outcome_market() -> MarketDatum {
  MarketDatum {
    ..open_market(),
    resolver: PerOutcome {
      yes: VerificationKey(key_a),
      no: VerificationKey(key_b),
      void: VerificationKey(attacker_key),
    },
  }
}

fn propose_per_outcome(o, signer: ByteArray) -> Bool {
  let md = per_outcome_market()
  run_spend(
    md,
    ProposeResolution { outcome: o, out_ix: 0 },
    spend_tx(
      md,
      [market_output(with_status(md, Proposed { outcome: o, finalize_after: 1_600 }))],
      1_000,
      1_500,
      [signer],
      [],
    ),
  )
}

test pr3_per_outcome_each_key_proposes_its_side() {
  and {
    propose_per_outcome(Yes, key_a),
    propose_per_outcome(No, key_b),
    propose_per_outcome(VoidOutcome, attacker_key),
  }
}

test pr3_per_outcome_other_keys_rejected() {
  and {
    !propose_per_outcome(Yes, key_b),
    !propose_per_outcome(Yes, attacker_key),
    !propose_per_outcome(No, key_a),
    !propose_per_outcome(No, attacker_key),
    !propose_per_outcome(VoidOutcome, key_a),
    !propose_per_outcome(VoidOutcome, key_b),
  }
}
