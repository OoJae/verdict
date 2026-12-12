// The hosted resolver: the credential markets name when the hosted keeper
// (off-chain/src/keepers/hosted.ts, docs/keeper.md) is to propose their
// result. Browser-safe.
//
// It is a native script that requires one signature, the keeper's key:
// `Script(blake2b_224(0x00 ‖ native_script(sig keeper_key_hash)))`. A script
// credential rather than the key itself, because CreateMarket requires the
// signature of every resolver *key* (C11) but names a script without its
// consent: the deployer (or anyone) can open a keeper-resolved market knowing
// only the keeper's public key hash. Proposing still needs the keeper's key:
// `is_authorized` accepts a script credential only through its withdrawal,
// and the native script's withdrawal only with that key's signature. So the
// withdrawal needs the script's reward address registered, once (the keeper
// registers it itself; the deposit comes back to whoever deregisters it,
// which again needs the keeper's key).

import { type NativeScript, resolveNativeScriptHash, serializeRewardAddress } from "@meshsdk/core";

import type { AuthSpec } from "./parts.js";
import type { Credential, MarketDatum } from "./types.js";

export type HostedResolver = {
  /** The keeper's payment key hash, the one key the script requires. */
  keyHash: string;
  script: NativeScript;
  /** The script hash: the credential a keeper-resolved market names as its resolver. */
  hash: string;
  /** Where the script's withdraw-0 is taken from; registered once, before any proposal. */
  rewardAddress: string;
};

const KEY_HASH = /^[0-9a-f]{56}$/;

/** The hosted resolver credential of the keeper whose payment key hash is `keyHash`. */
export function hostedResolver(keyHash: string, networkId: 0 | 1 = 0): HostedResolver {
  const k = keyHash.toLowerCase();
  if (!KEY_HASH.test(k)) throw new Error(`Not a key hash: ${keyHash} (28 bytes of hex)`);
  const script: NativeScript = { type: "sig", keyHash: k };
  const hash = resolveNativeScriptHash(script);
  return { keyHash: k, script, hash, rewardAddress: serializeRewardAddress(hash, true, networkId) };
}

/** The credential a market names to be resolved by this keeper. */
export function hostedResolverCredential(h: HostedResolver): Credential {
  return { kind: "script", hash: h.hash };
}

/** How the keeper authorizes a proposal: the script's withdrawal, signed by its one key. */
export function hostedResolverAuth(h: HostedResolver): AuthSpec {
  return { kind: "native", script: h.script, signers: [h.keyHash] };
}

/** Whether `md` names this keeper's hosted resolver as its (single) resolver. */
export function resolvedBy(md: MarketDatum, h: HostedResolver): boolean {
  return md.resolver.kind === "single" && md.resolver.credential.kind === "script" && md.resolver.credential.hash === h.hash;
}
