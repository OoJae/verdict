//// `bls_attestor`: a resolver credential held by a group of attestors.
////
//// The group holds Shamir shares of one BLS12-381 key. To resolve a market,
//// any t of its n attestors sign the market's outcome; their partial
//// signatures combine off-chain into one signature under the group's key.
//// The market names `Single(Script(bls_attestor))` as its resolver, and the
//// transaction that proposes the outcome runs this script as a withdraw-0
//// with the signature as its redeemer. One instance serves every market the
//// group resolves: the signature names the market and the outcome.
////
//// See `bls_attestor` in spec/verdict.md §5.

use aiken/collection/list
use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId, quantity_of}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Transaction}
use contracts_library/dao/utils.{spend_redeemer}
use contracts_library/withdraw_zero.{accept_registration}
use verdict/attest
use verdict/types.{MarketDatum, Outcome, OutcomeSpend, ProposeResolution}

/// The markets this transaction proposes: every input at the outcome
/// address spent with `ProposeResolution`, as `(market_id, outcome)`. A
/// market is known by its beacon, so its datum's id is checked against it.
fn proposals(
  outcome_policy: PolicyId,
  self: Transaction,
) -> List<(ByteArray, Outcome)> {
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
            [(md.market_id, outcome), ..acc]
          }
          _ -> acc
        }
      } else {
        acc
      }
    },
  )
}

validator bls_attestor(
  outcome_policy: PolicyId,
  group_key: ByteArray,
  network_tag: ByteArray,
) {
  /// BA1: the transaction proposes exactly one market. BA2: the redeemer is
  /// the group's signature over that market's id and proposed outcome.
  withdraw(signature: ByteArray, _account: Credential, self: Transaction) {
    expect [(market_id, outcome)] = proposals(outcome_policy, self)
    attest.verify(
      group_key,
      attest.message(network_tag, outcome_policy, market_id, outcome),
      signature,
    )
  }

  /// BA3: registration only; the credential can never be deregistered.
  publish(_redeemer: Data, certificate: Certificate, _self: Transaction) {
    accept_registration(certificate)
  }

  else(_) {
    fail
  }
}
