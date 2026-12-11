//// Review of 2026-12-11: proof tests. Kept outside on-chain/ so `aiken check`
//// does not compile them; reports/review/2026-12-11.md says how to run them.
////
//// Kernel (outcome, pool, accountant). Each test's name says what the
//// reviewed code does; a passing test is the evidence.

use aiken/interval
use aiken/primitive/bytearray
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{add, from_asset, from_lovelace}
use cardano/transaction.{Output, OutputReference, Transaction, placeholder}
use contracts_library/dao/utils.{token_name_from_ref}
use outcome
use pool
use verdict/fixtures.{
  default_config, guardian_hash, key_a, key_addr, key_b, key_c, market,
  market_id, open_market, outcome_hash, pool_hash, settings_name,
  settings_policy, tusd_policy,
}
use verdict/tokens.{no_name, yes_name}
use verdict/types.{
  Account, Arbitrate, CreateMarket, CreationFee, Creator, Decided, Disputed,
  MarketDatum, No, OutcomeMint, OutcomeSpend, PoolDatum, Proposed, Protocol,
  SweepTag, Veto, VoidOutcome, Yes,
}
use verdict/vtest.{
  attacker_key, default_settings_ref, market_input, market_output, market_ref,
  min_ada, oref, output, plain_output, pool_addr, pool_input, pool_output,
  pool_tx, positions, settings_ref, snapshot, tusd_value, tx_a, tx_c, unit,
  wallet_input,
}

const fee1: Int = 5_000

fn run_m(m: ByteArray, tx: Transaction) -> Bool {
  pool.pool.withdraw(
    outcome_hash,
    settings_policy,
    settings_name,
    Account { markets: [m] },
    Script(pool_hash),
    tx,
  )
}

fn run(tx: Transaction) -> Bool {
  run_m(market_id, tx)
}

/// A pool UTxO for `md` with `ada` lovelace and `q` collateral.
fn fat_pool(ix: Int, md: MarketDatum, ada: Int, q: Int) {
  vtest.input(
    oref(tx_a, ix),
    output(
      pool_addr(),
      from_lovelace(ada) |> add(tusd_policy, "tUSD", q),
      snapshot(md),
    ),
  )
}

fn thin_pool_out(md: MarketDatum, ada: Int, q: Int) -> Output {
  output(
    pool_addr(),
    from_lovelace(ada) |> add(tusd_policy, "tUSD", q),
    snapshot(md),
  )
}

// ================================================================ R1
// Pool lovelace is outside the equation: any accountant shape lets the
// builder keep the lovelace of the pools it spends.

test r1_merge_keeps_two_pools_lovelace_minus_one_output() {
  // Two pools of 20 ADA each, merged into one 1.5 ADA pool: the merger
  // pockets 38.5 ADA without touching collateral or positions.
  let md = open_market()
  run(
    pool_tx(
      [fat_pool(0, md, 20_000_000, unit), fat_pool(1, md, 20_000_000, unit)],
      [market_ref(md)],
      [thin_pool_out(md, 1_500_000, 2 * unit)],
      assets.zero,
      interval.between(0, 900),
    ),
  )
}

test r1_merge_with_own_empty_canonical_pool() {
  // The attacker plants an empty canonical pool (2 ADA, no collateral) by a
  // plain payment, then merges it with one honest pool to harvest that
  // pool's lovelace: net gain = honest pool lovelace - output min-ADA.
  let md = open_market()
  let planted =
    vtest.input(oref(tx_a, 9), output(pool_addr(), from_lovelace(2_000_000), snapshot(md)))
  run(
    pool_tx(
      [fat_pool(0, md, 2_000_000, 7 * unit), planted],
      [market_ref(md)],
      [thin_pool_out(md, 1_200_000, 7 * unit)],
      assets.zero,
      interval.between(0, 900),
    ),
  )
}

test r1_mint_tops_up_while_taking_pool_lovelace() {
  // A minter spends an existing 20 ADA pool, adds the set + fee, and
  // re-creates it with 1.5 ADA: the 18.5 ADA difference is theirs.
  let md = open_market()
  run(
    pool_tx(
      [fat_pool(0, md, 20_000_000, 4 * unit)],
      [market_ref(md), default_settings_ref()],
      [thin_pool_out(md, 1_500_000, 5 * unit + fee1)],
      positions(market_id, 1, 1),
      interval.between(0, 900),
    ),
  )
}

// ================================================================ R2
// Position names keep only m[0..31]; the redeemer's market id is not
// length-checked. A 31-byte prefix m' aliases m's YES/NO names.

fn m_prefix() -> ByteArray {
  bytearray.take(market_id, 31)
}

test r2_prefix_id_aliases_real_names() {
  yes_name(m_prefix()) == yes_name(market_id) && no_name(m_prefix()) == no_name(
    market_id,
  )
}

test r2_prefix_id_sweep_of_planted_pool_burns_real_positions() {
  // Planted pool datum: market_id m', claim_deadline 0, attacker addresses.
  // SWEEP for m' runs with burns of the REAL market's positions, before
  // the real market's cutoff. Accepted (burns only: no value gained).
  let planted: PoolDatum =
    PoolDatum {
      ..snapshot(open_market()),
      market_id: m_prefix(),
      claim_deadline: 0,
      creator_share_bps: 0,
      fee_address: key_addr(attacker_key),
    }
  let p = vtest.input(oref(tx_a, 5), output(pool_addr(), tusd_value(0), planted))
  run_m(
    m_prefix(),
    pool_tx([p], [], [], positions(market_id, -1, -1), interval.between(10, 20)),
  )
}

test r2_prefix_id_cannot_mint_real_positions() fail {
  // ACCOUNT mode for m' needs a beacon named m', which cannot exist.
  let md = open_market()
  run_m(
    m_prefix(),
    pool_tx(
      [],
      [market_ref(md), default_settings_ref()],
      [pool_output(md, unit + fee1)],
      positions(market_id, 1, 1),
      interval.between(0, 900),
    ),
  )
}

// ================================================================ R3
// Creation terms have floors but no ceilings.

fn seed() -> OutputReference {
  oref(tx_c, 7)
}

fn new_id() -> ByteArray {
  token_name_from_ref(seed())
}

fn create_with(md: MarketDatum) -> Bool {
  let tx =
    Transaction {
      ..placeholder,
      inputs: [wallet_input(seed(), key_c)],
      reference_inputs: [settings_ref(default_config())],
      outputs: [
        market_output(md),
        output(key_addr(key_b), from_lovelace(2_000_000), CreationFee { market_id: new_id() }),
      ],
      mint: from_asset(outcome_hash, new_id(), 1),
      validity_range: interval.between(0, 900),
      extra_signatories: [key_a],
    }
  outcome.outcome.mint(
    settings_policy,
    settings_name,
    CreateMarket { seed: seed(), out_ix: 0 },
    outcome_hash,
    tx,
  )
}

test r3_create_market_with_claim_deadline_in_year_10000() {
  // ~2.5e14 ms is year ~9900. Mint fees paid into this market can only be
  // swept to the protocol after then, and the creator can only retire then.
  create_with(
    MarketDatum {
      ..open_market(),
      market_id: new_id(),
      claim_deadline: 250_000_000_000_000,
    },
  )
}

test r3_create_market_with_resolution_a_century_out() {
  // Unpaired positions cannot exit before the century-out timeout.
  let century = 3_155_760_000_000
  create_with(
    MarketDatum {
      ..open_market(),
      market_id: new_id(),
      resolve_after: century,
      resolution_timeout: century + 1_000,
      claim_deadline: century + 10_000,
    },
  )
}

// ================================================================ R4
// The guardian alone can overturn any proposal: Veto then Arbitrate,
// with no resolver involvement.

fn run_spend(md: MarketDatum, r: OutcomeSpend, tx: Transaction) -> Bool {
  outcome.outcome.spend(
    settings_policy,
    settings_name,
    Some(md),
    r,
    oref(vtest.tx_b, 0),
    tx,
  )
}

fn g_tx(md: MarketDatum, next: MarketDatum, lo: Int, hi: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [market_input(md)],
    outputs: [market_output(next)],
    validity_range: interval.between(lo, hi),
    withdrawals: [Pair(Script(guardian_hash), 0)],
  }
}

test r4_guardian_alone_flips_a_correct_proposal() {
  let proposed = market(Proposed { outcome: Yes, finalize_after: 1_600 })
  let disputed = market(Disputed { proposed: Yes, decide_by: 1_300 })
  let decided = market(Decided { outcome: No })
  and {
    run_spend(proposed, Veto { out_ix: 0 }, g_tx(proposed, disputed, 1_150, 1_200)),
    run_spend(
      disputed,
      Arbitrate { outcome: No, out_ix: 0 },
      g_tx(disputed, decided, 1_210, 1_250),
    ),
  }
}

// ================================================================ controls
// Attacks the code blocks (fail tests prove an expect fails; `!` tests
// prove a False result).

test c_two_markets_burn_in_one_tx_rejected() fail {
  // W3: burning another market's names under the pool policy.
  let md = open_market()
  let other = #"ff02030405060708091011121314151617181920212223242526272829303132"
  run(
    pool_tx(
      [pool_input(0, md, 3 * unit)],
      [market_ref(md)],
      [pool_output(md, 2 * unit)],
      positions(market_id, -1, -1) |> add(pool_hash, yes_name(other), -1),
      interval.before(900),
    ),
  )
}

test c_sweep_creator_and_protocol_share_one_output_rejected() {
  // fee_address == creator: one output tagged Protocol cannot also count
  // as the creator's.
  let md = MarketDatum { ..open_market(), creator: key_addr(key_b) }
  let tag: Data = SweepTag { market_id, role: Protocol }
  !run(
    pool_tx(
      [pool_input(0, md, 10 * unit)],
      [],
      [output(key_addr(key_b), tusd_value(10 * unit), tag)],
      assets.zero,
      interval.after(5_001),
    ),
  )
}

test c_sweep_pays_staked_variant_of_creator_rejected() {
  let md = open_market()
  let tp: Data = SweepTag { market_id, role: Protocol }
  let tc: Data = SweepTag { market_id, role: Creator }
  let staked =
    Address {
      payment_credential: VerificationKey(key_c),
      stake_credential: Some(Inline(VerificationKey(attacker_key))),
    }
  !run(
    pool_tx(
      [pool_input(0, md, 10 * unit)],
      [],
      [
        output(md.fee_address, tusd_value(7 * unit), tp),
        output(staked, tusd_value(3 * unit), tc),
      ],
      assets.zero,
      interval.after(5_001),
    ),
  )
}

test c_redeem_void_half_exact_and_one_less_rejected() {
  let md = market(Disputed { proposed: Yes, decide_by: 1_700 })
  let tx =
    fn(q) {
      pool_tx(
        [pool_input(0, md, 3 * unit)],
        [market_ref(md)],
        [pool_output(md, q)],
        positions(market_id, -1, 0),
        interval.between(1_700, 1_800),
      )
    }
  run(tx(3 * unit - unit / 2)) && !run(tx(3 * unit - unit / 2 - 1)) && !run(
    Transaction { ..tx(3 * unit - unit / 2), validity_range: interval.between(1_699, 1_800) },
  )
}

test c_mint_into_staked_pool_address_rejected() fail {
  // Collateral sent anywhere but the exact pool address is not counted
  // and an output at the pool payment credential must be clean.
  let md = open_market()
  let staked =
    Address {
      payment_credential: Script(pool_hash),
      stake_credential: Some(Inline(Script(outcome_hash))),
    }
  run(
    pool_tx(
      [],
      [market_ref(md), default_settings_ref()],
      [Output { ..pool_output(md, unit + fee1), address: staked }],
      positions(market_id, 1, 1),
      interval.between(0, 900),
    ),
  )
}

test c_mint_paid_to_plain_address_rejected() {
  // No pool output: delta 0 < unit + fee.
  let md = open_market()
  !run(
    pool_tx(
      [],
      [market_ref(md), default_settings_ref()],
      [plain_output(key_addr(attacker_key), tusd_value(unit + fee1))],
      positions(market_id, 1, 1),
      interval.between(0, 900),
    ),
  )
}

test c_redeem_decided_yes_without_lower_bound() {
  // Decided is final whatever the time: no lower bound needed.
  let md = market(Decided { outcome: Yes })
  run(
    pool_tx(
      [pool_input(0, md, 3 * unit)],
      [market_ref(md)],
      [pool_output(md, 2 * unit)],
      positions(market_id, -1, 0),
      interval.before(4_000),
    ),
  )
}

test c_mixed_burn_yes_win_pays_y_units_only() {
  // Burn 3 YES + 1 NO after Yes: owed 3u, not 4u.
  let md = market(Decided { outcome: Yes })
  let tx =
    fn(q) {
      pool_tx(
        [pool_input(0, md, 5 * unit)],
        [market_ref(md)],
        [pool_output(md, q)],
        positions(market_id, -3, -1),
        interval.before(4_000),
      )
    }
  run(tx(2 * unit)) && !run(tx(2 * unit - 1))
}

test c_veto_after_window_then_arbitrate_impossible() {
  // hi == f is rejected (VT1), so a final Proposed market cannot be vetoed.
  let proposed = market(Proposed { outcome: Yes, finalize_after: 1_600 })
  let disputed = market(Disputed { proposed: Yes, decide_by: 1_700 })
  !run_spend(proposed, Veto { out_ix: 0 }, g_tx(proposed, disputed, 1_500, 1_600))
}
