// Attestations for `bls_attestor` (L3): BLS12-381 threshold signatures over
// a market's outcome.
//
// A group of `n` attestors holds Shamir shares of one secret key; the group's
// public key is a parameter of its `bls_attestor` instance. Each attestor
// signs with its share; any `t` partial signatures combine (Lagrange
// interpolation at 0) into the signature the group's key would make, which
// the validator checks with one pairing equation.
//
// Minimal-signature-size variant, as on chain (on-chain/lib/verdict/attest.ak):
// 48-byte compressed G1 signatures, 96-byte compressed G2 public keys, and the
// basic scheme's hash-to-G1 tag. Pure TypeScript over @noble/curves, so the
// frontend can verify an attestation too.

import { bls12_381 as bls } from "@noble/curves/bls12-381.js";
import { blake2b } from "@noble/hashes/blake2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import type { Outcome } from "./types.js";

const sigs = bls.shortSignatures;
const ORDER = bls.fields.Fr.ORDER;

/** The hash-to-G1 tag of the basic scheme, the same as Aiken's `domain_separation_tag_nul`. */
export const ATTEST_DST = "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_";

/** One byte per outcome, as `attest.outcome_tag` on chain. */
export const OUTCOME_TAG: Record<Outcome, string> = { Yes: "00", No: "01", Void: "02" };

const mod = (a: bigint) => ((a % ORDER) + ORDER) % ORDER;

function powMod(base: bigint, exp: bigint): bigint {
  let result = 1n;
  let b = mod(base);
  for (let e = exp; e > 0n; e >>= 1n) {
    if (e & 1n) result = mod(result * b);
    b = mod(b * b);
  }
  return result;
}

const inverse = (a: bigint) => powMod(a, ORDER - 2n);

/** A scalar as the 32-byte big-endian secret key noble expects. */
function scalarBytes(k: bigint): Uint8Array {
  const v = mod(k);
  if (v === 0n) throw new Error("A zero scalar is not a secret key");
  return hexToBytes(v.toString(16).padStart(64, "0"));
}

const bytesToBigint = (b: Uint8Array) => BigInt(`0x${bytesToHex(b) || "0"}`);
const utf8 = (s: string) => new TextEncoder().encode(s);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The network tag as the hex parameter of `bls_attestor`. */
export const networkTagHex = (tag: string) => bytesToHex(utf8(tag));

/**
 * What the group signs for `outcome` on `marketId`:
 * `blake2b_256(network_tag ‖ outcome_policy ‖ market_id ‖ tag(outcome))`.
 */
export function attestationMessage(networkTag: string, outcomePolicy: string, marketId: string, outcome: Outcome): Uint8Array {
  return blake2b(
    concat(utf8(networkTag), hexToBytes(outcomePolicy.toLowerCase()), hexToBytes(marketId.toLowerCase()), hexToBytes(OUTCOME_TAG[outcome])),
    { dkLen: 32 },
  );
}

const hashed = (msg: Uint8Array) => sigs.hash(msg, ATTEST_DST);

/** The compressed G2 public key of a secret scalar. */
export function publicKeyOf(secret: bigint): string {
  return sigs.getPublicKey(scalarBytes(secret)).toHex(true);
}

/** One attestor's partial signature: the message signed with its share. */
export function partialSign(share: bigint, msg: Uint8Array): string {
  return sigs.Signature.toHex(sigs.sign(hashed(msg), scalarBytes(share)));
}

/**
 * Refuse a group key the chain would accept for every message. `bls_attestor`
 * checks one pairing against the key it is parameterised with; with the G2
 * identity as that key the G1 identity "signs" any market and outcome. The
 * key must also be a valid compressed G2 point in the prime-order subgroup.
 */
export function assertGroupKey(publicKey: string): void {
  let p: InstanceType<typeof bls.G2.Point>;
  try {
    p = bls.G2.Point.fromHex(publicKey);
    p.assertValidity();
  } catch {
    throw new Error("The attestor group key is not a valid compressed G2 point");
  }
  if (p.equals(bls.G2.Point.ZERO)) throw new Error("The attestor group key is the G2 identity, which verifies any message");
}

/** Check a signature against a compressed G2 key (a group key or one attestor's share key). */
export function verifyAttestation(publicKey: string, msg: Uint8Array, signature: string): boolean {
  try {
    return sigs.verify(sigs.Signature.fromHex(signature), hashed(msg), bls.G2.Point.fromHex(publicKey));
  } catch {
    return false;
  }
}

/** The Lagrange coefficient at 0 of share `i` among the shares `ids`. */
function lagrangeAtZero(i: number, ids: number[]): bigint {
  let num = 1n;
  let den = 1n;
  for (const j of ids) {
    if (j === i) continue;
    num = mod(num * BigInt(j));
    den = mod(den * BigInt(j - i));
  }
  return mod(num * inverse(den));
}

/**
 * Combine partial signatures from distinct attestors (1-based share indices)
 * into one signature. With at least `t` valid partials it is the group's
 * signature; with fewer it is not.
 */
export function combinePartials(partials: { index: number; signature: string }[]): string {
  const ids = partials.map((p) => p.index);
  if (ids.length === 0) throw new Error("No partial signatures to combine");
  if (new Set(ids).size !== ids.length || ids.some((i) => !Number.isInteger(i) || i < 1)) {
    throw new Error("Partial signatures need distinct share indices from 1");
  }
  const points = partials.map((p) => sigs.Signature.fromHex(p.signature).multiply(lagrangeAtZero(p.index, ids)));
  return sigs.Signature.toHex(points.reduce((a, b) => a.add(b)));
}

/** A t-of-n sharing of one secret: the group key and each attestor's share and share key. */
export interface AttestorSharing {
  threshold: number;
  size: number;
  groupKey: string;
  /** shares[i - 1] is attestor i's secret share, f(i). */
  shares: bigint[];
  /** shareKeys[i - 1] is attestor i's public key, to check its partial signatures. */
  shareKeys: string[];
}

/**
 * Deal a t-of-n sharing from `seed` (a dealer's secret). The polynomial's
 * coefficients are `blake2b(seed ‖ "coefficient" ‖ k)` reduced mod the group
 * order, so the same seed always deals the same group. A real group would
 * run a distributed key generation instead, so no one ever holds the key.
 */
export function dealSharing(seed: Uint8Array, threshold: number, size: number): AttestorSharing {
  if (!Number.isInteger(threshold) || !Number.isInteger(size) || threshold < 1 || size < threshold || size > 255) {
    throw new Error(`Invalid sharing: ${threshold} of ${size}`);
  }
  const coefficients = Array.from({ length: threshold }, (_, k) =>
    mod(bytesToBigint(blake2b(concat(seed, utf8("coefficient"), new Uint8Array([k])), { dkLen: 32 }))),
  );
  if (coefficients[0] === 0n) throw new Error("Degenerate seed");
  const f = (x: number) => coefficients.reduceRight((acc, c) => mod(acc * BigInt(x) + c), 0n);
  const shares = Array.from({ length: size }, (_, i) => f(i + 1));
  return {
    threshold,
    size,
    groupKey: publicKeyOf(coefficients[0]!),
    shares,
    shareKeys: shares.map(publicKeyOf),
  };
}
