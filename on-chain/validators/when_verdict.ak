//// `when_verdict`: a market's result as a credential.
////
//// `when_verdict(outcome_policy, market_id, side, then)` authorizes exactly
//// when market `market_id` has resolved `side` (final, by Verdict's own
//// rules) and `then` authorizes too. Name it wherever a contract takes a
//// `Credential`. For example, as the beneficiary of a ContractsLibrary linear
//// vesting, a grant vests to `then` only if a milestone market resolves Yes;
//// whatever never vests goes back to the locker after the recovery time.
////
//// It holds nothing and changes nothing: it reads the market as a reference
//// input. A result can be proven while the market exists, which is until its
//// creator retires it after the claim deadline. A timed-out market has no
//// result here. See `when_verdict` in spec/verdict.md §5.

use aiken/collection/list
use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId, quantity_of}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Transaction}
use contracts_library/authorization.{is_authorized}
use contracts_library/withdraw_zero.{accept_registration}
use verdict/phase.{effective, lower}
use verdict/types.{Final, MarketDatum, Outcome}

validator when_verdict(
  outcome_policy: PolicyId,
  market_id: ByteArray,
  side: Outcome,
  then: Credential,
) {
  /// WV1: the market's UTxO, read as a reference input, holds its beacon at
  /// the outcome address. WV2: its effective resolution at the transaction's
  /// lower bound is Final(side). WV3: `then` authorizes.
  withdraw(_redeemer: Data, _me: Credential, self: Transaction) {
    expect Some(market) =
      list.find(
        self.reference_inputs,
        fn(i) {
          i.output.address.payment_credential == Script(outcome_policy) && quantity_of(
            i.output.value,
            outcome_policy,
            market_id,
          ) == 1
        },
      )
    expect InlineDatum(raw) = market.output.datum
    expect md: MarketDatum = raw
    and {
      md.market_id == market_id,
      effective(md.status, md.resolution_timeout, lower(self.validity_range)) == Final(
        side,
      ),
      is_authorized(then, self.extra_signatories, self.withdrawals),
    }
  }

  /// WV4: registration only; the credential can never be deregistered.
  publish(_redeemer: Data, certificate: Certificate, _self: Transaction) {
    accept_registration(certificate)
  }

  else(_) {
    fail
  }
}
