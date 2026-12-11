//// `verdict_settings` (S_M): a ContractsLibrary Settings instance whose
//// datum is a bounded `MarketConfig`. The library's reference Settings body
//// does all the work (one-shot NFT, timelocked Propose/Apply, Close); this
//// validator only supplies the CF1-CF11 predicate, so an out-of-bounds
//// configuration can never be launched, proposed or applied.
//// See `verdict_settings` in spec/verdict.md §5.

use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use contracts_library/settings/reference.{reference_mint, reference_spend}
use contracts_library/settings/types.{MintRedeemer, SettingsDatum, SpendRedeemer}
use verdict/config.{validate_market_config}
use verdict/types.{ConfigBounds} as vt

validator verdict_settings(
  seed_utxo: OutputReference,
  propose_auth: Credential,
  apply_auth: Credential,
  apply_delay: Int,
  settings_token_name: AssetName,
  bounds: ConfigBounds,
) {
  spend(
    datum: Option<SettingsDatum>,
    redeemer: SpendRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    reference_spend(
      propose_auth,
      apply_auth,
      apply_delay,
      datum,
      redeemer,
      own_ref,
      self,
      fn(d) { validate_market_config(bounds, d) },
    )
  }

  mint(redeemer: MintRedeemer, own_policy: PolicyId, self: Transaction) {
    reference_mint(
      seed_utxo,
      apply_auth,
      settings_token_name,
      redeemer,
      own_policy,
      self,
      fn(d) { validate_market_config(bounds, d) },
    )
  }

  else(_) {
    fail
  }
}
