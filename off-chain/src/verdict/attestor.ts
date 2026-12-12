// Attestor-resolved markets (L3): transaction parts.
//
// A market whose resolver is `Single(Script(bls_attestor))` is resolved by
// the attestor group: the transaction that proposes its outcome runs the
// group's instance as a withdraw-0, with the group's signature over the
// market and outcome as the redeemer. Anyone may submit an attestation.

import { type PartEntry, type PlutusScript, withdrawal } from "@meshsdk/core";
import { registerWithdrawalScript } from "@contracts-library/meshjs";
import { assertGroupKey, attestationMessage, networkTagHex, verifyAttestation } from "./attest.js";
import { type Action, createMarketParts, proposeResolutionParts, type VerdictContext } from "./parts.js";
import type { MarketUtxo } from "./readers.js";
import { attestorResolver, blsAttestorScript } from "./scripts.js";
import type { MarketDatum, Outcome } from "./types.js";

/** What identifies an attestor group on chain. */
export interface AttestorGroupParams {
  /** The group's 96-byte compressed G2 public key (hex). */
  groupKey: string;
  /** Keeps attestations to one network, such as "verdict-preprod". */
  networkTag: string;
  threshold: number;
  size: number;
}

export interface AttestorScripts {
  params: AttestorGroupParams;
  script: PlutusScript;
  hash: string;
  rewardAddress: string;
}

/** The group's `bls_attestor` instance for this deployment's outcome policy. */
export function attestorScripts(ctx: VerdictContext, params: AttestorGroupParams): AttestorScripts {
  assertGroupKey(params.groupKey);
  const s = blsAttestorScript(ctx.scripts.outcome.hash, params.groupKey, networkTagHex(params.networkTag), ctx.scripts.params.networkId);
  return { params, script: s.script, hash: s.hash, rewardAddress: s.rewardAddress };
}

/** Register the group's withdraw-0 credential, once, before any proposal. */
export function registerAttestorParts(attestor: AttestorScripts): Action {
  return { parts: [registerWithdrawalScript(attestor.script)], window: {} };
}

/** Is this market resolved by the attestor group? */
export function isAttestedMarket(md: MarketDatum, attestor: Pick<AttestorScripts, "hash">): boolean {
  return (
    md.resolver.kind === "single" &&
    md.resolver.credential.kind === "script" &&
    md.resolver.credential.hash.toLowerCase() === attestor.hash.toLowerCase()
  );
}

/** Create a market resolved by the attestor group. */
export function createAttestedMarketParts(
  ctx: VerdictContext,
  attestor: AttestorScripts,
  p: Omit<Parameters<typeof createMarketParts>[1], "knownScriptResolvers" | "allowUnverifiedResolver">,
): ReturnType<typeof createMarketParts> {
  return createMarketParts(ctx, {
    ...p,
    terms: { ...p.terms, resolver: attestorResolver(attestor.hash) },
    knownScriptResolvers: [attestor.hash],
  });
}

/** The message the group signs to propose `outcome` on `market`. */
export function attestationFor(ctx: VerdictContext, attestor: AttestorScripts, marketId: string, outcome: Outcome): Uint8Array {
  return attestationMessage(attestor.params.networkTag, ctx.scripts.outcome.hash, marketId, outcome);
}

/** The attestor's withdraw-0 with `signature` as its redeemer. */
export function attestorWithdrawal(attestor: AttestorScripts, signature: string): PartEntry {
  return withdrawal.plutus({ script: attestor.script, redeemer: { data: signature }, amount: "all", label: "attestor" });
}

/**
 * Propose `outcome` on an attestor-resolved market with the group's
 * signature. The signature is checked here, before building, so a bad one fails before
 * it costs a submission.
 */
export function attestedProposeParts(
  ctx: VerdictContext,
  attestor: AttestorScripts,
  p: { market: MarketUtxo; outcome: Outcome; signature: string; now: number; ttlMs?: number; skipCheck?: boolean },
): ReturnType<typeof proposeResolutionParts> {
  const md = p.market.datum;
  if (!isAttestedMarket(md, attestor)) throw new Error("This market is not resolved by the attestor group");
  if (!p.skipCheck && !verifyAttestation(attestor.params.groupKey, attestationFor(ctx, attestor, md.marketId, p.outcome), p.signature)) {
    throw new Error(`The signature is not the group's attestation of ${p.outcome} on this market`);
  }
  return proposeResolutionParts(ctx, {
    market: p.market,
    outcome: p.outcome,
    auth: { kind: "parts", parts: [attestorWithdrawal(attestor, p.signature)] },
    now: p.now,
    ttlMs: p.ttlMs,
  });
}
