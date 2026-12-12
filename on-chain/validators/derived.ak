//// `derived`: a resolver credential for markets that follow from other
//// markets.
////
//// `derived(outcome_policy, formula)` lets anyone propose a market's outcome
//// once the formula decides it from its legs' final results: a combo ("A
//// and B both end Yes"), a range (a combo of "above low" Yes and "above
//// high" No), or a conditional ("if A ends Yes, as B ends; otherwise Void").
//// No key, vote or oracle: the legs are read as reference inputs, each
//// authenticated as `when_verdict` authenticates a market. The market names
//// `Single(Script(derived))` as its resolver; the proposal then goes through
//// the challenge window and the guardian like any other.
////
//// See `derived` in spec/verdict.md §5.

use cardano/address.{Credential}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/withdraw_zero.{accept_registration}
use verdict/derive.{Formula, determined, leg_result, proposals, well_formed}
use verdict/phase.{lower}

validator derived(outcome_policy: PolicyId, formula: Formula) {
  /// DV4: the formula is well formed. DV1: the transaction proposes exactly
  /// one market of this deployment. DV2, DV3: the legs read by reference
  /// decide the formula, and the proposed outcome is the one it gives.
  withdraw(_redeemer: Data, _account: Credential, self: Transaction) {
    expect well_formed(formula)
    expect [(_, outcome)] = proposals(outcome_policy, self)
    let lo = lower(self.validity_range)
    determined(
      formula,
      fn(m) { leg_result(outcome_policy, self.reference_inputs, lo, m) },
    ) == Some(outcome)
  }

  /// DV5: registration only; the credential can never be deregistered.
  publish(_redeemer: Data, certificate: Certificate, _self: Transaction) {
    accept_registration(certificate)
  }

  else(_) {
    fail
  }
}
