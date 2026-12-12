// A market's result as a credential (`when_verdict`). Name the credential
// wherever a contract takes a `Credential`: it authorizes only while the
// market, read by reference, has finally resolved the chosen side, and the
// `then` credential authorizes too. The example the tests run is a
// ContractsLibrary linear vesting grant whose beneficiary is this credential,
// so it vests to `then` only after a milestone market resolves Yes.
// See `when_verdict` in spec/verdict.md §5.

import { type Data, mConStr0, type PlutusScript, referenceInput, type UTxO, withdrawal } from "@meshsdk/core";
import { claimParts, registerWithdrawalScript, type VestingDatum } from "@contracts-library/meshjs";

import { type Action, authParts, type AuthSpec, lowerBound, type VerdictContext } from "./parts.js";
import { effective, type MarketUtxo } from "./readers.js";
import { whenVerdictScript } from "./scripts.js";
import type { Credential, MarketDatum, Outcome } from "./types.js";

export interface WhenVerdictParams {
  /** The market whose result gates the credential. */
  marketId: string;
  /** The result it waits for. */
  side: Outcome;
  /** Who must also authorize once the result is in. */
  then: Credential;
}

export interface WhenVerdictScripts {
  params: WhenVerdictParams;
  script: PlutusScript;
  hash: string;
  rewardAddress: string;
  /** The credential to name in another contract's datum. */
  credential: Credential;
}

const UNIT: Data = mConStr0([]);

/** The `when_verdict` instance for one market, side and `then`. */
export function whenVerdictScripts(ctx: VerdictContext, params: WhenVerdictParams): WhenVerdictScripts {
  const s = whenVerdictScript(ctx.scripts.outcome.hash, params.marketId, params.side, params.then, ctx.scripts.params.networkId);
  return { params, script: s.script, hash: s.hash, rewardAddress: s.rewardAddress, credential: { kind: "script", hash: s.hash } };
}

/** Register the credential's reward address once, so its withdraw-0 can run. */
export function registerWhenVerdictParts(w: WhenVerdictScripts): Action {
  return { parts: [registerWithdrawalScript(w.script)], window: {} };
}

/**
 * From when the market proves `side`, as the script reads it at the lower
 * bound: null when it does not (yet) point that way. A result already
 * decided proves from any time; a proposal from the end of its challenge
 * window; a dispute nobody decides, Void from its deadline. A market that
 * times out Open has no result here, as on chain.
 */
export function provableFrom(md: MarketDatum, side: Outcome): number | null {
  const s = md.status;
  switch (s.kind) {
    case "Decided":
      return s.outcome === side ? Number.MIN_SAFE_INTEGER : null;
    case "Proposed":
      return s.outcome === side ? s.finalizeAfter : null;
    case "Disputed":
      return side === "Void" ? s.decideBy : null;
    case "Open":
      return null;
  }
}

/**
 * The credential acting: its withdraw-0, the market read by reference, and
 * `then`'s own authorization, valid from when the result is provable.
 * Compose it with the action the credential approves.
 */
export function whenVerdictAuth(ctx: VerdictContext, w: WhenVerdictScripts, p: { market: MarketUtxo; then: AuthSpec; now: number }): Action {
  if (p.market.datum.marketId.toLowerCase() !== w.params.marketId.toLowerCase()) {
    throw new Error(`when_verdict: that is market ${p.market.datum.marketId}, not ${w.params.marketId}`);
  }
  const from = provableFrom(p.market.datum, w.params.side);
  if (from === null) {
    throw new Error(`when_verdict: market ${w.params.marketId} does not point to ${w.params.side}`);
  }
  const lo = lowerBound(p.now, from);
  const e = effective(p.market.datum.status, p.market.datum.resolutionTimeout, lo);
  if (e.kind !== "Final" || e.outcome !== w.params.side) {
    throw new Error(`when_verdict: market ${w.params.marketId} has no final ${w.params.side} result yet`);
  }
  return {
    parts: [
      referenceInput({ utxo: p.market.utxo }),
      withdrawal.plutus({ script: w.script, redeemer: { data: UNIT }, amount: "all", label: "when_verdict" }),
      ...authParts(ctx, p.then),
    ],
    window: { from: lo },
  };
}

/**
 * Claim from a ContractsLibrary linear vesting grant whose beneficiary is
 * `w.credential`: the library's claim with its authorizer left to us, plus
 * the credential acting. The vested amount is computed at the lower bound.
 */
export function claimVestingOnVerdictParts(
  ctx: VerdictContext,
  w: WhenVerdictScripts,
  p: { vestingUtxo: UTxO; datum: VestingDatum; market: MarketUtxo; then: AuthSpec; now: number },
): Action {
  if (p.datum.beneficiary.kind !== "script" || p.datum.beneficiary.hash.toLowerCase() !== w.hash.toLowerCase()) {
    throw new Error("when_verdict: the grant's beneficiary is not this credential");
  }
  const auth = whenVerdictAuth(ctx, w, p);
  if (p.datum.startTime > p.now) {
    throw new Error(`Not valid yet: the grant starts vesting at ${new Date(p.datum.startTime).toISOString()}`);
  }
  const validFrom = Math.max(auth.window.from!, p.datum.startTime);
  return {
    parts: [claimParts({ vestingUtxo: p.vestingUtxo, datum: p.datum, validFrom, authorizer: { manual: true } }), ...auth.parts],
    window: { from: validFrom },
  };
}
