//// Validator-level tests for `wrapped_ada` (spec/verdict.md §5, rules
//// WA1-WA3) and the paired must-reject cases A101 (mint without a lock), A102
//// (unlock without a burn), A103 (take the vault's lovelace beyond the burn),
//// A104 (two wraps counted against one lock), A105 (a lock nobody could
//// spend) and A111 (an unwrap's change sent to a staked vault address). Each
//// mutation is checked against an accepted base.

use aiken/fuzz
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{Assets, add, from_asset, from_lovelace}
use cardano/transaction.{
  DatumHash, InlineDatum, Input, NoDatum, Output, Transaction, placeholder,
}
use verdict/fixtures.{tusd_policy}
use verdict/vtest.{attacker_key, input, junk_policy, oref, tx_a, tx_b}
use verdict/wrap.{vault_address, wrapped_name}
use wrapped_ada

const wrap_hash: ByteArray =
  #"0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"

fn vault() -> Address {
  vault_address(wrap_hash)
}

/// A clean vault output holding `lovelace`.
fn locked_at(lovelace: Int) -> Output {
  Output {
    address: vault(),
    value: from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn vault_input(ix: Int, lovelace: Int) -> Input {
  input(oref(tx_a, ix), locked_at(lovelace))
}

fn wallet(lovelace: Int) -> Output {
  Output {
    address: Address {
      payment_credential: VerificationKey(attacker_key),
      stake_credential: None,
    },
    value: from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn wada(q: Int) -> Assets {
  from_asset(wrap_hash, wrapped_name, q)
}

fn tx(inputs: List<Input>, outputs: List<Output>, mint: Assets) -> Transaction {
  Transaction { ..placeholder, inputs, outputs, mint }
}

fn minted(t: Transaction) -> Bool {
  wrapped_ada.wrapped_ada.mint(Void, wrap_hash, t)
}

fn spent(ix: Int, t: Transaction) -> Bool {
  wrapped_ada.wrapped_ada.spend(None, Void, oref(tx_a, ix), t)
}

// ------------------------------------------------------------------ accepted

test wa2_wrap_locks_what_it_mints() {
  minted(tx([], [locked_at(5_000_000)], wada(5_000_000)))
}

test wa2_unwrap_takes_what_it_burns() {
  let t = tx([vault_input(0, 5_000_000)], [wallet(5_000_000)], wada(-5_000_000))
  minted(t) && spent(0, t)
}

test wa2_unwrap_of_part_leaves_the_rest() {
  let t = tx(
    [vault_input(0, 5_000_000)],
    [locked_at(2_000_000), wallet(3_000_000)],
    wada(-3_000_000),
  )
  minted(t) && spent(0, t)
}

test wa2_wrap_into_a_vault_utxo_already_there() {
  // Half an ADA is too little for an output of its own, so it tops one up.
  let t = tx([vault_input(0, 2_000_000)], [locked_at(2_500_000)], wada(500_000))
  minted(t) && spent(0, t)
}

test wa2_unwrap_across_two_vault_utxos() {
  let t = tx(
    [vault_input(0, 2_000_000), vault_input(1, 3_000_000)],
    [locked_at(1_000_000), wallet(4_000_000)],
    wada(-4_000_000),
  )
  minted(t) && spent(0, t) && spent(1, t)
}

test wa2_locking_more_than_minted_is_a_gift() {
  minted(tx([], [locked_at(6_000_000)], wada(5_000_000)))
}

// ------------------------------------------------------------------ WA2

test a101_mint_without_a_lock_rejected() {
  !minted(tx([], [wallet(5_000_000)], wada(5_000_000)))
}

test a101_mint_more_than_locked_rejected() {
  !minted(tx([], [locked_at(4_999_999)], wada(5_000_000)))
}

test a103_unwrap_takes_more_than_it_burns_rejected() {
  // Burn 3 wADA and take 4 ADA out of a 5 ADA vault UTxO.
  let t = tx(
    [vault_input(0, 5_000_000)],
    [locked_at(1_000_000), wallet(4_000_000)],
    wada(-3_000_000),
  )
  !minted(t)
}

test a103_unwrap_takes_the_min_ada_rejected() {
  // Burn 3 wADA and take the whole 5 ADA UTxO, leaving nothing behind.
  let t = tx([vault_input(0, 5_000_000)], [wallet(5_000_000)], wada(-3_000_000))
  !minted(t)
}

test a103_staked_vault_input_still_counts() {
  // A vault UTxO with a stake part (sent there by hand) is still vault ADA.
  let staked = input(
    oref(tx_a, 0),
    Output {
      ..locked_at(5_000_000),
      address: Address {
        payment_credential: Script(wrap_hash),
        stake_credential: Some(Inline(VerificationKey(attacker_key))),
      },
    },
  )
  !minted(tx([staked], [wallet(5_000_000)], wada(-3_000_000)))
}

test a111_unwrap_change_to_a_staked_vault_rejected() {
  // Burn 3 wADA and pay the vault's other 2 ADA back under the attacker's
  // stake part, to draw the rewards on it: that output backs nothing, so the
  // burn covers only 3 of the 5 ADA taken out.
  let staked = Output {
    ..locked_at(2_000_000),
    address: Address {
      payment_credential: Script(wrap_hash),
      stake_credential: Some(Inline(VerificationKey(attacker_key))),
    },
  }
  let t = tx(
    [vault_input(0, 5_000_000)],
    [staked, wallet(3_000_000)],
    wada(-3_000_000),
  )
  !minted(t)
}

test a104_two_wraps_one_lock_rejected() {
  // Two wraps of 5 wADA each in one transaction, with one 5 ADA lock.
  !minted(tx([], [locked_at(5_000_000), wallet(1)], wada(10_000_000)))
}

test a104_wrap_counted_against_an_unwrap_rejected() {
  // One UTxO spent and paid back as it was cannot back a fresh mint.
  let t = tx(
    [vault_input(0, 5_000_000)],
    [locked_at(5_000_000)],
    wada(5_000_000),
  )
  !minted(t)
}

test a105_lock_with_a_datum_hash_not_counted() {
  // Nobody could spend it without the datum: it backs nothing.
  let poisoned = Output {
    ..locked_at(5_000_000),
    datum: DatumHash(
      #"1111111111111111111111111111111111111111111111111111111111111111",
    ),
  }
  !minted(tx([], [poisoned], wada(5_000_000)))
}

test a105_lock_with_an_inline_datum_not_counted() {
  let tagged = Output { ..locked_at(5_000_000), datum: InlineDatum(42) }
  !minted(tx([], [tagged], wada(5_000_000)))
}

test a105_lock_at_a_staked_vault_address_not_counted() {
  // Its staking rewards would go to whoever named the stake part.
  let staked = Output {
    ..locked_at(5_000_000),
    address: Address {
      payment_credential: Script(wrap_hash),
      stake_credential: Some(Inline(VerificationKey(attacker_key))),
    },
  }
  !minted(tx([], [staked], wada(5_000_000)))
}

test a105_lock_carrying_a_token_not_counted() {
  let dusty = Output {
    ..locked_at(5_000_000),
    value: from_lovelace(5_000_000) |> add(junk_policy, "dust", 1),
  }
  !minted(tx([], [dusty], wada(5_000_000)))
}

test a105_lock_with_a_reference_script_not_counted() {
  let bloated = Output {
    ..locked_at(5_000_000),
    reference_script: Some(junk_policy),
  }
  !minted(tx([], [bloated], wada(5_000_000)))
}

// ------------------------------------------------------------------ WA1

test wa1_another_name_rejected() {
  let t = tx(
    [],
    [locked_at(5_000_000)],
    from_asset(wrap_hash, "ADA", 5_000_000),
  )
  !minted(t)
}

test wa1_two_names_rejected() fail {
  let t = tx(
    [],
    [locked_at(10_000_000)],
    wada(5_000_000) |> add(wrap_hash, "wADA2", 5_000_000),
  )
  minted(t)
}

// ------------------------------------------------------------------ WA3

test a102_unlock_without_a_burn_rejected() {
  !spent(0, tx([vault_input(0, 5_000_000)], [wallet(5_000_000)], assets.zero))
}

test a102_unlock_beside_another_policys_mint_rejected() {
  let t = tx(
    [vault_input(0, 5_000_000)],
    [wallet(5_000_000)],
    from_asset(tusd_policy, "tUSD", 1),
  )
  !spent(0, t)
}

test wa3_spend_of_an_input_not_in_the_transaction() fail {
  spent(9, tx([vault_input(0, 5_000_000)], [], wada(-5_000_000)))
}

test wa3_spend_of_an_input_held_by_a_key() fail {
  // The handler finds its own hash from the spent input's address.
  let keyed = input(oref(tx_b, 0), wallet(5_000_000))
  wrapped_ada.wrapped_ada.spend(
    None,
    Void,
    oref(tx_b, 0),
    tx([keyed], [], wada(-5_000_000)),
  )
}

// ------------------------------------------------------------------ properties

test p27_mint_accepted_exactly_when_backed(
  s via fuzz.tuple3(
    fuzz.int_between(1, 1_000_000_000),
    fuzz.int_between(1, 1_000_000_000),
    fuzz.int_between(-1_000_000_000, 1_000_000_000),
  ),
) {
  // `lock` ADA out, `unlock` ADA in, `q` wADA minted (a burn when negative).
  let (lock, unlock, q) = s
  let t = tx([vault_input(0, unlock)], [locked_at(lock)], wada(q))
  q == 0 || minted(t) == ( lock - unlock >= q )
}
