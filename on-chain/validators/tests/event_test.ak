//// Validator-level tests for `event` (spec/verdict.md §5): range events.
//// Each group starts from an accepted base transaction; every other test
//// changes one thing and is rejected. The linked markets are the fixture
//// market under three ids; the event's cutoff (1_000) is their cutoff and
//// `resolve_after`, and its claim deadline (4_000) is inside theirs (5_000).

use aiken/collection/list
use aiken/interval
use aiken/primitive/bytearray
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{Assets, add, from_asset, from_lovelace}
use cardano/transaction.{
  DatumHash, Input, Output, Transaction, placeholder,
}
use contracts_library/dao/utils.{token_name_from_ref}
use event
use verdict/events.{
  CreateEvent, EventAccount, EventDatum, EventSweep, Options, Positions,
  Ranges, event_id_of, outcome_name,
}
use verdict/fixtures.{
  default_config, key_a, key_addr, key_b, key_c, market, outcome_hash,
  settings_name, settings_policy, tusd, tusd_policy,
}
use verdict/types.{
  AssetClass, CreationFee, Creator, Decided, MarketConfig, MarketDatum, No,
  Open, Proposed, Protocol, Status, SweepTag, VoidOutcome, Yes,
}
use verdict/vtest.{
  attacker_key, beacon_value, default_settings_ref, input, junk_policy,
  lookalike_policy, oref, output, plain_output, settings_ref, settings_ref_under,
  tx_a, tx_b, tx_c, wallet_input,
}

const event_hash: ByteArray =
  #"e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7"

const unit: Int = 1_000_000

/// Lovelace on the vault.
const vault_ada: Int = 3_000_000

const m1: ByteArray =
  #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

const m2: ByteArray =
  #"a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2"

const m3: ByteArray =
  #"a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3"

const m4: ByteArray =
  #"a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4"

/// Another 32-byte market id, for events with many outcomes.
fn mk(i: Int) -> ByteArray {
  bytearray.push(bytearray.take(m1, 31), i)
}

fn seed() {
  oref(tx_a, 7)
}

fn eid() -> ByteArray {
  event_id_of(seed())
}

fn event_addr() -> Address {
  address.from_script(event_hash)
}

/// A Ranges event over m1 < m2 < m3: four outcomes.
fn ranges() -> EventDatum {
  EventDatum {
    event_id: eid(),
    question_hash: #"2222222222222222222222222222222222222222222222222222222222222222",
    kind: Ranges,
    markets: [m1, m2, m3],
    collateral: tusd(),
    unit,
    cutoff: 1_000,
    claim_deadline: 4_000,
    mint_fee_bps: 50,
    creator_share_bps: 3_000,
    fee_address: key_addr(key_b),
    creator: key_addr(key_c),
  }
}

/// An Options event over m1, m2, m3: three outcomes.
fn options() -> EventDatum {
  EventDatum { ..ranges(), kind: Options }
}

// ------------------------------------------------------------------ values

fn tokens(e: ByteArray, qs: List<Int>) -> Assets {
  do_tokens(e, qs, 0)
}

fn do_tokens(e: ByteArray, qs: List<Int>, k: Int) -> Assets {
  when qs is {
    [] -> assets.zero
    [q, ..rest] -> add(do_tokens(e, rest, k + 1), event_hash, outcome_name(e, k), q)
  }
}

fn vault_value(e: ByteArray, q: Int, lovelace: Int) -> Assets {
  from_lovelace(lovelace) |> add(event_hash, e, 1) |> add(tusd_policy, "tUSD", q)
}

fn vault_output(ed: EventDatum, q: Int) -> Output {
  output(event_addr(), vault_value(ed.event_id, q, vault_ada), ed)
}

fn vault_ref() {
  oref(tx_c, 1)
}

fn vault_input(ed: EventDatum, q: Int) -> Input {
  input(vault_ref(), vault_output(ed, q))
}

/// Linked market `id` at `status`, as a reference input.
fn linked(id: ByteArray, status: Status) -> Input {
  input(
    oref(tx_b, 0),
    output(
      address.from_script(outcome_hash),
      beacon_value(id),
      MarketDatum { ..market(status), market_id: id },
    ),
  )
}

/// A linked market with the datum `md` (its id included), as a reference input.
fn linked_datum(md: MarketDatum) -> Input {
  input(oref(tx_b, 0), output(address.from_script(outcome_hash), beacon_value(md.market_id), md))
}

fn open_markets() -> List<Input> {
  [linked(m1, Open), linked(m2, Open), linked(m3, Open)]
}

fn decided(o1, o2, o3) -> List<Input> {
  [
    linked(m1, Decided { outcome: o1 }),
    linked(m2, Decided { outcome: o2 }),
    linked(m3, Decided { outcome: o3 }),
  ]
}

// ------------------------------------------------------------------ runners

fn spend(ed: EventDatum, r, tx: Transaction) -> Bool {
  event.event.spend(
    outcome_hash,
    settings_policy,
    settings_name,
    Some(ed),
    r,
    vault_ref(),
    tx,
  )
}

fn mint(r, tx: Transaction) -> Bool {
  event.event.mint(outcome_hash, settings_policy, settings_name, r, event_hash, tx)
}

/// Both handlers a position transaction runs.
fn account(ed: EventDatum, tx: Transaction) -> Bool {
  mint(Positions { event_id: ed.event_id }, tx) && spend(
    ed,
    EventAccount { out_ix: 0 },
    tx,
  )
}

// ================================================================== create

fn fee_output(id: ByteArray, lovelace: Int) -> Output {
  output(key_addr(key_b), from_lovelace(lovelace), CreationFee { market_id: id })
}

/// CreateEvent of `ed`: the seed spent, the beacon minted, the vault at
/// output 0, the creation fee at output 1, S_M and the linked markets read.
fn create_tx(ed: EventDatum) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [wallet_input(seed(), key_c)],
    reference_inputs: [default_settings_ref(), ..open_markets()],
    outputs: [
      output(event_addr(), from_lovelace(vault_ada) |> add(event_hash, eid(), 1), ed),
      fee_output(eid(), 2_000_000),
    ],
    mint: from_asset(event_hash, eid(), 1),
    validity_range: interval.before(800),
  }
}

fn create(tx: Transaction) -> Bool {
  mint(CreateEvent { seed: seed(), out_ix: 0 }, tx)
}

fn with_vault(tx: Transaction, o: Output) -> Transaction {
  expect [_, ..rest] = tx.outputs
  Transaction { ..tx, outputs: [o, ..rest] }
}

test create_ranges_event() {
  create(create_tx(ranges()))
}

test create_options_event() {
  create(create_tx(options()))
}

test ec1_seed_not_spent_rejected() fail {
  create(Transaction { ..create_tx(ranges()), inputs: [wallet_input(oref(tx_a, 8), key_c)] })
}

test ec2_second_token_minted_rejected() fail {
  let tx = create_tx(ranges())
  create(Transaction { ..tx, mint: add(tx.mint, event_hash, outcome_name(eid(), 0), 1) })
}

test ec2_beacon_named_as_the_seeds_market_id_rejected() fail {
  // The market id the same seed would give: event ids are domain-separated.
  let m = token_name_from_ref(seed())
  create(Transaction { ..create_tx(EventDatum { ..ranges(), event_id: m }), mint: from_asset(event_hash, m, 1) })
}

test ec2_beacon_minted_under_another_name_rejected() fail {
  // The vault holds the seed's event id, but the token minted is another name.
  create(Transaction { ..create_tx(ranges()), mint: from_asset(event_hash, token_name_from_ref(seed()), 1) })
}

test ec3_vault_with_a_stake_credential_rejected() {
  let tx = create_tx(ranges())
  !create(
    with_vault(
      tx,
      output(
        Address { ..event_addr(), stake_credential: Some(Inline(VerificationKey(attacker_key))) },
        from_lovelace(vault_ada) |> add(event_hash, eid(), 1),
        ranges(),
      ),
    ),
  )
}

test ec3_vault_with_a_junk_token_rejected() {
  !create(
    with_vault(
      create_tx(ranges()),
      output(
        event_addr(),
        from_lovelace(vault_ada) |> add(event_hash, eid(), 1) |> add(junk_policy, "x", 1),
        ranges(),
      ),
    ),
  )
}

test ec3_vault_with_a_reference_script_rejected() {
  let tx = create_tx(ranges())
  expect [v, ..] = tx.outputs
  !create(with_vault(tx, Output { ..v, reference_script: Some(event_hash) }))
}

test ec3_vault_with_a_datum_hash_rejected() fail {
  let tx = create_tx(ranges())
  expect [v, ..] = tx.outputs
  create(with_vault(tx, Output { ..v, datum: DatumHash(event_hash) }))
}

test ec4_datum_naming_another_event_rejected() {
  !create(create_tx(EventDatum { ..ranges(), event_id: m4 }))
}

test ec4_short_question_hash_rejected() {
  !create(create_tx(EventDatum { ..ranges(), question_hash: #"22" }))
}

test ec4_a_single_outcome_rejected() {
  !create(create_tx(EventDatum { ..options(), markets: [m1] }))
}

test ec4_nine_outcomes_rejected() {
  // Options over nine distinct markets; rejected before any is read.
  let nine = [m1, m2, m3, m4, mk(5), mk(6), mk(7), mk(8), mk(9)]
  !create(create_tx(EventDatum { ..options(), markets: nine }))
}

test ec4_eight_options_accepted() {
  // The most outcomes an event may have (paired with nine, above).
  let eight = [m1, m2, m3, m4, mk(5), mk(6), mk(7), mk(8)]
  let ed = EventDatum { ..options(), markets: eight }
  let tx = create_tx(ed)
  create(
    with_vault(
      Transaction {
        ..tx,
        reference_inputs: [default_settings_ref(), ..list.map(eight, fn(m) { linked(m, Open) })],
      },
      output(event_addr(), from_lovelace(vault_ada) |> add(event_hash, eid(), 1), ed),
    ),
  )
}

test ec4_a_market_linked_twice_rejected() {
  !create(create_tx(EventDatum { ..options(), markets: [m1, m2, m1] }))
}

test ec5_paused_rejected() {
  let tx = create_tx(ranges())
  !create(
    Transaction {
      ..tx,
      reference_inputs: [
        settings_ref(MarketConfig { ..default_config(), paused: True }),
        ..open_markets()
      ],
    },
  )
}

test ec5_lookalike_settings_rejected() fail {
  create(
    Transaction {
      ..create_tx(ranges()),
      reference_inputs: [settings_ref_under(lookalike_policy, default_config()), ..open_markets()],
    },
  )
}

test ec6_collateral_not_allowed_rejected() {
  // A sibling of the allowed asset: same policy, another name.
  !create(create_tx(EventDatum { ..ranges(), collateral: AssetClass { policy: tusd_policy, name: "tUSD2" } }))
}

test ec6_unit_equal_to_min_unit_accepted() {
  let tx = create_tx(ranges())
  create(
    Transaction {
      ..tx,
      reference_inputs: [
        settings_ref(MarketConfig { ..default_config(), min_unit: unit }),
        ..open_markets()
      ],
    },
  )
}

test ec6_unit_below_min_unit_rejected() {
  let tx = create_tx(ranges())
  !create(
    Transaction {
      ..tx,
      reference_inputs: [
        settings_ref(MarketConfig { ..default_config(), min_unit: 2_000_000 }),
        ..open_markets()
      ],
    },
  )
}

test ec6_unit_equal_to_outcome_count_accepted() {
  // Four outcomes: a unit of 4 still pays each a whole base unit on Void.
  create(create_tx(EventDatum { ..ranges(), unit: 4 }))
}

test ec6_unit_below_outcome_count_rejected() {
  // min_unit is 2 in the fixture config; four outcomes need a unit of 4.
  !create(create_tx(EventDatum { ..ranges(), unit: 3 }))
}

test ec7_mint_fee_other_than_the_config_rejected() {
  !create(create_tx(EventDatum { ..ranges(), mint_fee_bps: 0 }))
}

test ec7_creator_share_other_than_the_config_rejected() {
  !create(create_tx(EventDatum { ..ranges(), creator_share_bps: 10_000 }))
}

test ec7_fee_address_other_than_the_config_rejected() {
  !create(create_tx(EventDatum { ..ranges(), fee_address: key_addr(attacker_key) }))
}

test ec8_cutoff_exactly_the_min_trading_window_away_accepted() {
  // hi 990 + min_trading_window 10 = the cutoff, 1_000.
  create(Transaction { ..create_tx(ranges()), validity_range: interval.before(990) })
}

test ec8_cutoff_too_soon_rejected() {
  // min_trading_window is 10: hi 991 needs a cutoff of 1_001.
  !create(Transaction { ..create_tx(ranges()), validity_range: interval.before(991) })
}

test ec8_no_upper_bound_rejected() fail {
  create(Transaction { ..create_tx(ranges()), validity_range: interval.everything })
}

test ec9_cutoff_after_the_markets_cutoff_rejected() {
  !create(create_tx(EventDatum { ..ranges(), cutoff: 1_001 }))
}

test ec9_cutoff_after_a_markets_cutoff_but_before_its_resolve_after_rejected() {
  // m3 stops trading at 900 and takes proposals from 1_000. An event over it
  // may mint until 900, not until 1_000.
  let early = MarketDatum { ..market(Open), market_id: m3, cutoff: 900 }
  let at = fn(cutoff) {
    let ed = EventDatum { ..ranges(), cutoff: cutoff }
    let tx = create_tx(ed)
    create(
      with_vault(
        Transaction {
          ..tx,
          reference_inputs: [default_settings_ref(), linked(m1, Open), linked(m2, Open), linked_datum(early)],
        },
        output(event_addr(), from_lovelace(vault_ada) |> add(event_hash, eid(), 1), ed),
      ),
    )
  }
  and {
    at(900),
    !at(901),
    !at(1_000),
  }
}

test ec9_claim_deadline_equal_to_a_markets_accepted() {
  create(create_tx(EventDatum { ..ranges(), claim_deadline: 5_000 }))
}

test ec9_claim_deadline_outliving_a_market_rejected() {
  !create(create_tx(EventDatum { ..ranges(), claim_deadline: 5_001 }))
}

test ec9_claim_window_too_short_rejected() {
  // timeout 2_000 + 2 * challenge 100 + min_claim 30 = 2_230.
  and {
    create(create_tx(EventDatum { ..ranges(), claim_deadline: 2_230 })),
    !create(create_tx(EventDatum { ..ranges(), claim_deadline: 2_229 })),
  }
}

test ec9_a_market_already_proposed_rejected() {
  let tx = create_tx(ranges())
  !create(
    Transaction {
      ..tx,
      reference_inputs: [
        default_settings_ref(),
        linked(m1, Open),
        linked(m2, Proposed { outcome: Yes, finalize_after: 1_500 }),
        linked(m3, Open),
      ],
    },
  )
}

test ec9_market_under_a_lookalike_policy_rejected() fail {
  let fake =
    input(
      oref(tx_b, 0),
      output(
        address.from_script(lookalike_policy),
        from_lovelace(2_000_000) |> add(lookalike_policy, m2, 1),
        MarketDatum { ..market(Open), market_id: m2 },
      ),
    )
  create(
    Transaction {
      ..create_tx(ranges()),
      reference_inputs: [default_settings_ref(), linked(m1, Open), fake, linked(m3, Open)],
    },
  )
}

test ec9_market_beacon_at_another_address_rejected() fail {
  let elsewhere =
    input(
      oref(tx_b, 0),
      output(key_addr(attacker_key), beacon_value(m2), MarketDatum { ..market(Open), market_id: m2 }),
    )
  create(
    Transaction {
      ..create_tx(ranges()),
      reference_inputs: [default_settings_ref(), linked(m1, Open), elsewhere, linked(m3, Open)],
    },
  )
}

test ec9_market_datum_naming_another_market_rejected() fail {
  let other =
    input(
      oref(tx_b, 0),
      output(address.from_script(outcome_hash), beacon_value(m2), MarketDatum { ..market(Open), market_id: m4 }),
    )
  create(
    Transaction {
      ..create_tx(ranges()),
      reference_inputs: [default_settings_ref(), linked(m1, Open), other, linked(m3, Open)],
    },
  )
}

test ec9_a_market_not_read_rejected() fail {
  create(
    Transaction {
      ..create_tx(ranges()),
      reference_inputs: [default_settings_ref(), linked(m1, Open), linked(m3, Open)],
    },
  )
}

test ec10_creator_is_the_event_script_rejected() {
  !create(create_tx(EventDatum { ..ranges(), creator: event_addr() }))
}

test ec10_malformed_creator_rejected() {
  !create(create_tx(EventDatum { ..ranges(), creator: key_addr(#"abab") }))
}

test ec11_creation_fee_short_rejected() {
  let tx = create_tx(ranges())
  expect [v, ..] = tx.outputs
  !create(Transaction { ..tx, outputs: [v, fee_output(eid(), 1_999_999)] })
}

test ec11_creation_fee_tagged_for_the_seeds_market_rejected() {
  // One fee output cannot pay for a market and an event made from one seed.
  let tx = create_tx(ranges())
  expect [v, ..] = tx.outputs
  !create(Transaction { ..tx, outputs: [v, fee_output(token_name_from_ref(seed()), 2_000_000)] })
}

test ec11_untagged_creation_fee_rejected() {
  let tx = create_tx(ranges())
  expect [v, ..] = tx.outputs
  !create(Transaction { ..tx, outputs: [v, plain_output(key_addr(key_b), from_lovelace(2_000_000))] })
}

// ================================================================== mint (EK4)

/// Mint `k` sets into a vault holding `q0`, paying `pay` into it.
fn mint_tx(ed: EventDatum, q0: Int, k: Int, pay: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [vault_input(ed, q0), wallet_input(oref(tx_a, 1), key_a)],
    reference_inputs: [default_settings_ref()],
    outputs: [vault_output(ed, q0 + pay)],
    mint: tokens(ed.event_id, [k, k, k, k]),
    validity_range: interval.before(900),
  }
}

/// Two sets of unit 1_000_000 at 50 bps: 2_000_000 plus a fee of 10_000.
const two_sets: Int = 2_010_000

test ek4_mint_sets() {
  account(ranges(), mint_tx(ranges(), 5_000_000, 2, two_sets))
}

test ek4_mint_up_to_the_cutoff() {
  account(ranges(), Transaction { ..mint_tx(ranges(), 0, 2, two_sets), validity_range: interval.before(1_000) })
}

test ek4_mint_short_of_the_fee_rejected() {
  !account(ranges(), mint_tx(ranges(), 0, 2, two_sets - 1))
}

test ek4_mint_while_paused_rejected() {
  !account(
    ranges(),
    Transaction {
      ..mint_tx(ranges(), 0, 2, two_sets),
      reference_inputs: [settings_ref(MarketConfig { ..default_config(), paused: True })],
    },
  )
}

test ek5_mint_after_the_cutoff_rejected() {
  !account(ranges(), Transaction { ..mint_tx(ranges(), 0, 2, two_sets), validity_range: interval.before(1_001) })
}

test ek1_mint_without_an_upper_bound_rejected() {
  !account(ranges(), Transaction { ..mint_tx(ranges(), 0, 2, two_sets), validity_range: interval.everything })
}

test ek3_mint_missing_an_outcome_rejected() {
  !account(ranges(), Transaction { ..mint_tx(ranges(), 0, 2, two_sets), mint: tokens(eid(), [2, 2, 0, 2]) })
}

test ek3_mint_one_outcome_more_rejected() {
  !account(ranges(), Transaction { ..mint_tx(ranges(), 0, 2, two_sets), mint: tokens(eid(), [2, 3, 2, 2]) })
}

test ek2_mint_and_burn_together_rejected() {
  !account(ranges(), Transaction { ..mint_tx(ranges(), 5_000_000, 2, two_sets), mint: tokens(eid(), [2, 2, 2, -1]) })
}

test ek4_sibling_collateral_paid_rejected() {
  // The vault output holds tUSD2 instead of tUSD: not counted, and not clean.
  let tx = mint_tx(ranges(), 0, 2, two_sets)
  !account(
    ranges(),
    Transaction {
      ..tx,
      outputs: [
        output(event_addr(), from_lovelace(vault_ada) |> add(event_hash, eid(), 1) |> add(tusd_policy, "tUSD2", two_sets), ranges()),
      ],
    },
  )
}

// ------------------------------------------------------------------ the mint policy (EM1, EM2)

test em1_pure_burn_without_the_vault() {
  mint(Positions { event_id: eid() }, Transaction { ..placeholder, mint: tokens(eid(), [-1, 0, -3, 0]) })
}

test em2_mint_without_the_vault_rejected() {
  !mint(
    Positions { event_id: eid() },
    Transaction { ..mint_tx(ranges(), 0, 2, two_sets), inputs: [wallet_input(oref(tx_a, 1), key_a)] },
  )
}

test em2_mint_against_a_planted_vault_without_the_beacon_rejected() {
  // A UTxO at the event address with a forged datum (unit 1) but no beacon.
  let forged = EventDatum { ..ranges(), unit: 1 }
  let planted =
    input(vault_ref(), output(event_addr(), from_lovelace(vault_ada), forged))
  !mint(
    Positions { event_id: eid() },
    Transaction { ..mint_tx(forged, 0, 2, 3), inputs: [planted] },
  )
}

test ev1_planted_vault_without_the_beacon_cannot_be_spent() fail {
  let forged = EventDatum { ..ranges(), unit: 1 }
  let planted =
    input(vault_ref(), output(event_addr(), from_lovelace(vault_ada), forged))
  spend(forged, EventAccount { out_ix: 0 }, Transaction { ..mint_tx(forged, 0, 2, 3), inputs: [planted] })
}

// ================================================================== burn sets (EK6)

fn burn_tx(ed: EventDatum, q0: Int, k: Int, take: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [vault_input(ed, q0)],
    outputs: [vault_output(ed, q0 - take)],
    mint: tokens(ed.event_id, [-k, -k, -k, -k]),
    validity_range: interval.before(3_000),
  }
}

test ek6_burn_sets_without_reading_settings() {
  account(ranges(), burn_tx(ranges(), 5_000_000, 2, 2_000_000))
}

test ek6_burn_sets_taking_more_rejected() {
  !account(ranges(), burn_tx(ranges(), 5_000_000, 2, 2_000_001))
}

test ek6_burn_sets_up_to_the_claim_deadline() {
  account(ranges(), Transaction { ..burn_tx(ranges(), 5_000_000, 1, unit), validity_range: interval.before(4_000) })
}

test ek1_burn_after_the_claim_deadline_rejected() {
  !account(ranges(), Transaction { ..burn_tx(ranges(), 5_000_000, 1, unit), validity_range: interval.before(4_001) })
}

test ek9_touch_without_minting_rejected() {
  !spend(ranges(), EventAccount { out_ix: 0 }, Transaction { ..burn_tx(ranges(), 5_000_000, 1, 0), mint: assets.zero })
}

// ================================================================== redeem (EK7, EK8)

/// Burn `burnt` (per outcome) at `lo`, taking `take` out of a vault of
/// 10 units, with the linked markets `refs`.
fn redeem_tx(ed: EventDatum, burnt: List<Int>, take: Int, refs: List<Input>, lo: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [vault_input(ed, 10 * unit)],
    reference_inputs: refs,
    outputs: [vault_output(ed, 10 * unit - take)],
    mint: tokens(ed.event_id, list_neg(burnt)),
    validity_range: interval.between(lo, 3_500),
  }
}

fn list_neg(xs: List<Int>) -> List<Int> {
  when xs is {
    [] -> []
    [x, ..rest] -> [-x, ..list_neg(rest)]
  }
}

test ek7_ranges_winner_pays_the_unit() {
  // Yes on the lowest threshold, No above it: range 1 won.
  account(ranges(), redeem_tx(ranges(), [0, 3, 0, 0], 3 * unit, decided(Yes, No, No), 3_000))
}

test ek7_ranges_top_and_bottom_ranges() {
  and {
    account(ranges(), redeem_tx(ranges(), [0, 0, 0, 2], 2 * unit, decided(Yes, Yes, Yes), 3_000)),
    account(ranges(), redeem_tx(ranges(), [2, 0, 0, 0], 2 * unit, decided(No, No, No), 3_000)),
  }
}

test ek7_winner_overpaid_rejected() {
  !account(ranges(), redeem_tx(ranges(), [0, 3, 0, 0], 3 * unit + 1, decided(Yes, No, No), 3_000))
}

test ek7_loser_paid_rejected() {
  // Range 0 lost: burning it frees nothing.
  and {
    account(ranges(), redeem_tx(ranges(), [3, 0, 0, 0], 0, decided(Yes, No, No), 3_000)),
    !account(ranges(), redeem_tx(ranges(), [3, 0, 0, 0], 1, decided(Yes, No, No), 3_000)),
  }
}

test ek7_mixed_burn_pays_only_the_winner() {
  // 1 of range 0, 2 of range 1, 1 of range 3: only the 2 winners pay.
  and {
    account(ranges(), redeem_tx(ranges(), [1, 2, 0, 1], 2 * unit, decided(Yes, No, No), 3_000)),
    !account(ranges(), redeem_tx(ranges(), [1, 2, 0, 1], 2 * unit + 1, decided(Yes, No, No), 3_000)),
  }
}

test ek7_void_market_pays_a_quarter_each() {
  // A linked market resolved Void: every outcome pays unit / 4.
  and {
    account(ranges(), redeem_tx(ranges(), [1, 0, 0, 0], unit / 4, decided(Yes, VoidOutcome, No), 3_000)),
    !account(ranges(), redeem_tx(ranges(), [1, 0, 0, 0], unit / 4 + 1, decided(Yes, VoidOutcome, No), 3_000)),
  }
}

test ek7_timed_out_market_makes_the_event_void() {
  // m2 is still Open after its timeout (2_000): Void.
  let refs = [linked(m1, Decided { outcome: Yes }), linked(m2, Open), linked(m3, Decided { outcome: No })]
  and {
    account(ranges(), redeem_tx(ranges(), [0, 2, 0, 0], unit / 2, refs, 2_001)),
    !account(ranges(), redeem_tx(ranges(), [0, 2, 0, 0], 2 * unit, refs, 2_001)),
  }
}

test ek7_ranges_out_of_order_answers_are_void() {
  // No on the lowest threshold but Yes above it fits no range.
  and {
    account(ranges(), redeem_tx(ranges(), [0, 0, 1, 0], unit / 4, decided(No, Yes, No), 3_000)),
    !account(ranges(), redeem_tx(ranges(), [0, 0, 1, 0], unit, decided(No, Yes, No), 3_000)),
  }
}

test ek7_options_winner_pays_the_unit() {
  account(options(), redeem_tx(options(), [0, 2, 0], 2 * unit, decided(No, Yes, No), 3_000))
}

test ek7_options_two_yes_are_void() {
  // Three outcomes: Void pays floor(unit / 3) = 333_333 per token.
  and {
    account(options(), redeem_tx(options(), [0, 1, 0], 333_333, decided(Yes, Yes, No), 3_000)),
    !account(options(), redeem_tx(options(), [0, 1, 0], unit, decided(Yes, Yes, No), 3_000)),
  }
}

test ek7_options_no_yes_is_void() {
  // No option answered Yes: Void, and 3 tokens of 3 outcomes pay one unit.
  account(options(), redeem_tx(options(), [3, 0, 0], unit, decided(No, No, No), 3_000))
}

test ek7_void_rounds_down() {
  // One token of a three-outcome event: 333_333 is owed, never 333_334.
  !account(options(), redeem_tx(options(), [1, 0, 0], 333_334, decided(No, No, No), 3_000))
}

test ek7_winner_final_by_time() {
  // m1's proposal stands from 1_500 on.
  let refs = [
    linked(m1, Proposed { outcome: Yes, finalize_after: 1_500 }),
    linked(m2, Decided { outcome: No }),
    linked(m3, Decided { outcome: No }),
  ]
  account(ranges(), redeem_tx(ranges(), [0, 1, 0, 0], unit, refs, 1_500))
}

test ek8_redeem_while_a_market_can_still_be_vetoed_rejected() {
  let refs = [
    linked(m1, Proposed { outcome: Yes, finalize_after: 1_500 }),
    linked(m2, Decided { outcome: No }),
    linked(m3, Decided { outcome: No }),
  ]
  !account(ranges(), redeem_tx(ranges(), [0, 1, 0, 0], unit, refs, 1_499))
}

test ek8_redeem_while_a_market_is_open_rejected() {
  let refs = [linked(m1, Decided { outcome: Yes }), linked(m2, Open), linked(m3, Decided { outcome: No })]
  !account(ranges(), redeem_tx(ranges(), [0, 1, 0, 0], 0, refs, 1_900))
}

test ek8_redeem_without_a_lower_bound_rejected() {
  let refs = [
    linked(m1, Proposed { outcome: Yes, finalize_after: 1_500 }),
    linked(m2, Decided { outcome: No }),
    linked(m3, Decided { outcome: No }),
  ]
  !account(ranges(), Transaction { ..redeem_tx(ranges(), [0, 1, 0, 0], unit, refs, 1_600), validity_range: interval.before(3_500) })
}

test ek6_complete_sets_pay_whatever_the_result() {
  // Pending markets do not matter to complete sets.
  account(ranges(), redeem_tx(ranges(), [2, 2, 2, 2], 2 * unit, open_markets(), 1_100))
}

test er1_forged_market_at_redeem_rejected() fail {
  let fake =
    input(
      oref(tx_b, 0),
      output(
        address.from_script(lookalike_policy),
        from_lovelace(2_000_000) |> add(lookalike_policy, m2, 1),
        MarketDatum { ..market(Decided { outcome: Yes }), market_id: m2 },
      ),
    )
  account(
    ranges(),
    redeem_tx(ranges(), [0, 0, 2, 0], 2 * unit, [linked(m1, Decided { outcome: Yes }), fake, linked(m3, Decided { outcome: No })], 3_000),
  )
}

test er1_market_datum_naming_another_market_at_redeem_rejected() fail {
  let other =
    input(
      oref(tx_b, 0),
      output(address.from_script(outcome_hash), beacon_value(m2), MarketDatum { ..market(Decided { outcome: Yes }), market_id: m4 }),
    )
  account(
    ranges(),
    redeem_tx(ranges(), [0, 0, 2, 0], 2 * unit, [linked(m1, Decided { outcome: Yes }), other, linked(m3, Decided { outcome: No })], 3_000),
  )
}

test er1_a_market_missing_at_redeem_rejected() fail {
  account(
    ranges(),
    redeem_tx(ranges(), [0, 2, 0, 0], 2 * unit, [linked(m1, Decided { outcome: Yes }), linked(m3, Decided { outcome: No })], 3_000),
  )
}

test ek7_redeem_reads_no_settings() {
  // A30's twin: no S_M among the reference inputs at all.
  let tx = redeem_tx(ranges(), [0, 3, 0, 0], 3 * unit, decided(Yes, No, No), 3_000)
  account(ranges(), tx) && !list_has_settings(tx)
}

fn list_has_settings(tx: Transaction) -> Bool {
  when tx.reference_inputs is {
    [] -> False
    [i, ..rest] ->
      assets.quantity_of(i.output.value, settings_policy, settings_name) > 0 || list_has_settings(
        Transaction { ..tx, reference_inputs: rest },
      )
  }
}

// ================================================================== the vault (EV1-EV4)

test ev3_burning_another_events_positions_rejected() fail {
  // Positions of event m4 burnt against this event's vault.
  let tx = redeem_tx(ranges(), [0, 3, 0, 0], 3 * unit, decided(Yes, No, No), 3_000)
  spend(ranges(), EventAccount { out_ix: 0 }, Transaction { ..tx, mint: tokens(m4, [0, -3, 0, 0]) })
}

test ev3_minting_an_outcome_beyond_n_rejected() fail {
  // Outcome 4 of a four-outcome event, minted with the four real ones.
  let tx = mint_tx(ranges(), 0, 2, two_sets)
  spend(ranges(), EventAccount { out_ix: 0 }, Transaction { ..tx, mint: tokens(eid(), [2, 2, 2, 2, 2]) })
}

test ev2_two_events_vaults_in_one_transaction_rejected() fail {
  // A second event's vault spent alongside, even untouched, is refused.
  let other = EventDatum { ..ranges(), event_id: m4 }
  let tx = redeem_tx(ranges(), [0, 3, 0, 0], 3 * unit, decided(Yes, No, No), 3_000)
  spend(
    ranges(),
    EventAccount { out_ix: 0 },
    Transaction {
      ..tx,
      inputs: [vault_input(ranges(), 10 * unit), input(oref(tx_c, 2), vault_output(other, 10 * unit))],
      outputs: [vault_output(ranges(), 7 * unit), vault_output(other, 10 * unit)],
    },
  )
}

test ev2_one_burn_paid_by_two_vaults_rejected() fail {
  // A second event over the same markets pays for the same burn.
  let other = EventDatum { ..ranges(), event_id: m4 }
  let tx = redeem_tx(ranges(), [0, 3, 0, 0], 3 * unit, decided(Yes, No, No), 3_000)
  spend(
    ranges(),
    EventAccount { out_ix: 0 },
    Transaction {
      ..tx,
      inputs: [vault_input(ranges(), 10 * unit), input(oref(tx_c, 2), vault_output(other, 10 * unit))],
      outputs: [vault_output(ranges(), 7 * unit), vault_output(other, 7 * unit)],
      mint: tokens(eid(), [0, -3, 0, 0]) |> assets.merge(tokens(m4, [0, -3, 0, 0])),
    },
  )
}

test ev4_continuation_stripping_lovelace_rejected() {
  let tx = mint_tx(ranges(), 0, 2, two_sets)
  !account(ranges(), Transaction { ..tx, outputs: [output(event_addr(), vault_value(eid(), two_sets, vault_ada - 1), ranges())] })
}

test ev4_continuation_adding_lovelace() {
  // More lovelace is fine: the creator gets it back at the sweep.
  let tx = mint_tx(ranges(), 0, 2, two_sets)
  account(ranges(), Transaction { ..tx, outputs: [output(event_addr(), vault_value(eid(), two_sets, vault_ada + 1_000_000), ranges())] })
}

test ev4_continuation_with_dust_token_rejected() {
  let tx = mint_tx(ranges(), 0, 2, two_sets)
  !account(
    ranges(),
    Transaction { ..tx, outputs: [output(event_addr(), vault_value(eid(), two_sets, vault_ada) |> add(junk_policy, "dust", 1), ranges())] },
  )
}

test ev4_continuation_with_a_stake_credential_rejected() {
  let tx = mint_tx(ranges(), 0, 2, two_sets)
  !account(
    ranges(),
    Transaction {
      ..tx,
      outputs: [
        output(
          Address { ..event_addr(), stake_credential: Some(Inline(Script(event_hash))) },
          vault_value(eid(), two_sets, vault_ada),
          ranges(),
        ),
      ],
    },
  )
}

test ev4_continuation_changing_a_term_rejected() {
  let tx = burn_tx(ranges(), 5_000_000, 2, 2_000_000)
  !account(ranges(), Transaction { ..tx, outputs: [output(event_addr(), vault_value(eid(), 3_000_000, vault_ada), EventDatum { ..ranges(), claim_deadline: 9_000 })] })
}

test ev4_continuation_with_a_reference_script_rejected() {
  let tx = burn_tx(ranges(), 5_000_000, 2, 2_000_000)
  !account(ranges(), Transaction { ..tx, outputs: [Output { ..vault_output(ranges(), 3_000_000), reference_script: Some(event_hash) }] })
}

test ev4_continuation_without_the_beacon_rejected() {
  let tx = burn_tx(ranges(), 5_000_000, 2, 2_000_000)
  !account(
    ranges(),
    Transaction { ..tx, outputs: [output(event_addr(), from_lovelace(vault_ada) |> add(tusd_policy, "tUSD", 3_000_000), ranges())] },
  )
}

test ev4_continuation_at_another_output_rejected() fail {
  // The redeemer points past the outputs.
  spend(ranges(), EventAccount { out_ix: 1 }, burn_tx(ranges(), 5_000_000, 2, 2_000_000))
}

// ================================================================== sweep (ES1-ES3)

/// The vault holds 1_000_000: 300_000 to the creator, 700_000 to the protocol.
fn sweep_tx(lo: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [vault_input(ranges(), 1_000_000)],
    outputs: [
      output(key_addr(key_b), from_lovelace(2_000_000) |> add(tusd_policy, "tUSD", 700_000), SweepTag { market_id: eid(), role: Protocol }),
      output(key_addr(key_c), from_lovelace(vault_ada) |> add(tusd_policy, "tUSD", 300_000), SweepTag { market_id: eid(), role: Creator }),
    ],
    mint: from_asset(event_hash, eid(), -1),
    validity_range: interval.after(lo),
  }
}

fn sweep(tx: Transaction) -> Bool {
  mint(Positions { event_id: eid() }, tx) && spend(ranges(), EventSweep, tx)
}

fn with_outputs(tx: Transaction, outputs: List<Output>) -> Transaction {
  Transaction { ..tx, outputs: outputs }
}

test es_sweep_after_the_claim_deadline() {
  sweep(sweep_tx(4_001))
}

test es_sweep_burning_positions_too() {
  let tx = sweep_tx(4_001)
  sweep(Transaction { ..tx, mint: add(tx.mint, event_hash, outcome_name(eid(), 2), -5) })
}

test es1_sweep_at_the_claim_deadline_rejected() {
  !sweep(sweep_tx(4_000))
}

test es1_sweep_without_a_lower_bound_rejected() fail {
  sweep(Transaction { ..sweep_tx(4_001), validity_range: interval.everything })
}

test es2_sweep_keeping_the_beacon_rejected() {
  let tx = sweep_tx(4_001)
  !spend(ranges(), EventSweep, Transaction { ..tx, mint: assets.zero })
}

test es2_sweep_minting_positions_rejected() {
  let tx = sweep_tx(4_001)
  !spend(ranges(), EventSweep, Transaction { ..tx, mint: add(tx.mint, event_hash, outcome_name(eid(), 0), 1) })
}

test es2_sweep_burning_another_events_positions_rejected() {
  // Burns under the policy are this event's positions only, as in EV3.
  let tx = sweep_tx(4_001)
  !spend(ranges(), EventSweep, Transaction { ..tx, mint: add(tx.mint, event_hash, outcome_name(mk(9), 0), -1) })
}

test es2_sweep_paying_back_to_the_event_address_rejected() {
  let tx = sweep_tx(4_001)
  !sweep(with_outputs(tx, [plain_output(event_addr(), from_lovelace(2_000_000)), ..tx.outputs]))
}

test es3_protocol_cut_short_rejected() {
  let tx = sweep_tx(4_001)
  expect [_, c] = tx.outputs
  !sweep(
    with_outputs(
      tx,
      [output(key_addr(key_b), from_lovelace(2_000_000) |> add(tusd_policy, "tUSD", 699_999), SweepTag { market_id: eid(), role: Protocol }), c],
    ),
  )
}

test es3_protocol_cut_untagged_rejected() {
  let tx = sweep_tx(4_001)
  expect [_, c] = tx.outputs
  !sweep(with_outputs(tx, [plain_output(key_addr(key_b), from_lovelace(2_000_000) |> add(tusd_policy, "tUSD", 700_000)), c]))
}

test es3_protocol_cut_tagged_for_another_event_rejected() {
  let tx = sweep_tx(4_001)
  expect [_, c] = tx.outputs
  !sweep(
    with_outputs(
      tx,
      [output(key_addr(key_b), from_lovelace(2_000_000) |> add(tusd_policy, "tUSD", 700_000), SweepTag { market_id: m4, role: Protocol }), c],
    ),
  )
}

test es3_creator_cut_to_another_address_rejected() {
  let tx = sweep_tx(4_001)
  expect [p, _] = tx.outputs
  !sweep(
    with_outputs(
      tx,
      [p, output(key_addr(attacker_key), from_lovelace(vault_ada) |> add(tusd_policy, "tUSD", 300_000), SweepTag { market_id: eid(), role: Creator })],
    ),
  )
}

test es3_creator_cut_short_rejected() {
  let tx = sweep_tx(4_001)
  expect [p, _] = tx.outputs
  !sweep(
    with_outputs(
      tx,
      [p, output(key_addr(key_c), from_lovelace(vault_ada) |> add(tusd_policy, "tUSD", 299_999), SweepTag { market_id: eid(), role: Creator })],
    ),
  )
}

test es3_vault_lovelace_kept_by_the_sweeper_rejected() {
  // The creator's cut paid, but not the vault's 3 ADA deposit.
  let tx = sweep_tx(4_001)
  expect [p, _] = tx.outputs
  !sweep(
    with_outputs(
      tx,
      [p, output(key_addr(key_c), from_lovelace(2_000_000) |> add(tusd_policy, "tUSD", 300_000), SweepTag { market_id: eid(), role: Creator })],
    ),
  )
}

test es3_both_cuts_in_one_output_rejected() {
  let tx = sweep_tx(4_001)
  !sweep(
    with_outputs(
      tx,
      [output(key_addr(key_c), from_lovelace(vault_ada) |> add(tusd_policy, "tUSD", 1_000_000), SweepTag { market_id: eid(), role: Creator })],
    ),
  )
}
