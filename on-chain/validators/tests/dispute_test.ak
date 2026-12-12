//// Validator-level tests for `dispute` (spec/verdict.md §5). Each rule has a
//// base transaction the handlers accept plus mutations they reject, either
//// by returning False (`!..`) or by failing an `expect` (a `fail` test). The
//// `composed_*` tests run the real `outcome` on the same transactions.
////
//// The fixture market is proposed Yes, with a window of 100 ms. A dispute
//// raised by t = 1_400 must be decided before 1_500, and the arbiter has it
//// to itself until 1_467.

use aiken/collection/list
use aiken/interval
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{Assets, add, from_asset, from_lovelace}
use cardano/certificate.{
  DelegateBlockProduction, DelegateCredential, RegisterCredential,
  UnregisterCredential,
}
use cardano/transaction.{
  Input, Output, OutputReference, Redeemer, ScriptPurpose, Spend, Transaction,
  placeholder,
}
use dispute
use outcome
use verdict/dispute.{
  Bond, BondReturn, BondSpend, Challenge, DisputeAction, Expire, Rule, Settle,
  Stand, Stood,
} as d
use verdict/fixtures.{
  guardian_hash, key_addr, key_b, market_id, outcome_hash, settings_name,
  settings_policy,
}
use verdict/types.{
  Arbitrate, Decided, Disputed, MarketDatum, No, Open, Outcome, OutcomeSpend,
  ProposeResolution, Proposed, Retire, Single, Status, Veto, VoidOutcome, Yes,
}
use verdict/vtest.{
  attacker_key, beacon_value, input, lookalike_policy, market_output, oref,
  output, plain_output, tx_a, tx_b, tx_c, wallet_input,
}

const dispute_hash: ByteArray =
  #"d15bd15bd15bd15bd15bd15bd15bd15bd15bd15bd15bd15bd15bd15b"

const bond_size: Int = 100_000_000

const other_market: ByteArray =
  #"7777777777777777777777777777777777777777777777777777777777777777"

const late_vote: Int = 1_400

const decide_by: Int = 1_500

fn arbiter() {
  Script(guardian_hash)
}

fn me() {
  Script(dispute_hash)
}

fn challenger() -> Address {
  Address {
    payment_credential: VerificationKey(key_b),
    stake_credential: Some(Inline(VerificationKey(attacker_key))),
  }
}

fn guarded_market(status: Status) -> MarketDatum {
  MarketDatum { ..fixtures.market(status), guardian: me() }
}

fn proposed() -> MarketDatum {
  guarded_market(Proposed { outcome: Yes, finalize_after: 1_450 })
}

fn disputed() -> MarketDatum {
  guarded_market(Disputed { proposed: Yes, decide_by })
}

fn market_oref() -> OutputReference {
  oref(tx_b, 0)
}

fn bond_oref() -> OutputReference {
  oref(tx_a, 3)
}

fn a_bond() -> Bond {
  Bond {
    market_id,
    challenger: challenger(),
    proposed: Yes,
    claim_deadline: 5_000,
  }
}

fn bond_value(q: Int) -> Assets {
  from_lovelace(q) |> add(dispute_hash, market_id, 1)
}

fn bond_output(b: Bond, value: Assets) -> Output {
  output(address.from_script(dispute_hash), value, b)
}

fn bond_input() -> Input {
  input(bond_oref(), bond_output(a_bond(), bond_value(bond_size)))
}

fn return_output() -> Output {
  output(
    challenger(),
    from_lovelace(bond_size),
    BondReturn { bond: bond_oref() },
  )
}

fn spend(r: OutputReference, s: OutcomeSpend) -> Pair<ScriptPurpose, Redeemer> {
  let data: Data = s
  Pair(Spend(r), data)
}

fn burn() -> Assets {
  from_asset(dispute_hash, market_id, -1)
}

// --------------------------------------------------------------- base transactions

/// Anyone disputes the proposal: the market goes Disputed, the bond is locked.
fn challenge_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(market_oref(), market_output(proposed())),
      wallet_input(oref(tx_c, 1), key_b),
    ],
    outputs: [
      market_output(disputed()),
      bond_output(a_bond(), bond_value(bond_size)),
    ],
    mint: from_asset(dispute_hash, market_id, 1),
    withdrawals: [Pair(me(), 0)],
    redeemers: [spend(market_oref(), Veto { out_ix: 0 })],
    validity_range: interval.between(1_390, late_vote),
  }
}

/// The arbiter decides `o`.
fn rule_tx(o: Outcome) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(market_oref(), market_output(disputed()))],
    outputs: [market_output(guarded_market(Decided { outcome: o }))],
    withdrawals: [Pair(me(), 0), Pair(arbiter(), 0)],
    redeemers: [spend(market_oref(), Arbitrate { outcome: o, out_ix: 0 })],
    validity_range: interval.between(1_410, 1_430),
  }
}

/// The arbiter stayed silent: anyone lets the proposal stand.
fn stand_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(market_oref(), market_output(disputed())), bond_input()],
    outputs: [
      market_output(guarded_market(Decided { outcome: Yes })),
      return_output(),
    ],
    mint: burn(),
    withdrawals: [Pair(me(), 0)],
    redeemers: [spend(market_oref(), Arbitrate { outcome: Yes, out_ix: 0 })],
    validity_range: interval.between(1_470, 1_490),
  }
}

/// The bond is settled against the market, read as a reference input.
fn settle_tx(status: Status) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [bond_input()],
    reference_inputs: [
      input(market_oref(), market_output(guarded_market(status))),
    ],
    outputs: [return_output()],
    mint: burn(),
    validity_range: interval.between(1_600, 1_700),
  }
}

fn donating(tx: Transaction, q: Int) -> Transaction {
  Transaction {
    ..tx,
    outputs: [plain_output(key_addr(attacker_key), from_lovelace(2_000_000))],
    treasury_donation: Some(q),
  }
}

// --------------------------------------------------------------- runners

fn acts(action: DisputeAction, tx: Transaction) -> Bool {
  dispute.dispute.withdraw(outcome_hash, arbiter(), bond_size, action, me(), tx)
}

fn frees(r: BondSpend, tx: Transaction) -> Bool {
  dispute.dispute.spend(
    outcome_hash,
    arbiter(),
    bond_size,
    Some(a_bond()),
    r,
    bond_oref(),
    tx,
  )
}

fn mints(tx: Transaction) -> Bool {
  let void: Data = Void
  dispute.dispute.mint(
    outcome_hash,
    arbiter(),
    bond_size,
    void,
    dispute_hash,
    tx,
  )
}

fn settles(tx: Transaction) -> Bool {
  frees(Settle { market_ix: 0, return_ix: 0 }, tx)
}

fn market_moves(md: MarketDatum, r: OutcomeSpend, tx: Transaction) -> Bool {
  outcome.outcome.spend(
    settings_policy,
    settings_name,
    Some(md),
    r,
    market_oref(),
    tx,
  )
}

fn with_bond(b: Bond, value: Assets) -> Transaction {
  Transaction {
    ..challenge_tx(),
    outputs: [market_output(disputed()), bond_output(b, value)],
  }
}

fn challenge(tx: Transaction) -> Bool {
  acts(Challenge { bond_ix: 1 }, tx)
}

// --------------------------------------------------------------- DG1: the arbiter

test dg1_arbiter_decides() {
  acts(Rule, rule_tx(No)) && acts(Rule, rule_tx(Yes)) && acts(
    Rule,
    rule_tx(VoidOutcome),
  )
}

test dg1_arbiter_vetoes_without_a_bond() {
  acts(
    Rule,
    Transaction {
      ..challenge_tx(),
      outputs: [market_output(disputed())],
      mint: assets.zero,
      withdrawals: [Pair(me(), 0), Pair(arbiter(), 0)],
    },
  )
}

test dg1_rule_without_the_arbiter_rejected() {
  !acts(Rule, Transaction { ..rule_tx(No), withdrawals: [Pair(me(), 0)] })
}

test dg1_rule_may_not_mint_a_bond_token() {
  !acts(
    Rule,
    Transaction { ..rule_tx(No), mint: from_asset(dispute_hash, market_id, 1) },
  )
}

test dg1_rule_may_not_spend_a_bond() {
  !acts(
    Rule,
    Transaction {
      ..rule_tx(No),
      inputs: list.concat(rule_tx(No).inputs, [bond_input()]),
    },
  )
}

// --------------------------------------------------------------- DG2: a challenge

test dg2_anyone_disputes_with_a_bond() {
  challenge(challenge_tx()) && mints(challenge_tx())
}

test dg2_a_larger_bond_is_accepted() {
  challenge(with_bond(a_bond(), bond_value(bond_size + 1)))
}

test dg2_bond_one_lovelace_short_rejected() {
  !challenge(with_bond(a_bond(), bond_value(bond_size - 1)))
}

test dg2_bond_without_its_token_rejected() {
  !challenge(with_bond(a_bond(), from_lovelace(bond_size)))
}

test dg2_bond_with_other_assets_rejected() {
  !challenge(
    with_bond(a_bond(), bond_value(bond_size) |> add(lookalike_policy, "x", 1)),
  )
}

test dg2_token_not_minted_rejected() {
  !challenge(Transaction { ..challenge_tx(), mint: assets.zero })
}

test dg2_second_token_minted_rejected() {
  !challenge(
    Transaction {
      ..challenge_tx(),
      mint: from_asset(dispute_hash, market_id, 2),
    },
  )
}

test dg2_token_for_another_market_rejected() {
  !challenge(
    Transaction {
      ..challenge_tx(),
      mint: from_asset(dispute_hash, market_id, 1)
        |> add(dispute_hash, other_market, 1),
    },
  )
}

test dg2_bond_naming_another_market_rejected() {
  !challenge(
    with_bond(
      Bond { ..a_bond(), market_id: other_market },
      bond_value(bond_size),
    ),
  )
}

test dg2_bond_disputing_another_outcome_rejected() {
  !challenge(
    with_bond(Bond { ..a_bond(), proposed: No }, bond_value(bond_size)),
  )
}

test dg2_bond_with_another_deadline_rejected() {
  !challenge(
    with_bond(Bond { ..a_bond(), claim_deadline: 0 }, bond_value(bond_size)),
  )
}

test dg2_challenger_address_nobody_can_pay_rejected() {
  !challenge(
    with_bond(
      Bond { ..a_bond(), challenger: key_addr(#"aabb") },
      bond_value(bond_size),
    ),
  )
}

test dg2_bond_at_another_address_rejected() {
  !challenge(
    Transaction {
      ..challenge_tx(),
      outputs: [
        market_output(disputed()),
        output(key_addr(key_b), bond_value(bond_size), a_bond()),
      ],
    },
  )
}

test dg2_bond_under_somebody_elses_stake_rejected() {
  !challenge(
    Transaction {
      ..challenge_tx(),
      outputs: [
        market_output(disputed()),
        output(
          Address {
            payment_credential: me(),
            stake_credential: Some(Inline(VerificationKey(attacker_key))),
          },
          bond_value(bond_size),
          a_bond(),
        ),
      ],
    },
  )
}

test dg2_bond_with_a_reference_script_rejected() {
  !challenge(
    Transaction {
      ..challenge_tx(),
      outputs: [
        market_output(disputed()),
        Output {
          ..bond_output(a_bond(), bond_value(bond_size)),
          reference_script: Some(lookalike_policy),
        },
      ],
    },
  )
}

test dg2_challenge_cannot_decide_a_market() fail {
  acts(
    Challenge { bond_ix: 1 },
    Transaction {
      ..challenge_tx(),
      inputs: [input(market_oref(), market_output(disputed()))],
      redeemers: [spend(market_oref(), Arbitrate { outcome: No, out_ix: 0 })],
    },
  )
}

test dg2_a_challenge_must_veto() fail {
  // The market is still Proposed, but the outcome spend says Arbitrate.
  acts(
    Challenge { bond_ix: 1 },
    Transaction {
      ..challenge_tx(),
      redeemers: [spend(market_oref(), Arbitrate { outcome: No, out_ix: 0 })],
    },
  )
}

test dg2_challenge_recycling_an_old_bond_rejected() {
  !challenge(
    Transaction {
      ..challenge_tx(),
      inputs: list.concat(challenge_tx().inputs, [bond_input()]),
    },
  )
}

// --------------------------------------------------------------- the one guarded market

test dg_two_guarded_markets_at_once_rejected() fail {
  let second = MarketDatum { ..proposed(), market_id: other_market }
  acts(
    Challenge { bond_ix: 1 },
    Transaction {
      ..challenge_tx(),
      inputs: [
        input(market_oref(), market_output(proposed())),
        input(oref(tx_b, 1), market_output(second)),
      ],
      redeemers: [
        spend(market_oref(), Veto { out_ix: 0 }),
        spend(oref(tx_b, 1), Veto { out_ix: 2 }),
      ],
    },
  )
}

test dg_proposing_another_market_alongside_rejected() fail {
  // A market that names this script as its resolver must not be proposed in
  // the shadow of someone else's dispute.
  let theirs =
    MarketDatum {
      ..fixtures.market(Open),
      market_id: other_market,
      resolver: Single(me()),
      guardian: arbiter(),
    }
  acts(
    Challenge { bond_ix: 1 },
    Transaction {
      ..challenge_tx(),
      inputs: list.concat(
        challenge_tx().inputs,
        [input(oref(tx_b, 1), market_output(theirs))],
      ),
      redeemers: [
        spend(market_oref(), Veto { out_ix: 0 }),
        spend(oref(tx_b, 1), ProposeResolution { outcome: Yes, out_ix: 2 }),
      ],
    },
  )
}

test dg_retiring_another_market_alongside_rejected() fail {
  let theirs =
    MarketDatum {
      ..fixtures.market(Open),
      market_id: other_market,
      creator: Address { payment_credential: me(), stake_credential: None },
    }
  acts(
    Rule,
    Transaction {
      ..rule_tx(No),
      inputs: list.concat(
        rule_tx(No).inputs,
        [input(oref(tx_b, 1), market_output(theirs))],
      ),
      redeemers: [
        spend(market_oref(), Arbitrate { outcome: No, out_ix: 0 }),
        spend(oref(tx_b, 1), Retire),
      ],
    },
  )
}

test dg_market_with_another_guardian_rejected() fail {
  let theirs = MarketDatum { ..proposed(), guardian: arbiter() }
  acts(
    Challenge { bond_ix: 1 },
    Transaction {
      ..challenge_tx(),
      inputs: [input(market_oref(), market_output(theirs))],
    },
  )
}

test dg_lookalike_market_without_the_beacon_rejected() fail {
  acts(
    Challenge { bond_ix: 1 },
    Transaction {
      ..challenge_tx(),
      inputs: [
        input(
          market_oref(),
          output(
            address.from_script(outcome_hash),
            from_lovelace(2_000_000),
            proposed(),
          ),
        ),
      ],
    },
  )
}

test dg_retiring_a_market_is_not_a_dispute() fail {
  acts(
    Challenge { bond_ix: 1 },
    Transaction { ..challenge_tx(), redeemers: [spend(market_oref(), Retire)] },
  )
}

// --------------------------------------------------------------- DG3: the proposal stands

fn stands(tx: Transaction) -> Bool {
  acts(Stand { return_ix: 1 }, tx) && frees(Stood, tx) && mints(tx)
}

test dg3_silent_arbiter_proposal_stands() {
  stands(stand_tx())
}

test dg3_from_the_last_third_of_the_window() {
  stands(
    Transaction { ..stand_tx(), validity_range: interval.between(1_467, 1_490) },
  )
}

test dg3_while_the_arbiter_still_has_time_rejected() {
  !acts(
    Stand { return_ix: 1 },
    Transaction { ..stand_tx(), validity_range: interval.between(1_466, 1_490) },
  )
}

test dg3_without_a_lower_bound_rejected() fail {
  acts(
    Stand { return_ix: 1 },
    Transaction { ..stand_tx(), validity_range: interval.before(1_490) },
  )
}

test dg3_only_the_proposal_can_stand() {
  !acts(
    Stand { return_ix: 1 },
    Transaction {
      ..stand_tx(),
      redeemers: [spend(market_oref(), Arbitrate { outcome: No, out_ix: 0 })],
    },
  )
}

test dg3_after_the_arbiters_own_veto_rejected() fail {
  acts(
    Stand { return_ix: 1 },
    Transaction {
      ..stand_tx(),
      inputs: [input(market_oref(), market_output(disputed()))],
      mint: assets.zero,
    },
  )
}

test dg3_with_a_planted_bond_rejected() {
  // The arbiter vetoed, and the resolver plants a bond without the token.
  !acts(
    Stand { return_ix: 1 },
    Transaction {
      ..stand_tx(),
      inputs: [
        input(market_oref(), market_output(disputed())),
        input(bond_oref(), bond_output(a_bond(), from_lovelace(bond_size))),
      ],
    },
  )
}

test dg3_keeping_the_token_rejected() {
  !acts(Stand { return_ix: 1 }, Transaction { ..stand_tx(), mint: assets.zero })
}

test dg3_bond_not_returned_rejected() {
  !acts(
    Stand { return_ix: 1 },
    Transaction {
      ..stand_tx(),
      outputs: [
        market_output(guarded_market(Decided { outcome: Yes })),
        output(
          key_addr(attacker_key),
          from_lovelace(bond_size),
          BondReturn { bond: bond_oref() },
        ),
      ],
    },
  )
}

// --------------------------------------------------------------- DB: the bond

test db1_burn_is_allowed() {
  mints(settle_tx(Decided { outcome: No }))
}

test db1_minting_without_the_withdrawal_rejected() {
  !mints(Transaction { ..challenge_tx(), withdrawals: [] })
}

test db1_minting_two_rejected() {
  !mints(
    Transaction {
      ..challenge_tx(),
      mint: from_asset(dispute_hash, market_id, 2),
    },
  )
}

test db2_stood_needs_the_guardian_to_run() {
  !frees(Stood, Transaction { ..stand_tx(), withdrawals: [] })
}

test db3_overturned_the_bond_goes_back() {
  settles(settle_tx(Decided { outcome: No })) && settles(
    settle_tx(Decided { outcome: VoidOutcome }),
  )
}

test db3_overturned_one_lovelace_short_rejected() {
  !settles(
    Transaction {
      ..settle_tx(Decided { outcome: No }),
      outputs: [
        output(
          challenger(),
          from_lovelace(bond_size - 1),
          BondReturn { bond: bond_oref() },
        ),
      ],
    },
  )
}

test db3_overturned_paid_to_somebody_else_rejected() {
  !settles(
    Transaction {
      ..settle_tx(Decided { outcome: No }),
      outputs: [
        output(
          key_addr(key_b),
          from_lovelace(bond_size),
          BondReturn { bond: bond_oref() },
        ),
      ],
    },
  )
}

test db3_overturned_untagged_return_rejected() {
  // An output that also settles something else cannot count as the return.
  !settles(
    Transaction {
      ..settle_tx(Decided { outcome: No }),
      outputs: [
        output(
          challenger(),
          from_lovelace(bond_size),
          BondReturn { bond: oref(tx_a, 4) },
        ),
      ],
    },
  )
}

test db3_overturned_cannot_be_donated() {
  !settles(donating(settle_tx(Decided { outcome: No }), bond_size))
}

test db3_confirmed_the_bond_goes_to_the_treasury() {
  settles(donating(settle_tx(Decided { outcome: Yes }), bond_size - 2_000_000))
}

test db3_confirmed_donation_one_lovelace_short_rejected() {
  !settles(donating(settle_tx(Decided { outcome: Yes }), bond_size - 2_000_001))
}

test db3_confirmed_bond_cannot_go_back() {
  !settles(settle_tx(Decided { outcome: Yes }))
}

test db3_still_proposed_or_open_rejected() {
  !settles(settle_tx(Open)) && !settles(
    settle_tx(Proposed { outcome: Yes, finalize_after: 1_450 }),
  )
}

test db3_another_markets_decision_rejected() fail {
  let other = MarketDatum {
    ..guarded_market(Decided { outcome: No }),
    market_id: other_market,
  }
  settles(
    Transaction {
      ..settle_tx(Decided { outcome: No }),
      reference_inputs: [input(market_oref(), market_output(other))],
    },
  )
}

test db3_forged_decision_without_the_beacon_rejected() fail {
  settles(
    Transaction {
      ..settle_tx(Decided { outcome: No }),
      reference_inputs: [
        input(
          market_oref(),
          output(
            address.from_script(outcome_hash),
            from_lovelace(2_000_000),
            guarded_market(Decided { outcome: No }),
          ),
        ),
      ],
    },
  )
}

test db3_beacon_at_another_address_rejected() fail {
  settles(
    Transaction {
      ..settle_tx(Decided { outcome: No }),
      reference_inputs: [
        input(
          market_oref(),
          output(
            key_addr(attacker_key),
            beacon_value(market_id),
            guarded_market(Decided { outcome: No }),
          ),
        ),
      ],
    },
  )
}

test db4_lapsed_the_bond_goes_to_the_treasury() {
  settles(
    donating(
      settle_tx(Disputed { proposed: Yes, decide_by }),
      bond_size - 2_000_000,
    ),
  )
}

test db4_lapsed_bond_cannot_go_back() {
  !settles(settle_tx(Disputed { proposed: Yes, decide_by }))
}

test db4_before_the_deadline_rejected() {
  !settles(
    Transaction {
      ..donating(settle_tx(Disputed { proposed: Yes, decide_by }), bond_size),
      validity_range: interval.between(1_499, 1_700),
    },
  )
}

test db5_after_the_claim_deadline_the_bond_goes_back() {
  frees(
    Expire { return_ix: 0 },
    Transaction {
      ..settle_tx(Open),
      reference_inputs: [],
      validity_range: interval.after(5_001),
    },
  )
}

test db5_at_the_claim_deadline_rejected() {
  !frees(
    Expire { return_ix: 0 },
    Transaction { ..settle_tx(Open), validity_range: interval.after(5_000) },
  )
}

test db5_expired_bond_to_somebody_else_rejected() {
  !frees(
    Expire { return_ix: 0 },
    Transaction {
      ..settle_tx(Open),
      outputs: [plain_output(key_addr(attacker_key), from_lovelace(bond_size))],
      validity_range: interval.after(5_001),
    },
  )
}

test db_two_bonds_at_once_rejected() fail {
  settles(
    Transaction {
      ..settle_tx(Decided { outcome: No }),
      inputs: [
        bond_input(),
        input(oref(tx_a, 4), bond_output(a_bond(), bond_value(bond_size))),
      ],
    },
  )
}

test db_token_not_burned_rejected() fail {
  settles(
    Transaction { ..settle_tx(Decided { outcome: No }), mint: assets.zero },
  )
}

// --------------------------------------------------------------- DG4: certificates

test dg4_registers_and_nothing_else() {
  let void: Data = Void
  let publishes = fn(cert) {
    dispute.dispute.publish(
      outcome_hash,
      arbiter(),
      bond_size,
      void,
      cert,
      placeholder,
    )
  }
  and {
    publishes(RegisterCredential { credential: me(), deposit: Never }),
    !publishes(UnregisterCredential { credential: me(), refund: Never }),
    !publishes(
      DelegateCredential {
        credential: me(),
        delegate: DelegateBlockProduction { stake_pool: key_b },
      },
    ),
  }
}

// --------------------------------------------------------------- with the real outcome

test composed_challenge_moves_the_market() {
  market_moves(proposed(), Veto { out_ix: 0 }, challenge_tx()) && challenge(
    challenge_tx(),
  )
}

test composed_arbiter_overturns() {
  market_moves(disputed(), Arbitrate { outcome: No, out_ix: 0 }, rule_tx(No)) && acts(
    Rule,
    rule_tx(No),
  )
}

test composed_stand_confirms() {
  market_moves(disputed(), Arbitrate { outcome: Yes, out_ix: 0 }, stand_tx()) && stands(
    stand_tx(),
  )
}

test composed_market_needs_the_guardian_to_run() {
  !market_moves(
    proposed(),
    Veto { out_ix: 0 },
    Transaction { ..challenge_tx(), withdrawals: [] },
  )
}

test composed_challenge_after_finality_rejected() {
  // The window closed at 1_450: the bond is fine, the market is not.
  let late = Transaction {
    ..challenge_tx(),
    validity_range: interval.between(1_440, 1_450),
  }
  challenge(late) && !market_moves(proposed(), Veto { out_ix: 0 }, late)
}

test composed_arbiter_alone_no_longer_moves_the_market() {
  // The old guardian is the arbiter now: its signature without this script
  // is not enough.
  !market_moves(
    disputed(),
    Arbitrate { outcome: No, out_ix: 0 },
    Transaction { ..rule_tx(No), withdrawals: [Pair(arbiter(), 0)] },
  )
}
