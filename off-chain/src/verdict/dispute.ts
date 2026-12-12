// Open disputes: a guardian credential (`dispute`) that lets anyone veto a
// proposed result by locking a bond. An arbiter, the credential that would
// otherwise be the guardian, then decides. Overturned: the bond goes back.
// Confirmed: it goes to the Cardano treasury. Silence: near the end of the
// window anyone lets the proposal stand, and the bond goes back.
// See `dispute` in spec/verdict.md §5.

import {
  type Data,
  donation,
  type IFetcher,
  mConStr0,
  mConStr1,
  mConStr2,
  mint,
  output,
  type PartEntry,
  type PlutusScript,
  referenceInput,
  spend,
  type UTxO,
  withdrawal,
} from "@meshsdk/core";
import { registerWithdrawalScript } from "@contracts-library/meshjs";

import { decodeBond, outcomeToData, outRefToData, plutusAddressFromBech32, plutusAddressToBech32, plutusAddressToData } from "./codec.js";
import { type Action, arbitrateParts, authParts, type AuthSpec, DEFAULT_TTL_MS, guardianAuth, lowerBound, upperBound, type VerdictContext, vetoParts } from "./parts.js";
import { type MarketUtxo, quantityOf } from "./readers.js";
import { disputeScript } from "./scripts.js";
import type { Bond, Credential, MarketDatum, OutRef, PlutusAddress } from "./types.js";

/** Whoever settles a forfeited bond keeps this much (verdict/dispute.settle_tip). */
export const SETTLE_TIP = 2_000_000n;
/** The arbiter has the window to itself except for its last third (verdict/dispute.silent_share). */
export const SILENT_SHARE = 3;

export interface DisputeParams {
  /** Who decides disputes. */
  arbiter: Credential;
  /** Lovelace a challenger locks. */
  bond: bigint;
}

export interface DisputeScripts {
  params: DisputeParams;
  script: PlutusScript;
  /** The guardian credential's hash, and the bond token's policy. */
  hash: string;
  /** Where bonds are locked. */
  address: string;
  rewardAddress: string;
}

export type BondUtxo = { utxo: UTxO; bond: Bond; lovelace: bigint };

/** The `dispute` instance for this deployment's outcome policy. */
export function disputeScripts(ctx: VerdictContext, params: DisputeParams): DisputeScripts {
  const s = disputeScript(ctx.scripts.outcome.hash, params.arbiter, params.bond, ctx.scripts.params.networkId);
  return { params, script: s.script, hash: s.hash, address: s.address, rewardAddress: s.rewardAddress };
}

/** Register the guardian's withdraw-0 credential, once, before its first use. */
export function registerDisputeParts(d: DisputeScripts): Action {
  return { parts: [registerWithdrawalScript(d.script)], window: {} };
}

/** Can anyone dispute this market's result with a bond? */
export function isDisputable(md: MarketDatum, d: Pick<DisputeScripts, "hash">): boolean {
  return md.guardian.kind === "script" && md.guardian.hash.toLowerCase() === d.hash.toLowerCase();
}

/** From when anyone may let the proposal stand, if the arbiter has not decided. */
export function standFrom(md: MarketDatum): number | null {
  return md.status.kind === "Disputed" ? md.status.decideBy - Math.floor(md.challengeWindow / SILENT_SHARE) : null;
}

// ------------------------------------------------------------------ data

export const bondToData = (b: Bond): Data =>
  mConStr0([b.marketId, plutusAddressToData(b.challenger), outcomeToData(b.proposed), b.claimDeadline]);
export const bondReturnTag = (ref: OutRef): Data => mConStr0([outRefToData(ref)]);
const VOID: Data = mConStr0([]);

const challengeAction = (bondIx: number): Data => mConStr0([bondIx]);
const ruleAction: Data = mConStr1([]);
const standAction = (returnIx: number): Data => mConStr2([returnIx]);
const settleSpend = (marketIx: number, returnIx: number): Data => mConStr0([marketIx, returnIx]);
const stoodSpend: Data = mConStr1([]);
const expireSpend = (returnIx: number): Data => mConStr2([returnIx]);

// ------------------------------------------------------------------ readers

/**
 * Every genuine bond: it holds the token a challenge minted. Anything else at
 * the address was planted there and can never be spent.
 */
export async function listBonds(fetcher: IFetcher, d: Pick<DisputeScripts, "address" | "hash">, marketId?: string): Promise<BondUtxo[]> {
  const out: BondUtxo[] = [];
  for (const utxo of await fetcher.fetchAddressUTxOs(d.address)) {
    if (utxo.output.address !== d.address || !utxo.output.plutusData) continue;
    let bond: Bond;
    try {
      bond = decodeBond(utxo.output.plutusData);
    } catch {
      continue;
    }
    if (quantityOf(utxo, d.hash + bond.marketId) !== 1n) continue;
    if (marketId !== undefined && bond.marketId !== marketId.toLowerCase()) continue;
    out.push({ utxo, bond, lovelace: quantityOf(utxo, "lovelace") });
  }
  return out;
}

export type BondFate = "returned" | "forfeited" | "pending";

/** What settling a bond would do at `now`, given its market (null once the market is retired). */
export function bondFate(b: Bond, md: MarketDatum | null, now: number): BondFate {
  if (now > b.claimDeadline) return "returned";
  if (md?.status.kind === "Decided") return md.status.outcome === b.proposed ? "forfeited" : "returned";
  if (md?.status.kind === "Disputed" && now >= md.status.decideBy) return "forfeited";
  return "pending";
}

// ------------------------------------------------------------------ parts

const run = (d: DisputeScripts, redeemer: Data | ((tx: { output(label: string): number }) => Data)): PartEntry =>
  withdrawal.plutus({ script: d.script, redeemer: { data: redeemer as never }, amount: "all", label: "dispute" });

const burnToken = (d: DisputeScripts, marketId: string): PartEntry =>
  mint.plutus({ script: d.script, redeemer: { data: VOID }, assets: { [marketId]: -1n }, label: "bondToken" });

const spendBond = (d: DisputeScripts, b: BondUtxo, redeemer: unknown): PartEntry =>
  spend.plutus({ utxo: b.utxo, script: d.script, redeemer: { data: redeemer as never }, datum: "inline", label: "bond" });

const RETURN = "bondReturn";
const returnBond = (ctx: VerdictContext, b: BondUtxo): PartEntry =>
  output({
    label: RETURN,
    address: plutusAddressToBech32(b.bond.challenger, ctx.scripts.params.networkId),
    value: { lovelace: b.lovelace },
    datum: { type: "inline", data: bondReturnTag(b.utxo.input) },
  });

/**
 * The arbiter acting as guardian: its own authorization, plus this script's
 * withdrawal. Use it as the `auth` of `vetoParts` and `arbitrateParts`.
 */
export function ruleAuth(ctx: VerdictContext, d: DisputeScripts, arbiter: AuthSpec): AuthSpec {
  return { kind: "parts", parts: [...authParts(ctx, arbiter), run(d, ruleAction)] };
}

/**
 * Challenge (DG2): veto a proposed result and lock the bond. `challenger` is
 * where the bond goes back to (bech32 or decoded). No one else signs.
 */
export function challengeParts(
  ctx: VerdictContext,
  d: DisputeScripts,
  p: { market: MarketUtxo; challenger: string | PlutusAddress; bond?: bigint; now: number; ttlMs?: number },
): Action & { decideBy: number; bond: Bond } {
  const md = p.market.datum;
  if (!isDisputable(md, d)) throw new Error("This market's guardian does not take disputes from the public");
  if (md.status.kind !== "Proposed") throw new Error("Only a proposed result can be disputed");
  const lovelace = p.bond ?? d.params.bond;
  if (lovelace < d.params.bond) throw new Error(`The bond is ${d.params.bond} lovelace at least`);
  const bond: Bond = {
    marketId: md.marketId,
    challenger: typeof p.challenger === "string" ? plutusAddressFromBech32(p.challenger) : p.challenger,
    proposed: md.status.outcome,
    claimDeadline: md.claimDeadline,
  };
  const label = `bond:${md.marketId}`;
  const veto = vetoParts(ctx, {
    market: p.market,
    auth: { kind: "parts", parts: [run(d, (tx) => challengeAction(tx.output(label)))] },
    now: p.now,
    ttlMs: p.ttlMs,
  });
  return {
    decideBy: veto.decideBy,
    bond,
    window: veto.window,
    parts: [
      ...veto.parts,
      mint.plutus({ script: d.script, redeemer: { data: VOID }, assets: { [md.marketId]: 1n }, label: "bondToken" }),
      output({
        label,
        address: d.address,
        value: { lovelace, [d.hash + md.marketId]: 1n },
        datum: { type: "inline", data: bondToData(bond) },
      }),
    ],
  };
}

/**
 * Stand (DG3): the arbiter has not decided, and the last third of the window
 * is here: confirm the proposal and return the bond. Anyone may submit it.
 */
export function standParts(
  ctx: VerdictContext,
  d: DisputeScripts,
  p: { market: MarketUtxo; bond: BondUtxo; now: number; ttlMs?: number },
): Action {
  const md = p.market.datum;
  if (md.status.kind !== "Disputed") throw new Error("Only a disputed result can be let stand");
  if (p.bond.bond.marketId !== md.marketId) throw new Error("That bond disputes another market");
  const from = lowerBound(p.now, standFrom(md)!);
  const until = upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS, md.status.decideBy - 1);
  const decide = arbitrateParts(ctx, {
    market: p.market,
    outcome: md.status.proposed,
    auth: { kind: "parts", parts: [run(d, (tx) => standAction(tx.output(RETURN)))] },
    now: p.now,
    ttlMs: p.ttlMs,
  });
  return {
    window: { from, until },
    parts: [...decide.parts, spendBond(d, p.bond, stoodSpend), burnToken(d, md.marketId), returnBond(ctx, p.bond)],
  };
}

/**
 * Settle a bond once its dispute is over (DB3, DB4), reading the market, or
 * after the claim deadline without it (DB5). Anyone may submit it: the bond
 * goes to its challenger, or to the Cardano treasury less `SETTLE_TIP`, which
 * the submitter keeps.
 */
export function settleBondParts(
  ctx: VerdictContext,
  d: DisputeScripts,
  p: { bond: BondUtxo; market: MarketUtxo | null; now: number; ttlMs?: number },
): Action & { fate: "returned" | "forfeited" } {
  const { bond } = p.bond;
  const fate = bondFate(bond, p.market?.datum ?? null, p.now);
  if (fate === "pending") throw new Error("This dispute is not over yet");
  const until = upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS);
  if (p.now > bond.claimDeadline) {
    return {
      fate: "returned",
      window: { from: lowerBound(p.now, bond.claimDeadline + 1), until },
      parts: [
        spendBond(d, p.bond, (tx: { output(l: string): number }) => expireSpend(tx.output(RETURN))),
        burnToken(d, bond.marketId),
        returnBond(ctx, p.bond),
      ],
    };
  }
  const m = p.market;
  if (!m || m.datum.marketId !== bond.marketId) throw new Error("Settling this bond needs its market");
  const lapsed = m.datum.status.kind === "Disputed" ? m.datum.status.decideBy : undefined;
  const forfeited = fate === "forfeited";
  return {
    fate,
    window: { from: lowerBound(p.now, lapsed), until },
    parts: [
      referenceInput({ utxo: m.utxo }),
      spendBond(d, p.bond, (tx: { output(l: string): number; referenceInput(r: OutRef): number }) =>
        settleSpend(tx.referenceInput(m.utxo.input), forfeited ? 0 : tx.output(RETURN)),
      ),
      burnToken(d, bond.marketId),
      forfeited ? donation({ amount: p.bond.lovelace - SETTLE_TIP }) : returnBond(ctx, p.bond),
    ],
  };
}

/** The guardian of `md`, acting through its signers, whichever kind of guardian the market has. */
export function guardianOf(ctx: VerdictContext, d: DisputeScripts | null, md: MarketDatum, signers: string[]): AuthSpec {
  const plain = guardianAuth(ctx, signers);
  return d && isDisputable(md, d) ? ruleAuth(ctx, d, plain) : plain;
}
