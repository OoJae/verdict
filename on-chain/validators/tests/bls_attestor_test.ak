//// Validator-level tests for `bls_attestor` (spec/verdict.md §5). Each case
//// is a base transaction the handler accepts plus a mutation it rejects,
//// either by returning False (`!..`) or by failing an `expect` (a `fail`
//// test).
////
//// The base: the fixture market, whose resolver is the attestor group, is
//// proposed Yes with the group's signature. Keys and signatures are derived
//// in the tests from fixed secrets, including a 3-of-5 Shamir sharing whose
//// partial signatures combine into the group's signature. The last tests
//// run `outcome` on the same transaction.

use aiken/collection/list
use aiken/crypto/bitwise.{State}
use aiken/crypto/bls12_381.{domain_separation_tag_nul}
use aiken/crypto/bls12_381/g1
use aiken/crypto/bls12_381/g2
use aiken/crypto/bls12_381/scalar.{Scalar, field_prime}
use aiken/interval
use bls_attestor
use cardano/address.{Script, VerificationKey}
use cardano/assets.{from_lovelace}
use cardano/certificate.{
  DelegateBlockProduction, DelegateCredential, RegisterCredential,
  UnregisterCredential,
}
use cardano/transaction.{
  OutputReference, Redeemer, ScriptPurpose, Spend, Transaction, Withdraw,
  placeholder,
}
use outcome
use verdict/attest
use verdict/fixtures.{
  key_a, key_addr, key_b, market_id, open_market, outcome_hash, settings_name,
  settings_policy,
}
use verdict/types.{
  MarketDatum, No, Outcome, OutcomeSpend, ProposeResolution, Proposed, Single,
  Status, Veto, VoidOutcome, Yes,
}
use verdict/vtest.{
  beacon_value, input, lookalike_policy, market_output, min_ada, oref, output,
  tx_b, tx_c,
}

const attestor_hash: ByteArray =
  #"babababababababababababababababababababababababababababa"

const tag: ByteArray = "verdict-preprod"

const other_market: ByteArray =
  #"7777777777777777777777777777777777777777777777777777777777777777"

// ------------------------------------------------------------------ keys

/// A degree-2 polynomial f(x) = s + 1234567 x + 7654321 x^2: any 3 of the
/// shares f(1)..f(5) recover s; 2 do not.
const group_secret: Int =
  0x2f1c0b3e9a8d7c6b5a49382716051423e2d1c0b9a8f7e6d5c4b3a29180706050

fn share(x: Int) -> Int {
  ( group_secret + 1_234_567 * x + 7_654_321 * x * x ) % field_prime
}

fn key_of(secret: Int) -> ByteArray {
  g2.compress(g2.scale(g2.generator, scalar.from_int(secret)))
}

fn group_key() -> ByteArray {
  key_of(group_secret)
}

fn hashed(msg: ByteArray) -> G1Element {
  g1.hash_to_group(msg, domain_separation_tag_nul)
}

fn sign_with(secret: Int, msg: ByteArray) -> ByteArray {
  g1.compress(g1.scale(hashed(msg), scalar.from_int(secret)))
}

fn msg_for(m: ByteArray, o: Outcome) -> ByteArray {
  attest.message(tag, outcome_hash, m, o)
}

fn sign(m: ByteArray, o: Outcome) -> ByteArray {
  sign_with(group_secret, msg_for(m, o))
}

fn modp(n: Int) -> Int {
  ( n % field_prime + field_prime ) % field_prime
}

/// The Lagrange coefficient of share `i` at 0, for the shares `ids`.
fn lagrange(i: Int, ids: List<Int>) -> State<Scalar> {
  list.foldr(
    ids,
    scalar.from_int(1),
    fn(j, acc) {
      if j == i {
        acc
      } else {
        expect Some(frac) = scalar.div(
          scalar.from_int(modp(j)),
          scalar.from_int(modp(j - i)),
        )
        scalar.mul(acc, frac)
      }
    },
  )
}

/// The attestors `ids` each sign `msg` with their share; their partial
/// signatures combine into one.
fn combine(ids: List<Int>, msg: ByteArray) -> ByteArray {
  expect [first, ..rest] = list.map(
    ids,
    fn(i) {
      g1.scale(
        g1.scale(hashed(msg), scalar.from_int(share(i))),
        lagrange(i, ids),
      )
    },
  )
  g1.compress(list.foldl(rest, first, fn(p, acc) { g1.add(acc, p) }))
}

// ------------------------------------------------------------------ transactions

fn attested_market(status: Status) -> MarketDatum {
  MarketDatum {
    ..open_market(),
    resolver: Single(Script(attestor_hash)),
    status,
  }
}

fn market_ref() -> OutputReference {
  oref(tx_b, 0)
}

fn spend(r: OutputReference, s: OutcomeSpend) -> Pair<ScriptPurpose, Redeemer> {
  let d: Data = s
  Pair(Spend(r), d)
}

fn attest_redeemer(sig: ByteArray) -> Pair<ScriptPurpose, Redeemer> {
  let d: Data = sig
  Pair(Withdraw(Script(attestor_hash)), d)
}

/// The market is proposed `o`, and `sig` is the attestor's redeemer.
fn propose(o: Outcome, sig: ByteArray) -> Transaction {
  let md = attested_market(types.Open)
  Transaction {
    ..placeholder,
    inputs: [input(market_ref(), market_output(md))],
    outputs: [
      market_output(
        MarketDatum {
          ..md,
          status: Proposed { outcome: o, finalize_after: 1_600 },
        },
      ),
    ],
    redeemers: [
      spend(market_ref(), ProposeResolution { outcome: o, out_ix: 0 }),
      attest_redeemer(sig),
    ],
    withdrawals: [Pair(Script(attestor_hash), 0)],
    validity_range: interval.between(1_000, 1_500),
  }
}

fn base() -> Transaction {
  propose(Yes, sign(market_id, Yes))
}

fn run_with(
  key: ByteArray,
  network_tag: ByteArray,
  sig: ByteArray,
  tx: Transaction,
) -> Bool {
  bls_attestor.bls_attestor.withdraw(
    outcome_hash,
    key,
    network_tag,
    sig,
    Script(attestor_hash),
    tx,
  )
}

/// Runs the group's instance with the signature the transaction carries.
fn run(sig: ByteArray, tx: Transaction) -> Bool {
  run_with(group_key(), tag, sig, tx)
}

// ======================================== base cases

test ba_group_signature_proposes() {
  run(sign(market_id, Yes), base())
}

test ba_each_outcome_with_its_own_signature() {
  and {
    run(sign(market_id, No), propose(No, sign(market_id, No))),
    run(
      sign(market_id, VoidOutcome),
      propose(VoidOutcome, sign(market_id, VoidOutcome)),
    ),
  }
}

test ba_three_of_five_partials_combine() {
  let sig = combine([1, 3, 5], msg_for(market_id, Yes))
  and {
    sig == sign(market_id, Yes),
    run(sig, propose(Yes, sig)),
  }
}

test ba_any_three_of_five_combine() {
  let sig = combine([2, 4, 5], msg_for(market_id, Yes))
  run(sig, propose(Yes, sig))
}

// ======================================== BA2: the signature

test ba2_two_of_five_partials_rejected() {
  let sig = combine([1, 3], msg_for(market_id, Yes))
  !run(sig, propose(Yes, sig))
}

test ba2_one_attestor_share_rejected() {
  let sig = sign_with(share(1), msg_for(market_id, Yes))
  !run(sig, propose(Yes, sig))
}

test ba2_signature_for_another_outcome_rejected() {
  // The group attested No; the transaction proposes Yes.
  let sig = sign(market_id, No)
  !run(sig, propose(Yes, sig))
}

test ba2_signature_for_another_market_rejected() {
  let sig = sign(other_market, Yes)
  !run(sig, propose(Yes, sig))
}

test ba2_signature_for_another_network_rejected() {
  let sig = sign_with(
    group_secret,
    attest.message("verdict-mainnet", outcome_hash, market_id, Yes),
  )
  !run(sig, propose(Yes, sig))
}

test ba2_signature_for_another_deployment_rejected() {
  let sig = sign_with(
    group_secret,
    attest.message(tag, lookalike_policy, market_id, Yes),
  )
  !run(sig, propose(Yes, sig))
}

test ba2_another_group_rejected() {
  let sig = sign_with(group_secret + 1, msg_for(market_id, Yes))
  !run(sig, propose(Yes, sig))
}

test ba2_instance_of_another_group_rejected() {
  // The same transaction checked by an instance with another group key.
  !run_with(key_of(group_secret + 1), tag, sign(market_id, Yes), base())
}

test ba2_malformed_signature_fails() fail {
  run(#"00", propose(Yes, #"00"))
}

test ba2_g2_point_as_signature_fails() fail {
  let sig = key_of(group_secret)
  run(sig, propose(Yes, sig))
}

// ======================================== BA1: exactly one proposal

test ba1_no_proposal_fails() fail {
  // The market is spent with Veto: there is nothing to attest.
  let tx = Transaction {
    ..base(),
    redeemers: [
      spend(market_ref(), Veto { out_ix: 0 }),
      attest_redeemer(sign(market_id, Yes)),
    ],
  }
  run(sign(market_id, Yes), tx)
}

test ba1_market_only_read_fails() fail {
  let tx = Transaction {
    ..base(),
    inputs: [],
    reference_inputs: [
      input(market_ref(), market_output(attested_market(types.Open))),
    ],
    redeemers: [attest_redeemer(sign(market_id, Yes))],
  }
  run(sign(market_id, Yes), tx)
}

test ba1_two_proposals_fail() fail {
  // One signature cannot cover a second market proposed alongside.
  let second = MarketDatum {
    ..attested_market(types.Open),
    market_id: other_market,
  }
  let r2 = oref(tx_c, 0)
  let tx = Transaction {
    ..base(),
    inputs: [
      input(market_ref(), market_output(attested_market(types.Open))),
      input(r2, market_output(second)),
    ],
    redeemers: [
      spend(market_ref(), ProposeResolution { outcome: Yes, out_ix: 0 }),
      spend(r2, ProposeResolution { outcome: Yes, out_ix: 1 }),
      attest_redeemer(sign(market_id, Yes)),
    ],
  }
  run(sign(market_id, Yes), tx)
}

test ba1_datum_naming_another_market_fails() fail {
  // The datum claims another market id than the beacon it holds.
  let md = MarketDatum {
    ..attested_market(types.Open),
    market_id: other_market,
  }
  let tx = Transaction {
    ..base(),
    inputs: [
      input(
        market_ref(),
        output(vtest.outcome_addr(), beacon_value(market_id), md),
      ),
    ],
  }
  run(sign(other_market, Yes), tx)
}

test ba1_lookalike_beacon_fails() fail {
  let md = attested_market(types.Open)
  let tx = Transaction {
    ..base(),
    inputs: [
      input(
        market_ref(),
        output(
          vtest.outcome_addr(),
          from_lovelace(min_ada) |> assets.add(lookalike_policy, market_id, 1),
          md,
        ),
      ),
    ],
  }
  run(sign(market_id, Yes), tx)
}

test ba1_market_off_the_outcome_address_fails() fail {
  // A copy of the market datum at a key address is not a market.
  let md = attested_market(types.Open)
  let tx = Transaction {
    ..base(),
    inputs: [
      input(market_ref(), output(key_addr(key_b), beacon_value(market_id), md)),
    ],
  }
  run(sign(market_id, Yes), tx)
}

// ======================================== BA3: publish

fn run_publish(c: certificate.Certificate) -> Bool {
  bls_attestor.bls_attestor.publish(
    outcome_hash,
    group_key(),
    tag,
    "",
    c,
    placeholder,
  )
}

test ba3_register() {
  run_publish(
    RegisterCredential { credential: Script(attestor_hash), deposit: Never },
  )
}

test ba3_deregister_rejected() {
  !run_publish(
    UnregisterCredential { credential: Script(attestor_hash), refund: Never },
  )
}

test ba3_delegate_rejected() {
  !run_publish(
    DelegateCredential {
      credential: Script(attestor_hash),
      delegate: DelegateBlockProduction { stake_pool: key_a },
    },
  )
}

// ======================================== the composition, both validators

fn run_outcome(md: MarketDatum, r: OutcomeSpend, tx: Transaction) -> Bool {
  outcome.outcome.spend(
    settings_policy,
    settings_name,
    Some(md),
    r,
    market_ref(),
    tx,
  )
}

test composed_attestation_resolves_market() {
  // The market's validator sees its resolver's withdrawal; the attestor
  // checks the signature on the same transaction.
  let tx = base()
  and {
    run_outcome(
      attested_market(types.Open),
      ProposeResolution { outcome: Yes, out_ix: 0 },
      tx,
    ),
    run(sign(market_id, Yes), tx),
  }
}

test composed_market_rejects_proposal_without_attestor() {
  !run_outcome(
    attested_market(types.Open),
    ProposeResolution { outcome: Yes, out_ix: 0 },
    Transaction { ..base(), withdrawals: [] },
  )
}

test composed_key_resolver_ignores_attestor() {
  // A market resolved by a key still needs that key, attestation or not.
  let md = MarketDatum {
    ..attested_market(types.Open),
    resolver: Single(VerificationKey(key_a)),
  }
  !run_outcome(md, ProposeResolution { outcome: Yes, out_ix: 0 }, base())
}
