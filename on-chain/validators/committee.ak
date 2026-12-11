//// `committee`: an M-of-N `Credential`. Authorizes whatever names
//// `Script(committee)` (Settings governance, or a resolver-as-a-service
//// committee) when at least `threshold` of the members listed in its own
//// Settings instance (S_C) sign. Separate instances use separate `nonce`s.
//// See `committee` in spec/verdict.md §5.

use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/checks.{signed_m_of_n}
use contracts_library/withdraw_zero.{accept_registration}

validator committee(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  _nonce: ByteArray,
) {
  /// CM1: M-of-N signatures from the members in S_C (a reference input).
  withdraw(_redeemer: Data, _account: Credential, self: Transaction) {
    signed_m_of_n(self, settings_policy, settings_token_name)
  }

  /// CM2: registration only; the credential can never be deregistered.
  publish(_redeemer: Data, certificate: Certificate, _self: Transaction) {
    accept_registration(certificate)
  }

  else(_) {
    fail
  }
}
