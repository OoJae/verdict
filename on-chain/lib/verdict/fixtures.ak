//// Shared test fixtures: a well-formed market, addresses and credentials.
//// Only used by tests.

use cardano/address.{Address, Script, VerificationKey}
use verdict/types.{
  AssetClass, ConfigBounds, MarketConfig, MarketDatum, Open, Single, Status,
}

pub const key_a: ByteArray =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

pub const key_b: ByteArray =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

pub const key_c: ByteArray =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

pub const guardian_hash: ByteArray =
  #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

pub const outcome_hash: ByteArray =
  #"0000000000000000000000000000000000000000000000000000000f"

pub const pool_hash: ByteArray =
  #"000000000000000000000000000000000000000000000000000000ee"

pub const settings_policy: ByteArray =
  #"5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e"

pub const settings_name: ByteArray = "settings"

pub const tusd_policy: ByteArray =
  #"7777777777777777777777777777777777777777777777777777777f"

pub const market_id: ByteArray =
  #"0102030405060708091011121314151617181920212223242526272829303132"

pub fn tusd() -> AssetClass {
  AssetClass { policy: tusd_policy, name: "tUSD" }
}

pub fn key_addr(h: ByteArray) -> Address {
  Address { payment_credential: VerificationKey(h), stake_credential: None }
}

/// Times (POSIX ms): cutoff 1_000, resolve_after 1_000, timeout 2_000,
/// challenge window 100, claim deadline 5_000.
pub fn market(status: Status) -> MarketDatum {
  MarketDatum {
    market_id,
    question_hash: #"1111111111111111111111111111111111111111111111111111111111111111",
    collateral: tusd(),
    unit: 1_000_000,
    cutoff: 1_000,
    resolve_after: 1_000,
    resolution_timeout: 2_000,
    challenge_window: 100,
    claim_deadline: 5_000,
    resolver: Single { credential: VerificationKey(key_a) },
    guardian: Script(guardian_hash),
    mint_fee_bps: 50,
    creator_share_bps: 3_000,
    fee_address: key_addr(key_b),
    creator: key_addr(key_c),
    status,
  }
}

pub fn open_market() -> MarketDatum {
  market(Open)
}

pub fn bounds() -> ConfigBounds {
  ConfigBounds { floor_challenge: 10, floor_claim: 30, floor_window: 10 }
}

pub fn default_config() -> MarketConfig {
  MarketConfig {
    paused: False,
    fee_address: key_addr(key_b),
    guardian: Script(guardian_hash),
    allowed_collateral: [tusd()],
    min_unit: 2,
    creation_fee_lovelace: 2_000_000,
    mint_fee_bps: 50,
    creator_share_bps: 3_000,
    challenge_window: 100,
    min_trading_window: 10,
    min_resolution_window: 10,
    min_claim_window: 30,
  }
}
