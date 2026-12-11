// Pure lifecycle helpers. These mirror on-chain/lib/verdict/phase.ak and the
// phase table in spec/verdict.md exactly; `now` plays the role of the
// transaction bounds (`lo` and `hi`) the validators see.

import type {
  Effective,
  Hex,
  MarketDatum,
  Outcome,
  Phase,
  PosixMs,
  Status,
} from "./types";

/**
 * Effective resolution, status first (phase.effective):
 * - Open: TimedOut once now > resolution_timeout, otherwise Pending.
 * - Proposed{o, f}: Final(o) once now >= f, otherwise Pending. A proposal
 *   still governs the market even when now is past the resolution timeout.
 * - Disputed{_, d}: Final(Void) once now >= d, otherwise Pending.
 * - Decided{o}: Final(o).
 */
export function effective(status: Status, resolutionTimeout: PosixMs, now: PosixMs): Effective {
  switch (status.type) {
    case "Open":
      return now > resolutionTimeout ? { type: "TimedOut" } : { type: "Pending" };
    case "Proposed":
      return now >= status.finalizeAfter
        ? { type: "Final", outcome: status.outcome }
        : { type: "Pending" };
    case "Disputed":
      return now >= status.decideBy ? { type: "Final", outcome: "Void" } : { type: "Pending" };
    case "Decided":
      return { type: "Final", outcome: status.outcome };
  }
}

export interface PhaseInfo {
  phase: Phase;
  effective: Effective;
}

/**
 * Lifecycle phase of a market at `now` (spec C.1):
 *
 * | Status and time                           | Phase     |
 * |-------------------------------------------|-----------|
 * | any, now > claim_deadline                 | Expired   |
 * | Open, now <= cutoff                       | Trading   |
 * | Open, cutoff < now <= resolution_timeout  | Closed    |
 * | Open, now > resolution_timeout            | TimedOut  |
 * | Proposed{o,f}, now < f                    | Challenge |
 * | Disputed{_,d}, now < d                    | Dispute   |
 * | Final(o), or Disputed with now >= d       | Final     |
 */
export function phaseOf(
  market: Pick<MarketDatum, "status" | "cutoff" | "resolutionTimeout" | "claimDeadline">,
  now: PosixMs,
): PhaseInfo {
  const eff = effective(market.status, market.resolutionTimeout, now);
  if (now > market.claimDeadline) return { phase: "Expired", effective: eff };
  const s = market.status;
  switch (s.type) {
    case "Open":
      if (now <= market.cutoff) return { phase: "Trading", effective: eff };
      return { phase: eff.type === "TimedOut" ? "TimedOut" : "Closed", effective: eff };
    case "Proposed":
      return { phase: eff.type === "Final" ? "Final" : "Challenge", effective: eff };
    case "Disputed":
      return { phase: eff.type === "Final" ? "Final" : "Dispute", effective: eff };
    case "Decided":
      return { phase: "Final", effective: eff };
  }
}

/** Mint fee for `k` sets of `unit`, rounded up: ceil(k * unit * bps / 10000). */
export function feeOf(k: bigint, unit: bigint, bps: number | bigint): bigint {
  return (k * unit * BigInt(bps) + 9999n) / 10000n;
}

/** Total collateral locked by minting `k` sets: k * unit + fee. */
export function mintCostOf(k: bigint, unit: bigint, bps: number | bigint): bigint {
  return k * unit + feeOf(k, unit, bps);
}

/**
 * Collateral paid for burning `yes` YES and `no` NO tokens in one
 * transaction under `eff` (phase.payout):
 * - equal counts are complete sets and always pay `unit` each;
 * - Final(Yes) pays `unit` per YES, Final(No) `unit` per NO;
 * - Final(Void) and TimedOut pay `unit / 2` per token;
 * - an unpaired burn while Pending is not payable (null).
 */
export function payoutOf(eff: Effective, unit: bigint, yes: bigint, no: bigint): bigint | null {
  if (yes === no) return yes * unit;
  switch (eff.type) {
    case "Final":
      switch (eff.outcome) {
        case "Yes":
          return yes * unit;
        case "No":
          return no * unit;
        case "Void":
          return ((yes + no) * unit) / 2n;
      }
      break;
    case "TimedOut":
      return ((yes + no) * unit) / 2n;
    case "Pending":
      return null;
  }
  return null;
}

export interface Claimable {
  /** Collateral the holder can take out right now. */
  now: bigint;
  /** Complete sets inside the position (always worth `unit` each). */
  sets: bigint;
  /** Unpaired tokens that only pay out once the market is final. */
  unpairedYes: bigint;
  unpairedNo: bigint;
  /** True when every token in the position can be exchanged right now. */
  allClaimable: boolean;
}

/**
 * What a position is worth at a phase. Before the claim deadline complete
 * sets always burn for `unit`; unpaired tokens pay only once the effective
 * resolution is final. After the claim deadline the pools are swept and
 * nothing is payable (only a pure burn, which moves no value).
 */
export function claimableOf(info: PhaseInfo, unit: bigint, yes: bigint, no: bigint): Claimable {
  const sets = yes < no ? yes : no;
  const unpairedYes = yes - sets;
  const unpairedNo = no - sets;
  if (info.phase === "Expired") {
    return { now: 0n, sets, unpairedYes, unpairedNo, allClaimable: false };
  }
  const full = payoutOf(info.effective, unit, yes, no);
  if (full !== null) {
    return { now: full, sets, unpairedYes, unpairedNo, allClaimable: true };
  }
  return {
    now: sets * unit,
    sets,
    unpairedYes,
    unpairedNo,
    allClaimable: unpairedYes === 0n && unpairedNo === 0n,
  };
}

/** Holder actions a phase allows (spec C.1 and the K-table). */
export interface AllowedActions {
  mint: boolean;
  burnSet: boolean;
  redeem: boolean;
  merge: boolean;
}

export function allowedActions(phase: Phase): AllowedActions {
  switch (phase) {
    case "Trading":
      return { mint: true, burnSet: true, redeem: false, merge: true };
    case "Closed":
    case "Challenge":
    case "Dispute":
      return { mint: false, burnSet: true, redeem: false, merge: true };
    case "Final":
    case "TimedOut":
      return { mint: false, burnSet: true, redeem: true, merge: true };
    case "Expired":
      return { mint: false, burnSet: false, redeem: false, merge: false };
  }
}

/** The next deadline that changes what a market allows, for countdowns. */
export function nextDeadline(
  market: MarketDatum,
  now: PosixMs,
): { label: string; at: PosixMs } | null {
  const { phase } = phaseOf(market, now);
  const s = market.status;
  switch (phase) {
    case "Trading":
      return { label: "Trading closes", at: market.cutoff };
    case "Closed":
      return now < market.resolveAfter
        ? { label: "Resolution opens", at: market.resolveAfter }
        : { label: "Times out", at: market.resolutionTimeout };
    case "Challenge":
      return s.type === "Proposed" ? { label: "Final", at: s.finalizeAfter } : null;
    case "Dispute":
      return s.type === "Disputed" ? { label: "Voids unless arbitrated", at: s.decideBy } : null;
    case "Final":
    case "TimedOut":
      return { label: "Claims close", at: market.claimDeadline };
    case "Expired":
      return null;
  }
}

/** Position token names (tokens.ak): tag byte then the first 31 bytes of the id. */
export function yesName(marketId: Hex): Hex {
  return "01" + marketId.slice(0, 62).toLowerCase();
}

export function noName(marketId: Hex): Hex {
  return "00" + marketId.slice(0, 62).toLowerCase();
}

export function outcomeLabel(o: Outcome): string {
  return o === "Void" ? "Void" : o;
}

export function effectiveLabel(e: Effective): string {
  switch (e.type) {
    case "Final":
      return `Final: ${outcomeLabel(e.outcome)}`;
    case "TimedOut":
      return "Timed out";
    case "Pending":
      return "Pending";
  }
}
