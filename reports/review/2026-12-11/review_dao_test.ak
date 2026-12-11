//// Review of 2026-12-11: proof tests. Kept outside on-chain/ so `aiken check`
//// does not compile them; reports/review/2026-12-11.md says how to run them.
////
//// Review proofs for resolve_effect (L2). Each test builds ONE transaction and
//// runs every validator that executes in it: the library's proposal
//// validator (EndProposal), the winning resolve_effect instance, and outcome.
//// All three accept, though the poll is not the one spec §5 describes.

use aiken/interval
use cardano/address.{Credential, Script}
use cardano/assets.{add, from_asset, from_lovelace}
use cardano/transaction.{
  Input, OutputReference, Redeemer, ScriptPurpose, Spend, Transaction,
  placeholder,
}
use contracts_library/dao/proposal/spend as proposal_spend
use contracts_library/dao/types.{
  EndProposal, ProposalDatum, ProposalStatus, ProposalThresholds,
  ProposalTimingConfig,
} as dao_types
use outcome
use resolve_effect
use verdict/fixtures.{market_id, open_market, outcome_hash, settings_name, settings_policy}
use verdict/types.{
  MarketDatum, No, Outcome, OutcomeSpend, PerOutcome, ProposeResolution,
  Proposed, VoidOutcome, Yes,
}
use verdict/vtest.{input, market_output, min_ada, oref, output, tx_a, tx_b}

const proposal_policy: ByteArray =
  #"50505050505050505050505050505050505050505050505050505050"

const yes_effect: ByteArray =
  #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"

const no_effect: ByteArray =
  #"e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2"

const void_effect: ByteArray =
  #"e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3"

const poll_id: ByteArray = "poll"

fn dao_market() -> MarketDatum {
  MarketDatum {
    ..open_market(),
    resolver: PerOutcome {
      yes: Script(yes_effect),
      no: Script(no_effect),
      void: Script(void_effect),
    },
  }
}

fn proposal_ref() -> OutputReference {
  oref(tx_a, 3)
}

fn market_ref() -> OutputReference {
  oref(tx_b, 0)
}

/// Preprod thresholds (deployments/preprod.dao.json): create/accept 1,
/// execute 150.
fn thresholds() -> ProposalThresholds {
  ProposalThresholds { create: 1, cosign: 1, accept: 1, vote: 1, execute: 150 }
}

/// A tallied poll. The fixture market's resolve_after is 1_000 (the event
/// time); this poll started at `start` and its tally phase ended at
/// start + 30.
fn poll(start: Int, results: List<ByteArray>, votes: List<Int>) -> ProposalDatum {
  ProposalDatum {
    thresholds: thresholds(),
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

fn proposal_input(d: ProposalDatum) -> Input {
  input(
    proposal_ref(),
    output(
      address.from_script(proposal_policy),
      from_lovelace(min_ada) |> add(proposal_policy, poll_id, 1),
      d,
    ),
  )
}

fn end(winner: ByteArray) -> Pair<ScriptPurpose, Redeemer> {
  let r: Data = EndProposal { winner: Some(winner) }
  Pair(Spend(proposal_ref()), r)
}

fn spend_market(r: OutcomeSpend) -> Pair<ScriptPurpose, Redeemer> {
  let d: Data = r
  Pair(Spend(market_ref()), d)
}

/// End `d` with `winner` and propose `o` on the market, at [lo, 1_500).
fn end_and_propose_at(
  lo: Int,
  d: ProposalDatum,
  winner: ByteArray,
  o: Outcome,
) -> Transaction {
  let md = dao_market()
  Transaction {
    ..placeholder,
    inputs: [proposal_input(d), input(market_ref(), market_output(md))],
    outputs: [
      market_output(
        MarketDatum { ..md, status: Proposed { outcome: o, finalize_after: 1_600 } },
      ),
    ],
    mint: from_asset(proposal_policy, poll_id, -1),
    redeemers: [end(winner), spend_market(ProposeResolution { outcome: o, out_ix: 0 })],
    withdrawals: [Pair(Script(winner), 0)],
    validity_range: interval.between(lo, 1_500),
  }
}

fn end_and_propose(d: ProposalDatum, winner: ByteArray, o: Outcome) -> Transaction {
  end_and_propose_at(1_000, d, winner, o)
}

fn all_accept(
  d: ProposalDatum,
  winner: ByteArray,
  side: Outcome,
  tx: Transaction,
) -> Bool {
  and {
    // The library's proposal validator, spending the poll with EndProposal.
    proposal_spend.validate_end_proposal(Some(winner), d, proposal_ref(), tx),
    // The winning effect (withdraw-0).
    resolve_effect.resolve_effect.withdraw(
      proposal_policy,
      outcome_hash,
      market_id,
      side,
      "",
      Script(winner),
      tx,
    ),
    // The market.
    outcome.outcome.spend(
      settings_policy,
      settings_name,
      Some(dao_market()),
      ProposeResolution { outcome: side, out_ix: 0 },
      market_ref(),
      tx,
    ),
  }
}

// F1a. A one-option poll: results = [no_effect]. Nobody can vote against NO
// in it; 150 staked tokens (the preprod `execute`) carry it. Spec §5 says
// "A poll lists the three hashes as its results, one option per outcome";
// nothing on chain checks that.
test review_one_option_poll_resolves_market() {
  // Voting [1_110, 1_120), after the event; tally ends 1_130.
  let d = poll(1_100, [no_effect], [150])
  all_accept(d, no_effect, No, end_and_propose_at(1_400, d, no_effect, No))
}

// F1b. A poll whose whole life (draft, voting, tally) ended at time 30,
// long before the market's resolve_after (1_000, the event). It is ended at
// exactly resolve_after and proposes NO, with no vote cast after the event.
// Here it even lists all three options, as the SDK's polls do.
test review_poll_voted_before_event_resolves_market() {
  let d = poll(0, [yes_effect, no_effect, void_effect], [0, 150, 0])
  all_accept(d, no_effect, No, end_and_propose(d, no_effect, No))
}

// F1c. Both at once: a one-option poll tallied before the event.
test review_one_option_poll_tallied_before_event() {
  let d = poll(0, [no_effect], [150])
  all_accept(d, no_effect, No, end_and_propose(d, no_effect, No))
}

// Control: an honest three-option poll after the event, won by YES, also
// passes; the losing NO effect cannot be used with it.
test review_control_honest_poll() {
  let d = poll(1_100, [yes_effect, no_effect, void_effect], [200, 150, 0])
  and {
    all_accept(d, yes_effect, Yes, end_and_propose_at(1_400, d, yes_effect, Yes)),
    !proposal_spend.validate_end_proposal(
      Some(no_effect),
      d,
      proposal_ref(),
      end_and_propose_at(1_400, d, no_effect, No),
    ),
  }
}

// Silence unused-import warnings.
test review_types_used() {
  let _c: Credential = Script(yes_effect)
  let _o: Outcome = VoidOutcome
  True
}
