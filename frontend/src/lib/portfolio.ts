// The Portfolio page's rows and totals, kept apart from the page so they can
// be tested.

import { type Claimable, claimableOf, type PhaseInfo, phaseOf } from "../data/phase";
import type { Market, Position } from "../data/types";
import { collateralSymbol, formatCollateral, formatUnits } from "./format";

export interface Holding {
  p: Position;
  m: Market;
  info: PhaseInfo;
  claim: Claimable;
}

/**
 * The wallet's positions in listed markets, the most claimable on top. Null
 * until both the positions and the markets have been read: without either
 * nothing can be said about what the wallet holds, not even that it is
 * nothing.
 */
export function holdingsOf(positions: Position[] | undefined, markets: Market[] | undefined, now: number): Holding[] | null {
  if (!positions || !markets) return null;
  const byId = new Map(markets.map((m) => [m.datum.marketId, m]));
  return positions
    .map((p) => ({ p, m: byId.get(p.marketId) }))
    .filter((r): r is { p: Position; m: Market } => !!r.m)
    .map((r) => {
      const info = phaseOf(r.m.datum, now);
      return { ...r, info, claim: claimableOf(info, r.m.datum.unit, r.p.yes, r.p.no) };
    })
    .sort((a, b) => (b.claim.now > a.claim.now ? 1 : b.claim.now < a.claim.now ? -1 : 0));
}

/** What can be claimed now, one total per collateral: tUSD and USDCx do not add up. */
export function claimableText(rows: Holding[]): string {
  const totals = new Map<string, bigint>();
  for (const r of rows) {
    const c = collateralSymbol(r.m.datum.collateral);
    if (r.claim.now > 0n) totals.set(c, (totals.get(c) ?? 0n) + r.claim.now);
  }
  return [...totals].map(([c, v]) => `${formatUnits(v)} ${c}`).join(" + ") || formatCollateral(0n);
}

/** Which of the summary's reads failed with nothing read before. */
export interface FailedReads {
  positions: boolean;
  markets: boolean;
}

/**
 * The summary's figures. When a read they need failed with nothing read
 * before, they are unknown, not zero: a wallet whose positions could not be
 * read may hold plenty. `why` names the read that failed. A dash while the
 * reads are still under way.
 */
export function summaryOf(
  rows: Holding[] | null,
  failed: FailedReads,
): { claimable: string; held: string; known: boolean; why: string | null } {
  if (rows) return { claimable: claimableText(rows), held: String(rows.length), known: true, why: null };
  const why =
    failed.positions && failed.markets
      ? "Neither the positions nor the market list could be read"
      : failed.positions
        ? "The positions could not be read"
        : failed.markets
          ? "The market list could not be read"
          : null;
  const v = why ? "unknown" : "—";
  return { claimable: v, held: v, known: false, why };
}
