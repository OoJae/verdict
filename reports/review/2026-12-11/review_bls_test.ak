//// Review of 2026-12-11: proof tests. Kept outside on-chain/ so `aiken check`
//// does not compile them; reports/review/2026-12-11.md says how to run them.
////
//// Review proofs for bls_attestor (L3) and the presence-only withdraw-0
//// authorization `outcome` relies on.

use aiken/crypto/bls12_381/g1
use aiken/crypto/bls12_381/g2
use aiken/crypto/bls12_381.{domain_separation_tag_nul}
use aiken/crypto/bls12_381/scalar
use aiken/interval
use bls_attestor
use cardano/address.{Script}
use cardano/assets.{add, from_asset, from_lovelace}
use cardano/transaction.{
  OutputReference, Redeemer, ScriptPurpose, Spend, Transaction, Withdraw,
  placeholder,
}
use contracts_library/dao/types.{EndProposal} as dao_types
use outcome
use resolve_effect
use verdict/attest
use verdict/fixtures.{market_id, open_market, outcome_hash, settings_name, settings_policy}
use verdict/types.{
  MarketDatum, No, Outcome, OutcomeSpend, PerOutcome, ProposeResolution,
  Proposed, Single, VoidOutcome, Yes,
}
use verdict/vtest.{input, market_output, min_ada, oref, output, plain_output, tx_a, tx_b, tx_c}

const attestor_hash: ByteArray =
  #"babababababababababababababababababababababababababababa"

const tag: ByteArray = "verdict-preprod"

const group_secret: Int =
  0x2f1c0b3e9a8d7c6b5a49382716051423e2d1c0b9a8f7e6d5c4b3a29180706050

fn group_key() -> ByteArray {
  g2.compress(g2.scale(g2.generator, scalar.from_int(group_secret)))
}

fn sign(m: ByteArray, o: Outcome) -> ByteArray {
  g1.compress(
    g1.scale(
      g1.hash_to_group(attest.message(tag, outcome_hash, m, o), domain_separation_tag_nul),
      scalar.from_int(group_secret),
    ),
  )
}

fn spend(r: OutputReference, s: OutcomeSpend) -> Pair<ScriptPurpose, Redeemer> {
  let d: Data = s
  Pair(Spend(r), d)
}

fn attested(md: MarketDatum) -> MarketDatum {
  MarketDatum { ..md, resolver: Single(Script(attestor_hash)) }
}

// ------------------------------------------------- identity group key (L1)

// A group key equal to the G2 identity makes the G1 identity a valid
// signature on EVERY message: any market, any outcome. Nothing on chain
// rejects such a parameter.
test review_identity_group_key_accepts_identity_signature() {
  let id_key = g2.compress(g2.zero)
  let id_sig = g1.compress(g1.zero)
  let md = attested(open_market())
  let r = oref(tx_b, 0)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [input(r, market_output(md))],
      outputs: [
        market_output(MarketDatum { ..md, status: Proposed { outcome: No, finalize_after: 1_600 } }),
      ],
      redeemers: [spend(r, ProposeResolution { outcome: No, out_ix: 0 })],
      withdrawals: [Pair(Script(attestor_hash), 0)],
      validity_range: interval.between(1_000, 1_500),
    }
  bls_attestor.bls_attestor.withdraw(outcome_hash, id_key, tag, id_sig, Script(attestor_hash), tx)
}

// ------------------------- one attestation, a market of another deployment (I1)

/// Another deployment's outcome script (different settings => different hash).
const outcome2_hash: ByteArray =
  #"0000000000000000000000000000000000000000000000000000002f"

// D1 market M1 is proposed Yes with the group's real attestation. In the same
// transaction, a market M2 of deployment D2, whose resolver names D1's
// attestor instance, is proposed No with no attestation of its own. The D1
// instance only looks at D1's outcome address, so it sees one proposal and
// accepts; D2's outcome sees the withdrawal and accepts.
test review_foreign_deployment_market_piggybacks() {
  let m1 = attested(open_market())
  let m2_id = #"2222222222222222222222222222222222222222222222222222222222222222"
  let m2 = MarketDatum { ..attested(open_market()), market_id: m2_id }
  let r1 = oref(tx_b, 0)
  let r2 = oref(tx_c, 0)
  let addr2 = address.from_script(outcome2_hash)
  let m2_out = output(addr2, from_lovelace(min_ada) |> add(outcome2_hash, m2_id, 1), m2)
  let m2_next =
    output(
      addr2,
      from_lovelace(min_ada) |> add(outcome2_hash, m2_id, 1),
      MarketDatum { ..m2, status: Proposed { outcome: No, finalize_after: 1_600 } },
    )
  let sig = sign(market_id, Yes)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [input(r1, market_output(m1)), input(r2, m2_out)],
      outputs: [
        market_output(MarketDatum { ..m1, status: Proposed { outcome: Yes, finalize_after: 1_600 } }),
        m2_next,
      ],
      redeemers: [
        spend(r1, ProposeResolution { outcome: Yes, out_ix: 0 }),
        spend(r2, ProposeResolution { outcome: No, out_ix: 1 }),
        Pair(Withdraw(Script(attestor_hash)), {
            let d: Data = sig
            d
          }),
      ],
      withdrawals: [Pair(Script(attestor_hash), 0)],
      validity_range: interval.between(1_000, 1_500),
    }
  and {
    bls_attestor.bls_attestor.withdraw(outcome_hash, group_key(), tag, sig, Script(attestor_hash), tx),
    // D2's outcome validator (its own hash comes from the spent input).
    outcome.outcome.spend(
      settings_policy,
      settings_name,
      Some(m2),
      ProposeResolution { outcome: No, out_ix: 1 },
      r2,
      tx,
    ),
  }
}

// ------------------------------ one poll, a "mirror" market of the same deployment (I2)

const proposal_policy: ByteArray =
  #"50505050505050505050505050505050505050505050505050505050"

const yes_effect: ByteArray =
  #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"

// Market B (same deployment) names A's YES effect as a Single resolver. When
// A's poll is ended with YES (or, via RE2b, any later poll won by A's YES
// effect once A is no longer Open), whoever builds that transaction may also
// propose B with ANY outcome.
test review_mirror_market_any_outcome() {
  let a =
    MarketDatum {
      ..open_market(),
      resolver: PerOutcome { yes: Script(yes_effect), no: Script(#"e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2"), void: Script(#"e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3") },
      status: Proposed { outcome: No, finalize_after: 1_300 },
    }
  let b_id = #"3333333333333333333333333333333333333333333333333333333333333333"
  let b = MarketDatum { ..open_market(), market_id: b_id, resolver: Single(Script(yes_effect)) }
  let pr = oref(tx_a, 3)
  let rb = oref(tx_c, 0)
  let end: Data = EndProposal { winner: Some(yes_effect) }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        input(pr, plain_output(address.from_script(proposal_policy), from_lovelace(min_ada) |> add(proposal_policy, "poll", 1))),
        input(rb, market_output(b)),
      ],
      // A is only read (RE2b): it was already proposed.
      reference_inputs: [input(oref(tx_b, 0), market_output(a))],
      outputs: [
        market_output(MarketDatum { ..b, status: Proposed { outcome: VoidOutcome, finalize_after: 1_600 } }),
      ],
      mint: from_asset(proposal_policy, "poll", -1),
      redeemers: [Pair(Spend(pr), end), spend(rb, ProposeResolution { outcome: VoidOutcome, out_ix: 0 })],
      withdrawals: [Pair(Script(yes_effect), 0)],
      validity_range: interval.between(1_200, 1_500),
    }
  and {
    resolve_effect.resolve_effect.withdraw(proposal_policy, outcome_hash, market_id, Yes, "", Script(yes_effect), tx),
    outcome.outcome.spend(
      settings_policy,
      settings_name,
      Some(b),
      ProposeResolution { outcome: VoidOutcome, out_ix: 0 },
      rb,
      tx,
    ),
  }
}
