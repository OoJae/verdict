//// `resolve_effect`: lets a ContractsLibrary DAO poll resolve one market.
////
//// A DAO-resolved market names three instances as its resolver,
//// `PerOutcome { yes, no, void }`, one per `side`, each parameterized with
//// the market id. A poll lists the three hashes as its `results`. The
//// proposal validator runs the winning option's script as a withdraw-0 in
//// the transaction that ends the poll, and this script lets that run
//// authorize exactly one thing: proposing its own `side` on its own market.
//// See "resolve_effect" in spec/verdict.md.

use aiken/collection/list
use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId, quantity_of}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Input, Transaction}
use contracts_library/dao/proposal/effect.{am_i_the_winner}
use contracts_library/dao/utils.{spend_redeemer}
use contracts_library/withdraw_zero.{accept_registration}
use verdict/phase.{lower}
use verdict/types.{MarketDatum, Open, Outcome, OutcomeSpend, ProposeResolution}

/// The input or reference input holding this market's beacon at the outcome
/// address. The beacon is a one-shot NFT, so there is at most one.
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

/// RE2a: the market is spent in this transaction with
/// `ProposeResolution { side }`. The outcome validator checks the rest
/// (status, window, continuation).
fn proposes(
  outcome_policy: PolicyId,
  market_id: ByteArray,
  side: Outcome,
  self: Transaction,
) -> Bool {
  when market_input(self.inputs, outcome_policy, market_id) is {
    Some(input) -> {
      expect r: OutcomeSpend = spend_redeemer(self, input.output_reference)
      when r is {
        ProposeResolution { outcome, .. } -> outcome == side
        _ -> False
      }
    }
    None -> False
  }
}

/// RE2b: the market, read as a reference input, can no longer take a
/// proposal: it has one already, or its resolution window has passed. This
/// only lets the poll close; no market can be changed by it.
fn unproposable(
  outcome_policy: PolicyId,
  market_id: ByteArray,
  self: Transaction,
) -> Bool {
  when market_input(self.reference_inputs, outcome_policy, market_id) is {
    Some(input) -> {
      expect InlineDatum(d) = input.output.datum
      expect md: MarketDatum = d
      if md.status == Open {
        when lower(self.validity_range) is {
          Some(lo) -> lo > md.resolution_timeout
          None -> False
        }
      } else {
        True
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
        proposes(outcome_policy, market_id, side, self),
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
