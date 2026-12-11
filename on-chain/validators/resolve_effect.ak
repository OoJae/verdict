//// `resolve_effect`: lets a ContractsLibrary DAO poll resolve one market.
////
//// A DAO-resolved market names three instances as its resolver,
//// `PerOutcome { yes, no, void }`, one per `side`, each parameterized with
//// the market id. The proposal validator runs the winning option's script as
//// a withdraw-0 in the transaction that ends the poll, and this script lets
//// that run authorize exactly one thing: proposing its own `side` on its own
//// market, and only if the poll is that market's poll: its options are the
//// market's three effects in order, and its draft ends no earlier than the
//// event, so its voting cannot close until `voting_length` after it.
//// See "resolve_effect" in spec/verdict.md.

use aiken/collection/list
use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId, has_any_nft, quantity_of}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Input, Transaction}
use contracts_library/dao/proposal/effect.{am_i_the_winner}
use contracts_library/dao/types.{ProposalDatum} as dao_types
use contracts_library/dao/utils.{spend_redeemer}
use contracts_library/withdraw_zero.{accept_registration}
use verdict/phase.{lower}
use verdict/types.{
  MarketDatum, No, Open, Outcome, OutcomeSpend, PerOutcome, ProposeResolution,
  VoidOutcome, Yes,
}

/// The markets this transaction proposes: every input at the outcome address
/// spent with `ProposeResolution`, with its datum and the proposed outcome. A
/// market is known by its beacon, so its datum's id is checked against it.
fn proposals(
  outcome_policy: PolicyId,
  self: Transaction,
) -> List<(MarketDatum, Outcome)> {
  list.foldr(
    self.inputs,
    [],
    fn(i, acc) {
      if i.output.address.payment_credential == Script(outcome_policy) {
        expect r: OutcomeSpend = spend_redeemer(self, i.output_reference)
        when r is {
          ProposeResolution { outcome, .. } -> {
            expect InlineDatum(d) = i.output.datum
            expect md: MarketDatum = d
            expect
              quantity_of(i.output.value, outcome_policy, md.market_id) == 1
            [(md, outcome), ..acc]
          }
          _ -> acc
        }
      } else {
        acc
      }
    },
  )
}

/// The datum of the transaction's one poll. `am_i_the_winner` has already
/// required exactly one input holding a token under the proposal policy at
/// the proposal address; the same filter finds it here.
fn poll_datum(proposal_policy: PolicyId, self: Transaction) -> ProposalDatum {
  expect [poll] =
    list.filter(
      self.inputs,
      fn(i: Input) {
        has_any_nft(i.output.value, proposal_policy) && i.output.address.payment_credential == Script(
          proposal_policy,
        )
      },
    )
  expect InlineDatum(d) = poll.output.datum
  expect pd: ProposalDatum = d
  pd
}

/// RE2a: the transaction proposes exactly one market, this one, on `side`
/// (the outcome validator checks the rest: status, window, continuation),
/// and the poll is this market's poll (RE4):
/// - its options are the market's three effects in the order Yes, No, Void,
///   and this script is the one for `side`;
/// - its draft ends no earlier than the market's `resolve_after`, so voting
///   cannot close until `voting_length` after the event. (The library takes
///   ballots from the moment a draft is accepted; early ballots count, but
///   every staker still has the whole voting stage once the event is known.)
fn proposes(
  proposal_policy: PolicyId,
  outcome_policy: PolicyId,
  market_id: ByteArray,
  side: Outcome,
  own_hash: ByteArray,
  self: Transaction,
) -> Bool {
  when proposals(outcome_policy, self) is {
    [(md, outcome)] -> {
      expect PerOutcome { yes: Script(y), no: Script(n), void: Script(v) } =
        md.resolver
      let pd = poll_datum(proposal_policy, self)
      let mine =
        when side is {
          Yes -> y
          No -> n
          VoidOutcome -> v
        }
      and {
        md.market_id == market_id,
        outcome == side,
        mine == own_hash,
        pd.results == [y, n, v],
        pd.start_time + pd.timing_config.draft_length >= md.resolve_after,
      }
    }
    _ -> False
  }
}

/// The reference input holding this market's beacon at the outcome address.
/// The beacon is a one-shot NFT, so there is at most one.
fn market_input(
  inputs: List<Input>,
  outcome_policy: PolicyId,
  market_id: ByteArray,
) -> Option<Input> {
  list.find(
    inputs,
    fn(i) {
      i.output.address.payment_credential == Script(outcome_policy) && quantity_of(
        i.output.value,
        outcome_policy,
        market_id,
      ) == 1
    },
  )
}

/// RE2b: the transaction proposes no market, and this market, read as a
/// reference input, can no longer take a proposal: it has one already, or
/// its resolution window has passed. This only lets the poll close.
fn unproposable(
  outcome_policy: PolicyId,
  market_id: ByteArray,
  self: Transaction,
) -> Bool {
  when market_input(self.reference_inputs, outcome_policy, market_id) is {
    Some(input) -> {
      expect InlineDatum(d) = input.output.datum
      expect md: MarketDatum = d
      and {
        proposals(outcome_policy, self) == [],
        if md.status == Open {
          when lower(self.validity_range) is {
            Some(lo) -> lo > md.resolution_timeout
            None -> False
          }
        } else {
          True
        },
      }
    }
    None -> False
  }
}

validator resolve_effect(
  proposal_policy: PolicyId,
  outcome_policy: PolicyId,
  market_id: ByteArray,
  side: Outcome,
) {
  /// RE1: a poll is ended in this transaction and declares this script its
  /// winner (checked by the pinned proposal validator), and RE2a or RE2b.
  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    and {
      am_i_the_winner(proposal_policy, own_hash, self),
      or {
        proposes(
          proposal_policy,
          outcome_policy,
          market_id,
          side,
          own_hash,
          self,
        ),
        unproposable(outcome_policy, market_id, self),
      },
    }
  }

  /// RE3: registration only; the credential can never be deregistered.
  publish(_redeemer: Data, certificate: Certificate, _self: Transaction) {
    accept_registration(certificate)
  }

  else(_) {
    fail
  }
}
