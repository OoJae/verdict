//// Bounds on the governed market configuration (CF1-CF11). Checked at Launch,
//// Propose and Apply of the verdict Settings instance, so an out-of-bounds
//// configuration can never be stored. See `verdict_settings` in spec/verdict.md §5.

use aiken/builtin
use aiken/collection/list
use cardano/address.{VerificationKey}
use verdict/tokens.{wf_addr, wf_cred}
use verdict/types.{AssetClass, ConfigBounds, MarketConfig}

pub const day_ms: Int = 86_400_000

pub const max_collateral_assets: Int = 8

pub const max_unit: Int = 1_000_000_000_000

pub const max_creation_fee: Int = 100_000_000

pub const max_mint_fee_bps: Int = 200

pub const max_creator_share_bps: Int = 5_000

fn collateral_ok(c: AssetClass) -> Bool {
  builtin.length_of_bytearray(c.policy) == 28 && builtin.length_of_bytearray(
    c.name,
  ) <= 32
}

fn unique(xs: List<AssetClass>) -> Bool {
  when xs is {
    [] -> True
    [x, ..rest] -> !list.has(rest, x) && unique(rest)
  }
}

fn within(x: Int, lo: Int, hi: Int) -> Bool {
  lo <= x && x <= hi
}

/// Validate a decoded configuration against deployment bounds.
pub fn config_ok(bounds: ConfigBounds, cfg: MarketConfig) -> Bool {
  let n = list.length(cfg.allowed_collateral)
  and {
    // CF2: a short, unique, ADA-free list of well-formed asset classes.
    n > 0,
    n <= max_collateral_assets,
    unique(cfg.allowed_collateral),
    list.all(cfg.allowed_collateral, collateral_ok),
    // CF3: positive, bounded, even unit (Void pays exactly unit / 2).
    cfg.min_unit > 0,
    cfg.min_unit <= max_unit,
    cfg.min_unit % 2 == 0,
    // CF4-CF6: fee bounds.
    within(cfg.creation_fee_lovelace, 0, max_creation_fee),
    within(cfg.mint_fee_bps, 0, max_mint_fee_bps),
    within(cfg.creator_share_bps, 0, max_creator_share_bps),
    // CF7-CF9: window floors fixed at deployment, and sane ceilings.
    within(cfg.challenge_window, bounds.floor_challenge, 7 * day_ms),
    within(cfg.min_claim_window, bounds.floor_claim, 365 * day_ms),
    within(cfg.min_trading_window, bounds.floor_window, 365 * day_ms),
    within(cfg.min_resolution_window, bounds.floor_window, 365 * day_ms),
    // CF10: a well-formed key fee address (v1).
    wf_addr(cfg.fee_address),
    when cfg.fee_address.payment_credential is {
      VerificationKey(_) -> True
      _ -> False
    },
    // CF11: a well-formed guardian credential.
    wf_cred(cfg.guardian),
  }
}

/// CF1-CF11 on raw Settings data. A value of the wrong shape fails.
pub fn validate_market_config(bounds: ConfigBounds, d: Data) -> Bool {
  expect cfg: MarketConfig = d
  config_ok(bounds, cfg)
}
