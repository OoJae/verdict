// Small wordings about a market's state, kept apart from the pages so they can
// be tested.

import type { Phase } from "../data/types";

/**
 * What the Pools card says when a market has no pool UTxO. A new market has
 * none until a set is minted. Later there is none when every set was burned
 * or redeemed, when the winners have claimed everything, or after the claim
 * deadline once what was left has been swept.
 */
export function noPoolsNote(phase: Phase, supply: { yes: bigint; no: bigint }): string {
  const outstanding = supply.yes > 0n || supply.no > 0n;
  if (phase === "Trading") return outstanding ? "No pools hold collateral right now." : "No sets minted yet. Minting opens a pool.";
  if (phase === "Expired") return "No pools: claims are closed and nothing is left to sweep.";
  if (!outstanding) return "No pools: no sets are outstanding.";
  return "No pools: every payout has been claimed.";
}
