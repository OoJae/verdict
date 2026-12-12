//// Validator-level tests for `when_verdict` (spec/verdict.md §5): a market's
//// result as a credential. The `vesting_*` tests compose it with
//// ContractsLibrary's linear vesting, the library's own `validate_claim` and
//// `validate_cancel`, as the beneficiary of a grant that vests only if the
//// fixture market resolves Yes.

use aiken/interval
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{from_lovelace}
use cardano/certificate.{RegisterCredential, UnregisterCredential}
use cardano/transaction.{InlineDatum, Output, Transaction, placeholder}
use contracts_library/vesting/linear.{validate_cancel, validate_claim}
use contracts_library/vesting/types.{VestedAsset, VestingDatum} as vesting_types
use verdict/fixtures.{key_a, key_c, market, market_id, outcome_hash}
use verdict/types.{
  Decided, Disputed, MarketDatum, No, Open, Outcome, Proposed, Status,
  VoidOutcome, Yes,
}
use verdict/vtest.{
  attacker_key, beacon_value, input, market_output, oref, output, tx_a, tx_b,
}
use when_verdict

const wv_hash: ByteArray =
  #"7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e"

const vesting_hash: ByteArray =
  #"9999999999999999999999999999999999999999999999999999999a"

const grantee: ByteArray =
  #"6767676767676767676767676767676767676767676767676767676767"

/// The transaction that relies on the credential: it reads the market
/// (status `s`) and is valid from `lo`.
fn reading(s: Status, lo: Int) -> Transaction {
  Transaction {
    ..placeholder,
    reference_inputs: [input(oref(tx_b, 0), market_output(market(s)))],
    extra_signatories: [grantee],
    withdrawals: [Pair(Script(wv_hash), 0)],
    validity_range: interval.after(lo),
  }
}

fn holds(side: Outcome, tx: Transaction) -> Bool {
  when_verdict.when_verdict.withdraw(
    outcome_hash,
    market_id,
    side,
    VerificationKey(grantee),
    Void,
    Script(wv_hash),
    tx,
  )
}

// --------------------------------------------------------------- WV2: the result

test wv_decided_yes() {
  holds(Yes, reading(Decided { outcome: Yes }, 3_000))
}

test wv_proposed_yes_once_final_by_time() {
  holds(Yes, reading(Proposed { outcome: Yes, finalize_after: 1_500 }, 1_500))
}

test wv_proposed_yes_still_in_the_challenge_window_rejected() {
  !holds(Yes, reading(Proposed { outcome: Yes, finalize_after: 1_500 }, 1_499))
}

test wv_without_a_lower_bound_rejected() {
  !holds(
    Yes,
    Transaction {
      ..reading(Proposed { outcome: Yes, finalize_after: 1_500 }, 1_500),
      validity_range: interval.everything,
    },
  )
}

test wv_other_side_rejected() {
  !holds(Yes, reading(Decided { outcome: No }, 3_000)) && !holds(
    No,
    reading(Decided { outcome: Yes }, 3_000),
  )
}

test wv_disputed_rejected_until_it_lapses_to_void() {
  let s = Disputed { proposed: Yes, decide_by: 1_600 }
  !holds(Yes, reading(s, 1_700)) && !holds(VoidOutcome, reading(s, 1_599)) && holds(
    VoidOutcome,
    reading(s, 1_600),
  )
}

test wv_timed_out_is_no_result() {
  // Open past the resolution timeout (2_000): every token pays half, but no
  // side won, so no side's credential holds.
  !holds(Yes, reading(Open, 2_001)) && !holds(No, reading(Open, 2_001)) && !holds(
    VoidOutcome,
    reading(Open, 2_001),
  )
}

// --------------------------------------------------------------- WV1: the market

test wv_market_without_its_beacon_rejected() fail {
  holds(
    Yes,
    Transaction {
      ..reading(Decided { outcome: Yes }, 3_000),
      reference_inputs: [
        input(
          oref(tx_b, 0),
          output(
            address.from_script(outcome_hash),
            from_lovelace(2_000_000),
            market(Decided { outcome: Yes }),
          ),
        ),
      ],
    },
  )
}

test wv_beacon_at_another_address_rejected() fail {
  holds(
    Yes,
    Transaction {
      ..reading(Decided { outcome: Yes }, 3_000),
      reference_inputs: [
        input(
          oref(tx_b, 0),
          output(
            Address {
              payment_credential: VerificationKey(attacker_key),
              stake_credential: None,
            },
            beacon_value(market_id),
            market(Decided { outcome: Yes }),
          ),
        ),
      ],
    },
  )
}

test wv_datum_naming_another_market_rejected() {
  let other =
    MarketDatum {
      ..market(Decided { outcome: Yes }),
      market_id: #"7777777777777777777777777777777777777777777777777777777777777777",
    }
  !holds(
    Yes,
    Transaction {
      ..reading(Decided { outcome: Yes }, 3_000),
      reference_inputs: [
        input(
          oref(tx_b, 0),
          Output {
            ..market_output(other),
            value: beacon_value(market_id),
            datum: InlineDatum(other),
          },
        ),
      ],
    },
  )
}

test wv_market_spent_not_referenced_rejected() fail {
  let tx = reading(Decided { outcome: Yes }, 3_000)
  holds(
    Yes,
    Transaction { ..tx, inputs: tx.reference_inputs, reference_inputs: [] },
  )
}

// --------------------------------------------------------------- WV3: then

test wv_then_must_authorize() {
  !holds(
    Yes,
    Transaction {
      ..reading(Decided { outcome: Yes }, 3_000),
      extra_signatories: [key_a, key_c],
    },
  )
}

// --------------------------------------------------------------- WV4

test wv4_registers_and_nothing_else() {
  let p =
    fn(c) {
      when_verdict.when_verdict.publish(
        outcome_hash,
        market_id,
        Yes,
        VerificationKey(grantee),
        Void,
        c,
        placeholder,
      )
    }
  p(RegisterCredential { credential: Script(wv_hash), deposit: Never }) && !p(
    UnregisterCredential { credential: Script(wv_hash), refund: Never },
  )
}

// --------------------------------------------------------------- with ContractsLibrary vesting

/// A grant of 100 ADA vesting from 1_000 to 2_000 to whoever `when_verdict`
/// authorizes: the grantee, once the market resolves Yes. The funder
/// recovers what is left after 3_000.
fn grant() -> VestingDatum {
  VestingDatum {
    beneficiary: Script(wv_hash),
    locker: VerificationKey(key_c),
    vesting: [VestedAsset { policy: "", name: "", total: 100_000_000 }],
    start_time: 1_000,
    end_time: 2_000,
    recovery_time: 3_000,
  }
}

fn grant_output() -> Output {
  output(address.from_script(vesting_hash), from_lovelace(100_000_000), grant())
}

/// The grantee claims everything at `lo`, with the market at status `s`.
fn claim(s: Status, lo: Int) -> Transaction {
  Transaction {
    ..reading(s, lo),
    inputs: [input(oref(tx_a, 0), grant_output())],
  }
}

test vesting_claims_once_the_market_resolves_yes() {
  let tx = claim(Decided { outcome: Yes }, 2_100)
  validate_claim(grant(), grant_output(), tx) && holds(Yes, tx)
}

test vesting_cannot_claim_when_the_market_resolves_no() {
  // The library accepts the claim shape; the credential it names refuses, so
  // the transaction fails.
  let tx = claim(Decided { outcome: No }, 2_100)
  validate_claim(grant(), grant_output(), tx) && !holds(Yes, tx)
}

test vesting_claim_without_the_credential_running_fails() fail {
  validate_claim(
    grant(),
    grant_output(),
    Transaction { ..claim(Decided { outcome: Yes }, 2_100), withdrawals: [] },
  )
}

test vesting_funder_recovers_after_a_no() {
  validate_cancel(
    grant(),
    Transaction {
      ..placeholder,
      extra_signatories: [key_c],
      validity_range: interval.after(3_001),
    },
  )
}
