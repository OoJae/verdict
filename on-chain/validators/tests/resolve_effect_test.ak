//// Validator-level tests for `resolve_effect` (spec/verdict.md §5). Each case is a
//// base transaction the handler accepts plus a mutation it rejects.
////
//// The base: a DAO poll is ended (its proposal UTxO spent with
//// `EndProposal { winner: Some(yes_effect) }`) and, in the same transaction,
//// the fixture market is proposed Yes. The poll is the market's own: its
//// options are the market's three effects, and its draft ended after the
//// event. The last tests run `outcome`, and the library's proposal validator,
//// on the same transaction, so every side of the composition is checked.

use aiken/interval
use cardano/address.{Credential, Script, VerificationKey}
use cardano/assets.{add, from_asset, from_lovelace}
use cardano/certificate.{
  DelegateBlockProduction, DelegateCredential, RegisterCredential,
  UnregisterCredential,
}
use cardano/transaction.{
  Input, OutputReference, Redeemer, ScriptPurpose, Spend, Transaction,
  placeholder,
}
use contracts_library/dao/proposal/spend as proposal_spend
use contracts_library/dao/types.{
  EndProposal, EndVotingStage, ProposalDatum, ProposalStatus,
  ProposalThresholds, ProposalTimingConfig,
} as dao_types
use outcome
use resolve_effect
use verdict/fixtures.{
  key_a, market_id, open_market, outcome_hash, settings_name, settings_policy,
}
use verdict/types.{
  MarketDatum, No, Outcome, OutcomeSpend, PerOutcome, ProposeResolution,
  Proposed, Status, Veto, VoidOutcome, Yes,
}
use verdict/vtest.{
  input, lookalike_policy, market_output, min_ada, oref, output, plain_output,
  tx_a, tx_b, tx_c,
}

const proposal_policy: ByteArray =
  #"50505050505050505050505050505050505050505050505050505050"

const yes_effect: ByteArray =
  #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"

const no_effect: ByteArray =
  #"e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2"

const void_effect: ByteArray =
  #"e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3"

const other_market: ByteArray =
  #"7777777777777777777777777777777777777777777777777777777777777777"

/// Runs the instance for (`m`, `side`) whose hash is `own`.
fn run_as(own: ByteArray, m: ByteArray, side: Outcome, tx: Transaction) -> Bool {
  resolve_effect.resolve_effect.withdraw(
    proposal_policy,
    outcome_hash,
    m,
    side,
    "",
    Script(own),
    tx,
  )
}

fn run_yes(tx: Transaction) -> Bool {
  run_as(yes_effect, market_id, Yes, tx)
}

/// The fixture market with the DAO's three effects as its resolver.
fn dao_market(status: Status) -> MarketDatum {
  MarketDatum {
    ..open_market(),
    resolver: PerOutcome {
      yes: Script(yes_effect),
      no: Script(no_effect),
      void: Script(void_effect),
    },
    status,
  }
}

fn proposal_ref() -> OutputReference {
  oref(tx_a, 3)
}

fn market_ref() -> OutputReference {
  oref(tx_b, 0)
}

/// A tallied poll with preprod's thresholds (create and accept 1, execute
/// 150) and phases of 10 ms each: its draft ends at `start + 10`, its voting
/// at `start + 20` and its tally at `start + 30`. The fixture market's
/// `resolve_after` (the event) is 1_000.
fn poll_of(start: Int, results: List<ByteArray>, votes: List<Int>) -> ProposalDatum {
  ProposalDatum {
    thresholds: ProposalThresholds {
      create: 1,
      cosign: 1,
      accept: 1,
      vote: 1,
      execute: 150,
    },
    timing_config: ProposalTimingConfig {
      draft_length: 10,
      voting_length: 10,
      tally_length: 10,
    },
    start_time: start,
    status: ProposalStatus.Tally { votes },
    results,
  }
}

/// The market's own poll, opened at the event and won by YES.
fn honest_poll() -> ProposalDatum {
  poll_of(1_000, [yes_effect, no_effect, void_effect], [200, 0, 0])
}

/// A proposal UTxO: the proposal NFT and datum `d` at the proposal
/// validator's address.
fn poll_input(r: OutputReference, d: ProposalDatum) -> Input {
  input(
    r,
    output(
      address.from_script(proposal_policy),
      from_lovelace(min_ada) |> add(proposal_policy, "poll", 1),
      d,
    ),
  )
}

fn proposal_input(r: OutputReference) -> Input {
  poll_input(r, honest_poll())
}

fn market_in(md: MarketDatum) -> Input {
  input(market_ref(), market_output(md))
}

fn end(winner: ByteArray) -> Pair<ScriptPurpose, Redeemer> {
  let r: Data = EndProposal { winner: Some(winner) }
  Pair(Spend(proposal_ref()), r)
}

fn spend_market(r: OutcomeSpend) -> Pair<ScriptPurpose, Redeemer> {
  let d: Data = r
  Pair(Spend(market_ref()), d)
}

fn withdraw(h: ByteArray) -> Pairs<Credential, Int> {
  [Pair(Script(h), 0)]
}

/// The poll ends with `winner`, and the market is proposed `outcome`.
fn poll_and_propose(winner: ByteArray, outcome: Outcome) -> Transaction {
  let md = dao_market(types.Open)
  Transaction {
    ..placeholder,
    inputs: [proposal_input(proposal_ref()), market_in(md)],
    outputs: [
      market_output(
        MarketDatum { ..md, status: Proposed { outcome, finalize_after: 1_600 } },
      ),
    ],
    redeemers: [
      end(winner),
      spend_market(ProposeResolution { outcome, out_ix: 0 }),
    ],
    withdrawals: withdraw(winner),
    validity_range: interval.between(1_100, 1_500),
  }
}

fn base() -> Transaction {
  poll_and_propose(yes_effect, Yes)
}

/// The base transaction, ending poll `d` instead of the honest one.
fn with_poll(d: ProposalDatum) -> Transaction {
  Transaction {
    ..base(),
    inputs: [poll_input(proposal_ref(), d), market_in(dao_market(types.Open))],
  }
}

// ============================================================ RE1 + RE2a

test re_poll_winner_proposes_its_side() {
  run_yes(base())
}

test re_each_side_proposes_its_own_outcome() {
  and {
    run_as(no_effect, market_id, No, poll_and_propose(no_effect, No)),
    run_as(
      void_effect,
      market_id,
      VoidOutcome,
      poll_and_propose(void_effect, VoidOutcome),
    ),
  }
}

test re1_poll_won_by_another_option_rejected() {
  // The poll declared NO the winner; the YES effect cannot run.
  !run_yes(
    Transaction {
      ..base(),
      redeemers: [
        end(no_effect),
        spend_market(ProposeResolution { outcome: Yes, out_ix: 0 }),
      ],
    },
  )
}

test re1_poll_closed_without_winner_rejected() {
  let none: Data = EndProposal { winner: None }
  !run_yes(
    Transaction {
      ..base(),
      redeemers: [
        Pair(Spend(proposal_ref()), none),
        spend_market(ProposeResolution { outcome: Yes, out_ix: 0 }),
      ],
    },
  )
}

test re1_poll_not_ended_rejected() {
  let r: Data = EndVotingStage
  !run_yes(
    Transaction {
      ..base(),
      redeemers: [
        Pair(Spend(proposal_ref()), r),
        spend_market(ProposeResolution { outcome: Yes, out_ix: 0 }),
      ],
    },
  )
}

test re1_no_poll_in_transaction_rejected() {
  !run_yes(
    Transaction {
      ..base(),
      inputs: [market_in(dao_market(types.Open))],
      redeemers: [spend_market(ProposeResolution { outcome: Yes, out_ix: 0 })],
    },
  )
}

test re1_two_polls_rejected() {
  // Two polls naming the same effect make the approval ambiguous.
  let second = oref(tx_a, 4)
  let r: Data = EndProposal { winner: Some(yes_effect) }
  !run_yes(
    Transaction {
      ..base(),
      inputs: [
        proposal_input(proposal_ref()),
        proposal_input(second),
        market_in(dao_market(types.Open)),
      ],
      redeemers: [
        end(yes_effect),
        Pair(Spend(second), r),
        spend_market(ProposeResolution { outcome: Yes, out_ix: 0 }),
      ],
    },
  )
}

test re1_poll_token_off_the_proposal_address_rejected() {
  // The proposal NFT held anywhere but the proposal validator proves nothing.
  !run_yes(
    Transaction {
      ..base(),
      inputs: [
        input(
          proposal_ref(),
          plain_output(
            fixtures.key_addr(key_a),
            from_lovelace(min_ada) |> add(proposal_policy, "poll", 1),
          ),
        ),
        market_in(dao_market(types.Open)),
      ],
    },
  )
}

test re2a_other_side_proposed_rejected() {
  // The poll chose YES, but the transaction proposes NO.
  !run_yes(
    Transaction {
      ..poll_and_propose(yes_effect, No),
      redeemers: [
        end(yes_effect),
        spend_market(ProposeResolution { outcome: No, out_ix: 0 }),
      ],
    },
  )
}

test re2a_market_spent_otherwise_rejected() {
  !run_yes(
    Transaction {
      ..base(),
      redeemers: [end(yes_effect), spend_market(Veto { out_ix: 0 })],
    },
  )
}

test re2a_other_market_rejected() {
  // The effect is bound to one market: proposing another one fails.
  !run_as(yes_effect, other_market, Yes, base())
}

test re2a_beacon_off_the_outcome_address_rejected() {
  // A "beacon" anywhere but the outcome address is not the market.
  let md = dao_market(types.Open)
  !run_yes(
    Transaction {
      ..base(),
      inputs: [
        proposal_input(proposal_ref()),
        input(
          market_ref(),
          output(
            fixtures.key_addr(key_a),
            from_lovelace(min_ada) |> add(outcome_hash, market_id, 1),
            md,
          ),
        ),
      ],
    },
  )
}

test re2a_lookalike_beacon_rejected() fail {
  let md = dao_market(types.Open)
  run_yes(
    Transaction {
      ..base(),
      inputs: [
        proposal_input(proposal_ref()),
        input(
          market_ref(),
          output(
            address.from_script(outcome_hash),
            from_lovelace(min_ada) |> add(lookalike_policy, market_id, 1),
            md,
          ),
        ),
      ],
    },
  )
}

// =========================================== RE4: the market's own poll

test re4_draft_ending_at_the_event_accepted() {
  // Draft ends at 1_000 = resolve_after: voting runs wholly after the event.
  run_yes(with_poll(poll_of(990, [yes_effect, no_effect, void_effect], [200, 0, 0])))
}

test re4_draft_ending_before_the_event_rejected() {
  // One millisecond earlier, votes could be cast before the event.
  !run_yes(with_poll(poll_of(989, [yes_effect, no_effect, void_effect], [200, 0, 0])))
}

test re4_measured_from_the_event_not_the_cutoff() {
  // The event is 100 ms after the cutoff here. A draft ending between the
  // two would let ballots be cast before the event.
  let md = MarketDatum { ..dao_market(types.Open), resolve_after: 1_100 }
  let late = poll_of(1_040, [yes_effect, no_effect, void_effect], [200, 0, 0])
  let ok = poll_of(1_090, [yes_effect, no_effect, void_effect], [200, 0, 0])
  let tx =
    fn(d) {
      Transaction {
        ..base(),
        inputs: [poll_input(proposal_ref(), d), market_in(md)],
        outputs: [
          market_output(
            MarketDatum {
              ..md,
              status: Proposed { outcome: Yes, finalize_after: 1_600 },
            },
          ),
        ],
      }
    }
  !run_yes(tx(late)) && run_yes(tx(ok))
}

test re4_poll_held_before_the_event_rejected() {
  // Drafted, voted and tallied long before the event, ended at it.
  !run_yes(with_poll(poll_of(0, [yes_effect, no_effect, void_effect], [200, 0, 0])))
}

test re4_one_option_poll_rejected() {
  // Nobody can vote against YES in a poll whose only option is YES.
  !run_yes(with_poll(poll_of(1_000, [yes_effect], [200])))
}

test re4_options_out_of_order_rejected() {
  !run_yes(with_poll(poll_of(1_000, [no_effect, yes_effect, void_effect], [0, 200, 0])))
}

test re4_extra_option_rejected() {
  !run_yes(
    with_poll(
      poll_of(1_000, [yes_effect, no_effect, void_effect, yes_effect], [200, 0, 0, 0]),
    ),
  )
}

test re4_effect_not_the_markets_rejected() {
  // An instance for this market and side whose hash the market does not name.
  let md =
    MarketDatum {
      ..dao_market(types.Open),
      resolver: PerOutcome {
        yes: Script(no_effect),
        no: Script(yes_effect),
        void: Script(void_effect),
      },
    }
  !run_yes(
    Transaction {
      ..base(),
      inputs: [
        poll_input(proposal_ref(), poll_of(1_000, [no_effect, yes_effect, void_effect], [200, 0, 0])),
        market_in(md),
      ],
    },
  )
}

test re4_market_with_a_single_resolver_rejected() fail {
  // A market naming one effect as its only resolver is not a DAO market:
  // the effect expects the three-effect resolver and stops.
  let md = MarketDatum { ..dao_market(types.Open), resolver: types.Single(Script(yes_effect)) }
  run_yes(
    Transaction {
      ..base(),
      inputs: [proposal_input(proposal_ref()), market_in(md)],
    },
  )
}

/// A second market, `other_market`, whose only resolver is this market's YES
/// effect, spent with `ProposeResolution` in the same transaction.
fn mirror_market() -> (Input, Pair<ScriptPurpose, Redeemer>) {
  let md =
    MarketDatum {
      ..dao_market(types.Open),
      market_id: other_market,
      resolver: types.Single(Script(yes_effect)),
    }
  let r: Data = ProposeResolution { outcome: VoidOutcome, out_ix: 1 }
  (input(oref(tx_c, 0), market_output(md)), Pair(Spend(oref(tx_c, 0)), r))
}

test re2a_second_market_proposed_rejected() {
  // One winning poll authorizes one proposal: a market that names this
  // effect as its resolver cannot ride along.
  let (b, rb) = mirror_market()
  !run_yes(
    Transaction {
      ..base(),
      inputs: [proposal_input(proposal_ref()), market_in(dao_market(types.Open)), b],
      redeemers: [
        end(yes_effect),
        spend_market(ProposeResolution { outcome: Yes, out_ix: 0 }),
        rb,
      ],
    },
  )
}

// ================================================================== RE2b

/// The poll ends with `winner`; the market is only read.
fn close_only(md: MarketDatum, lo: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [proposal_input(proposal_ref())],
    reference_inputs: [market_in(md)],
    redeemers: [end(yes_effect)],
    withdrawals: withdraw(yes_effect),
    validity_range: interval.after(lo),
  }
}

test re2b_poll_closes_once_market_is_proposed() {
  run_yes(close_only(dao_market(Proposed { outcome: No, finalize_after: 1_600 }), 1_200))
}

test re2b_poll_closes_once_market_timed_out() {
  run_yes(close_only(dao_market(types.Open), 2_001))
}

test re2b_open_market_within_window_rejected() {
  // While the market can still take the proposal, the poll must make it.
  !run_yes(close_only(dao_market(types.Open), 2_000))
}

test re2b_open_market_without_lower_bound_rejected() {
  !run_yes(
    Transaction {
      ..close_only(dao_market(types.Open), 2_001),
      validity_range: interval.everything,
    },
  )
}

test re2b_without_poll_rejected() {
  !run_yes(
    Transaction {
      ..close_only(dao_market(Proposed { outcome: No, finalize_after: 1_600 }), 1_200),
      inputs: [],
      redeemers: [],
    },
  )
}

test re2b_market_proposed_alongside_rejected() fail {
  // Closing the poll may change no market, not even one that names the effect.
  let (b, rb) = mirror_market()
  let t = close_only(dao_market(Proposed { outcome: No, finalize_after: 1_600 }), 1_200)
  run_yes(Transaction { ..t, inputs: [b, ..t.inputs], redeemers: [rb, ..t.redeemers] })
}

test re2b_market_naming_all_three_effects_proposed_alongside_rejected() {
  // A market whose PerOutcome resolver names this market's effects, proposed
  // in the transaction that closes this market's stale poll (R-6).
  let md =
    MarketDatum {
      ..dao_market(types.Open),
      market_id: other_market,
    }
  let r: Data = ProposeResolution { outcome: Yes, out_ix: 1 }
  let t = close_only(dao_market(Proposed { outcome: No, finalize_after: 1_600 }), 1_200)
  !run_yes(
    Transaction {
      ..t,
      inputs: [input(oref(tx_c, 0), market_output(md)), ..t.inputs],
      redeemers: [Pair(Spend(oref(tx_c, 0)), r), ..t.redeemers],
    },
  )
}

test re2b_other_market_rejected() {
  !run_as(
    yes_effect,
    other_market,
    Yes,
    close_only(dao_market(Proposed { outcome: No, finalize_after: 1_600 }), 1_200),
  )
}

// =================================================================== RE3

fn run_publish(c: certificate.Certificate) -> Bool {
  resolve_effect.resolve_effect.publish(
    proposal_policy,
    outcome_hash,
    market_id,
    Yes,
    "",
    c,
    placeholder,
  )
}

test re3_register() {
  run_publish(RegisterCredential { credential: Script(yes_effect), deposit: Never })
}

test re3_deregister_rejected() {
  !run_publish(
    UnregisterCredential { credential: Script(yes_effect), refund: Never },
  )
}

test re3_delegate_rejected() {
  !run_publish(
    DelegateCredential {
      credential: Script(yes_effect),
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

test composed_poll_resolves_market() {
  // The same transaction passes the market's validator (its resolver
  // credential runs as a withdrawal) and the effect.
  let tx = base()
  and {
    run_outcome(
      dao_market(types.Open),
      ProposeResolution { outcome: Yes, out_ix: 0 },
      tx,
    ),
    run_yes(tx),
  }
}

test composed_market_rejects_proposal_without_effect() {
  // Without the winner's withdrawal the market refuses: the DAO decides.
  !run_outcome(
    dao_market(types.Open),
    ProposeResolution { outcome: Yes, out_ix: 0 },
    Transaction { ..base(), withdrawals: [] },
  )
}

test composed_market_rejects_a_losing_effect() {
  // A NO effect that runs (its withdrawal present) cannot propose YES: the
  // market requires the YES credential, and the NO effect would fail anyway.
  let tx = Transaction { ..base(), withdrawals: withdraw(no_effect) }
  and {
    !run_outcome(
      dao_market(types.Open),
      ProposeResolution { outcome: Yes, out_ix: 0 },
      tx,
    ),
    !run_as(no_effect, market_id, No, tx),
  }
}

test composed_key_resolver_unaffected() {
  // A market whose resolver is a key ignores DAO effects entirely.
  let md = MarketDatum { ..dao_market(types.Open), resolver: types.Single(VerificationKey(key_a)) }
  !run_outcome(
    md,
    ProposeResolution { outcome: Yes, out_ix: 0 },
    Transaction {
      ..base(),
      inputs: [proposal_input(proposal_ref()), market_in(md)],
      outputs: [
        market_output(MarketDatum { ..md, status: Proposed { outcome: Yes, finalize_after: 1_600 } }),
      ],
    },
  )
}

// ============== the composition with the library's proposal validator

/// End poll `d` with `winner` and propose `o` on the market, at [lo, 1_500):
/// the poll NFT is burnt, as `EndProposal` requires.
fn end_and_propose_at(
  lo: Int,
  d: ProposalDatum,
  winner: ByteArray,
  o: Outcome,
) -> Transaction {
  let md = dao_market(types.Open)
  Transaction {
    ..placeholder,
    inputs: [poll_input(proposal_ref(), d), market_in(md)],
    outputs: [
      market_output(
        MarketDatum { ..md, status: Proposed { outcome: o, finalize_after: 1_600 } },
      ),
    ],
    mint: from_asset(proposal_policy, "poll", -1),
    redeemers: [end(winner), spend_market(ProposeResolution { outcome: o, out_ix: 0 })],
    withdrawals: withdraw(winner),
    validity_range: interval.between(lo, 1_500),
  }
}

fn library_ends(d: ProposalDatum, winner: ByteArray, tx: Transaction) -> Bool {
  proposal_spend.validate_end_proposal(Some(winner), d, proposal_ref(), tx)
}

test composed_library_honest_poll_resolves_market() {
  // All three validators of the transaction accept a poll held after the event.
  let d = poll_of(1_100, [yes_effect, no_effect, void_effect], [200, 150, 0])
  let tx = end_and_propose_at(1_400, d, yes_effect, Yes)
  and {
    library_ends(d, yes_effect, tx),
    run_yes(tx),
    run_outcome(dao_market(types.Open), ProposeResolution { outcome: Yes, out_ix: 0 }, tx),
  }
}

test composed_library_one_option_poll_rejected() {
  // The library ends a one-option poll that 150 staked tokens carried; the
  // effect refuses it, so the market cannot be proposed.
  let d = poll_of(1_100, [no_effect], [150])
  let tx = end_and_propose_at(1_400, d, no_effect, No)
  and {
    library_ends(d, no_effect, tx),
    !run_as(no_effect, market_id, No, tx),
  }
}

test composed_library_poll_held_before_the_event_rejected() {
  // A three-option poll tallied at 30, ended at the event (1_000).
  let d = poll_of(0, [yes_effect, no_effect, void_effect], [0, 150, 0])
  let tx = end_and_propose_at(1_000, d, no_effect, No)
  and {
    library_ends(d, no_effect, tx),
    !run_as(no_effect, market_id, No, tx),
  }
}
