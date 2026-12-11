//// Transaction builders for the validator-level tests in
//// `validators/tests/`. Only used by tests. Hashes, keys, the market datum
//// and the market configuration come from `verdict/fixtures`.

use aiken/interval.{Interval}
use cardano/address.{Address, Credential, Script}
use cardano/assets.{Assets, add, from_asset, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use verdict/fixtures.{
  default_config, outcome_hash, pool_hash, settings_name, settings_policy,
  tusd_policy,
}
use verdict/tokens.{no_name, yes_name}
use verdict/types.{MarketConfig, MarketDatum, PoolDatum}

/// Collateral unit of the fixture market.
pub const unit: Int = 1_000_000

/// Lovelace carried by every mock script UTxO.
pub const min_ada: Int = 2_000_000

pub fn oref(tx: ByteArray, ix: Int) -> OutputReference {
  OutputReference { transaction_id: tx, output_index: ix }
}

pub const tx_a: ByteArray =
  #"a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0"

pub const tx_b: ByteArray =
  #"b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0"

pub const tx_c: ByteArray =
  #"c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0"

/// A policy id that is not the outcome, pool, settings or collateral policy.
pub const lookalike_policy: ByteArray =
  #"0000000000000000000000000000000000000000000000000000000e"

pub const junk_policy: ByteArray =
  #"9999999999999999999999999999999999999999999999999999999f"

pub const attacker_key: ByteArray =
  #"abababababababababababababababababababababababababababab"

pub fn outcome_addr() -> Address {
  address.from_script(outcome_hash)
}

pub fn pool_addr() -> Address {
  address.from_script(pool_hash)
}

pub fn pool_cred() -> Credential {
  Script(pool_hash)
}

// ------------------------------------------------------------------ values

pub fn tusd_value(q: Int) -> Assets {
  if q == 0 {
    from_lovelace(min_ada)
  } else {
    from_lovelace(min_ada) |> add(tusd_policy, "tUSD", q)
  }
}

pub fn beacon_value(m: ByteArray) -> Assets {
  from_lovelace(min_ada) |> add(outcome_hash, m, 1)
}

/// Mint (or burn, when negative) `y` YES and `n` NO of market `m`.
pub fn positions(m: ByteArray, y: Int, n: Int) -> Assets {
  let v =
    if y == 0 {
      assets.zero
    } else {
      from_asset(pool_hash, yes_name(m), y)
    }
  if n == 0 {
    v
  } else {
    add(v, pool_hash, no_name(m), n)
  }
}

// ------------------------------------------------------------------ datums

/// The pool snapshot of a market datum, written out field by field so the
/// tests do not depend on `pool.canonical`.
pub fn snapshot(md: MarketDatum) -> PoolDatum {
  PoolDatum {
    market_id: md.market_id,
    collateral: md.collateral,
    claim_deadline: md.claim_deadline,
    fee_address: md.fee_address,
    creator: md.creator,
    creator_share_bps: md.creator_share_bps,
  }
}

pub fn inline(d: Data) -> transaction.Datum {
  InlineDatum(d)
}

// ------------------------------------------------------------------ outputs

pub fn output(addr: Address, value: Assets, datum: Data) -> Output {
  Output { address: addr, value, datum: InlineDatum(datum), reference_script: None }
}

pub fn plain_output(addr: Address, value: Assets) -> Output {
  Output { address: addr, value, datum: NoDatum, reference_script: None }
}

/// A clean pool output holding `q` collateral for market `md`.
pub fn pool_output(md: MarketDatum, q: Int) -> Output {
  output(pool_addr(), tusd_value(q), snapshot(md))
}

/// A market UTxO at the outcome address holding exactly the beacon.
pub fn market_output(md: MarketDatum) -> Output {
  output(outcome_addr(), beacon_value(md.market_id), md)
}

// ------------------------------------------------------------------ inputs

pub fn input(r: OutputReference, o: Output) -> Input {
  Input { output_reference: r, output: o }
}

/// A pool input for market `md` holding `q` collateral.
pub fn pool_input(ix: Int, md: MarketDatum, q: Int) -> Input {
  input(oref(tx_a, ix), pool_output(md, q))
}

/// The market UTxO as a reference input.
pub fn market_ref(md: MarketDatum) -> Input {
  input(oref(tx_b, 0), market_output(md))
}

/// The market UTxO as a spent input.
pub fn market_input(md: MarketDatum) -> Input {
  input(oref(tx_b, 0), market_output(md))
}

/// A wallet input at a key address.
pub fn wallet_input(r: OutputReference, key: ByteArray) -> Input {
  input(r, plain_output(fixtures.key_addr(key), from_lovelace(50_000_000)))
}

/// The verdict Settings UTxO, carrying `cfg` as `current`, under `policy`.
pub fn settings_ref_under(policy: ByteArray, cfg: MarketConfig) -> Input {
  let current: Data = cfg
  input(
    oref(tx_c, 0),
    output(
      address.from_script(policy),
      from_lovelace(min_ada) |> add(policy, settings_name, 1),
      SettingsDatum { current, next: None, next_apply: None },
    ),
  )
}

pub fn settings_ref(cfg: MarketConfig) -> Input {
  settings_ref_under(settings_policy, cfg)
}

pub fn default_settings_ref() -> Input {
  settings_ref(default_config())
}

// ------------------------------------------------------------- transactions

pub fn withdraw_pool() -> Pairs<Credential, Int> {
  [Pair(pool_cred(), 0)]
}

/// A transaction that runs the pool accountant.
pub fn pool_tx(
  inputs: List<Input>,
  reference_inputs: List<Input>,
  outputs: List<Output>,
  mint: Assets,
  range: Interval,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: inputs,
    reference_inputs: reference_inputs,
    outputs: outputs,
    mint: mint,
    withdrawals: withdraw_pool(),
    validity_range: range,
  }
}
