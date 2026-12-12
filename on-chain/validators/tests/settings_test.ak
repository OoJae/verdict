//// Validator-level tests for `verdict_settings` (S_M), `committee` and
//// `test_usd` (spec/verdict.md §3 and §5) as paired must-reject cases. Each
//// case is a base transaction the handler accepts plus a mutation it rejects,
//// either by returning False (`!..`) or by failing an `expect` (a `fail` test).
////
//// The S_M instance under test has propose auth key_a, apply auth key_b, an
//// apply delay of 100 and the fixture bounds (floors 10 / 30 / 10).

use aiken/interval
use cardano/address.{Script, VerificationKey}
use cardano/assets.{add, from_asset, from_lovelace}
use cardano/certificate.{RegisterCredential, UnregisterCredential}
use cardano/transaction.{Output, OutputReference, Transaction, placeholder}
use committee
use contracts_library/settings/types.{Apply, Mint, Propose, SettingsDatum} as settings_types
use contracts_library/smart_wallet/types.{WalletConfig} as wallet_types
use test_usd
use verdict/fixtures.{bounds, default_config, key_a, key_b, key_c, settings_name}
use verdict/types.{MarketConfig} as vt
use verdict/vtest.{attacker_key, min_ada, oref, output, tx_a, tx_c, wallet_input}
use verdict_settings

// ======================================================= verdict_settings

const sm_hash: ByteArray =
  #"5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e"

const apply_delay: Int = 100

fn seed() -> OutputReference {
  oref(tx_c, 3)
}

fn sm_mint(r, tx: Transaction) -> Bool {
  verdict_settings.verdict_settings.mint(
    seed(),
    VerificationKey(key_a),
    VerificationKey(key_b),
    apply_delay,
    settings_name,
    bounds(),
    r,
    sm_hash,
    tx,
  )
}

fn sm_spend(d: SettingsDatum, r, tx: Transaction) -> Bool {
  verdict_settings.verdict_settings.spend(
    seed(),
    VerificationKey(key_a),
    VerificationKey(key_b),
    apply_delay,
    settings_name,
    bounds(),
    Some(d),
    r,
    oref(tx_a, 0),
    tx,
  )
}

fn sm_output(d: SettingsDatum) -> Output {
  output(
    address.from_script(sm_hash),
    from_lovelace(min_ada) |> add(sm_hash, settings_name, 1),
    d,
  )
}

fn settled(cfg: MarketConfig) -> SettingsDatum {
  let current: Data = cfg
  SettingsDatum { current, next: None, next_apply: None }
}

fn pending(cfg: MarketConfig, next: MarketConfig, at: Int) -> SettingsDatum {
  let current: Data = cfg
  let next: Data = next
  SettingsDatum { current, next: Some(next), next_apply: Some(at) }
}

/// A config the committee may propose: a longer challenge window.
fn widened() -> MarketConfig {
  MarketConfig { ..default_config(), challenge_window: 200 }
}

// ----------------------------------------------------- launch (CF1-CF11)

fn launch_tx(cfg: MarketConfig, signers: List<ByteArray>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [wallet_input(seed(), key_b)],
    outputs: [sm_output(settled(cfg))],
    mint: from_asset(sm_hash, settings_name, 1),
    extra_signatories: signers,
  }
}

test settings_launch_in_bounds() {
  sm_mint(Mint { out_ix: 0 }, launch_tx(default_config(), [key_b]))
}

test settings_launch_out_of_bounds_rejected() {
  let cfg = MarketConfig { ..default_config(), mint_fee_bps: 201 }
  !sm_mint(Mint { out_ix: 0 }, launch_tx(cfg, [key_b]))
}

test settings_launch_by_propose_auth_rejected() {
  !sm_mint(Mint { out_ix: 0 }, launch_tx(default_config(), [key_a]))
}

// ----------------------------------------------------------------- Propose

fn propose_tx(next: MarketConfig, at: Int, signers: List<ByteArray>) -> Transaction {
  let cfg = default_config()
  Transaction {
    ..placeholder,
    inputs: [vtest.input(oref(tx_a, 0), sm_output(settled(cfg)))],
    outputs: [sm_output(pending(cfg, next, at))],
    validity_range: interval.between(1_000, 1_500),
    extra_signatories: signers,
  }
}

fn propose(tx: Transaction) -> Bool {
  sm_spend(settled(default_config()), Propose { out_ix: 0 }, tx)
}

test settings_propose_in_bounds() {
  propose(propose_tx(widened(), 1_500 + apply_delay, [key_a]))
}

test settings_propose_out_of_bounds_rejected() {
  let next = MarketConfig { ..default_config(), creator_share_bps: 5_001 }
  !propose(propose_tx(next, 1_500 + apply_delay, [key_a]))
}

test settings_propose_inside_apply_delay_rejected() {
  !propose(propose_tx(widened(), 1_500 + apply_delay - 1, [key_a]))
}

test settings_propose_by_apply_auth_rejected() {
  !propose(propose_tx(widened(), 1_500 + apply_delay, [key_b]))
}

// ------------------------------------------------------------------- Apply

fn apply_tx(signers: List<ByteArray>) -> Transaction {
  let cfg = default_config()
  Transaction {
    ..placeholder,
    inputs: [
      vtest.input(oref(tx_a, 0), sm_output(pending(cfg, widened(), 1_600))),
    ],
    outputs: [sm_output(settled(widened()))],
    validity_range: interval.after(1_600),
    extra_signatories: signers,
  }
}

fn apply(tx: Transaction) -> Bool {
  sm_spend(pending(default_config(), widened(), 1_600), Apply { out_ix: 0 }, tx)
}

test settings_apply_after_delay() {
  apply(apply_tx([key_b]))
}

test settings_apply_by_propose_auth_rejected() {
  !apply(apply_tx([key_a]))
}

// ================================================================ committee

const sc_policy: ByteArray =
  #"5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c"

const committee_hash: ByteArray =
  #"c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0"

/// S_C lists key_a, key_b and key_c with threshold 2.
fn sc_ref() {
  let current: Data = WalletConfig { members: [key_a, key_b, key_c], threshold: 2 }
  vtest.input(
    oref(tx_c, 1),
    output(
      address.from_script(sc_policy),
      from_lovelace(min_ada) |> add(sc_policy, settings_name, 1),
      SettingsDatum { current, next: None, next_apply: None },
    ),
  )
}

fn committee_withdraw(signers: List<ByteArray>) -> Bool {
  committee.committee.withdraw(
    sc_policy,
    settings_name,
    #"00",
    "",
    Script(committee_hash),
    Transaction {
      ..placeholder,
      reference_inputs: [sc_ref()],
      withdrawals: [Pair(Script(committee_hash), 0)],
      extra_signatories: signers,
    },
  )
}

test committee_two_of_three() {
  committee_withdraw([key_a, key_c])
}

test committee_one_of_three_rejected() {
  !committee_withdraw([key_a, attacker_key])
}

fn committee_publish(c) -> Bool {
  committee.committee.publish(sc_policy, settings_name, #"00", "", c, placeholder)
}

test committee_register() {
  committee_publish(RegisterCredential { credential: Script(committee_hash), deposit: Never })
}

test committee_deregister_rejected() {
  !committee_publish(
    UnregisterCredential { credential: Script(committee_hash), refund: Never },
  )
}

// ================================================================= test_usd

const tusd_hash: ByteArray =
  #"7777777777777777777777777777777777777777777777777777777f"

fn tusd_mint(mint) -> Bool {
  test_usd.test_usd.mint(
    1_000,
    "",
    tusd_hash,
    Transaction { ..placeholder, mint: mint },
  )
}

test test_usd_mint_up_to_max() {
  tusd_mint(from_asset(tusd_hash, "tUSD", 1_000))
}

test test_usd_mint_above_max_rejected() {
  !tusd_mint(from_asset(tusd_hash, "tUSD", 1_001))
}

test test_usd_burn_any_amount() {
  tusd_mint(from_asset(tusd_hash, "tUSD", -50_000))
}

test test_usd_other_name_rejected() {
  !tusd_mint(from_asset(tusd_hash, "tUSDx", 1))
}

test test_usd_second_name_rejected() fail {
  tusd_mint(from_asset(tusd_hash, "tUSD", 1) |> add(tusd_hash, "tUSDx", 1))
}
