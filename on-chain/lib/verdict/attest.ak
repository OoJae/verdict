//// Attestations for `bls_attestor`: a BLS12-381 signature, in the
//// minimal-signature-size variant, over one market's outcome.
////
//// - The signature is a 48-byte compressed G1 point; the group's public key a
////   96-byte compressed G2 point.
//// - The message is hashed to G1 with the basic scheme's domain separation
////   tag (`BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_`).
//// - A t-of-n attestor group holds Shamir shares of one secret key. Any t
////   partial signatures combine off-chain into the group's signature, so the
////   chain checks one signature against one key, whatever t and n are.
////
//// See `bls_attestor` in spec/verdict.md §5.

use aiken/crypto.{blake2b_256}
use aiken/crypto/bls12_381.{domain_separation_tag_nul}
use aiken/crypto/bls12_381/g1
use aiken/crypto/bls12_381/g2
use aiken/crypto/bls12_381/pairing
use aiken/primitive/bytearray
use cardano/assets.{PolicyId}
use verdict/types.{No, Outcome, VoidOutcome, Yes}

/// One byte per outcome: 0 Yes, 1 No, 2 Void.
pub fn outcome_tag(outcome: Outcome) -> ByteArray {
  when outcome is {
    Yes -> #"00"
    No -> #"01"
    VoidOutcome -> #"02"
  }
}

/// What the group signs: `blake2b_256(network_tag ‖ outcome_policy ‖
/// market_id ‖ outcome_tag)`. The outcome policy and the network tag keep an
/// attestation from being replayed on another deployment or network.
pub fn message(
  network_tag: ByteArray,
  outcome_policy: PolicyId,
  market_id: ByteArray,
  outcome: Outcome,
) -> ByteArray {
  blake2b_256(
    network_tag
      |> bytearray.concat(outcome_policy)
      |> bytearray.concat(market_id)
      |> bytearray.concat(outcome_tag(outcome)),
  )
}

/// `e(signature, g2) == e(H(message), public_key)`. Decompressing a malformed
/// point, or one outside its subgroup, fails the script.
pub fn verify(
  public_key: ByteArray,
  message: ByteArray,
  signature: ByteArray,
) -> Bool {
  pairing.final_exponentiation(
    pairing.miller_loop(g1.decompress(signature), g2.generator),
    pairing.miller_loop(
      g1.hash_to_group(message, domain_separation_tag_nul),
      g2.decompress(public_key),
    ),
  )
}

// A 3-of-5 vector made with @noble/curves 2.5.0: the group key, and the
// signature combined from the partial signatures of attestors 1, 3 and 5.
const vector_pk: ByteArray =
  #"8bcc2b5c37cc55dbb58dfbd7795deb97c464ab86ae0c6abe01a2e56b4e86c028e8d5f49b28dabf776fc410c9b378f6fe032faeb8ad014190fbe26cf39ad740ccc5194873d48d9b97738cd7eebe6f1006ea521fe0dc8188be0af1a39ad6282afe"

const vector_sig: ByteArray =
  #"ac3d2468ec8dea33a03a1fc9cfdf6e6aa48b083b04eca77d332032dac61e70a82aea3d23b8c1d8bd9d37e01fb7fea38b"

const vector_msg: ByteArray = "verdict test vector"

test verify_noble_threshold_vector() {
  verify(vector_pk, vector_msg, vector_sig)
}

test verify_rejects_another_message() {
  !verify(vector_pk, "verdict test vectoR", vector_sig)
}

test verify_rejects_another_key() {
  !verify(g2.compress(g2.generator), vector_msg, vector_sig)
}

test verify_fails_on_a_malformed_signature() fail {
  verify(vector_pk, vector_msg, #"00")
}

test outcome_tags_are_distinct() {
  and {
    outcome_tag(Yes) != outcome_tag(No),
    outcome_tag(No) != outcome_tag(VoidOutcome),
    outcome_tag(Yes) != outcome_tag(VoidOutcome),
  }
}

test message_binds_every_field() {
  let base = message("verdict-preprod", #"aa", #"bb", Yes)
  and {
    base != message("verdict-mainnet", #"aa", #"bb", Yes),
    base != message("verdict-preprod", #"ab", #"bb", Yes),
    base != message("verdict-preprod", #"aa", #"bc", Yes),
    base != message("verdict-preprod", #"aa", #"bb", No),
  }
}

// The off-chain SDK's vector (off-chain/src/verdict/attestor.test.ts checks
// the same bytes): the group dealt from the seed "verdict attestor test seed"
// at 3 of 5, attesting Yes for market #"bb..bb" of outcome policy #"aa..aa"
// on the network "verdict-test".
test verify_offchain_sdk_vector() {
  let msg = message(
    "verdict-test",
    #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    Yes,
  )
  and {
    msg == #"320c6d080c4679e2179c3a731907e34b3a7ee8074492256539adbf01e57ddc91",
    verify(
      #"8ff29699b52cb77b1451d6a8bb9e85ab43d47f5e30acccab408d28c33f83eb3bcbbe5866250c638adc91348e6ae5473213aae9d14fc0f3356e9deb613aed9836f15a59369f4b40c7f21ae84253e9b6aac3fc0a9015bc52106d6c147cf497a28f",
      msg,
      #"a962a06ed4a568bf6a932ce56c4d190cd832fce1ca76cb967cef3164722b19d897d94212f28423345bc6f760e290b83c",
    ),
  }
}

test outcome_tags_match_the_spec() {
  // spec §5 bls_attestor: `00` Yes, `01` No, `02` Void (the off-chain signer
  // uses the same bytes).
  and {
    outcome_tag(Yes) == #"00",
    outcome_tag(No) == #"01",
    outcome_tag(VoidOutcome) == #"02",
  }
}
