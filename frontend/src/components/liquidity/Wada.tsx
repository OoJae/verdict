// wADA where a market's collateral is named: what it is, and what the app
// wraps or unwraps for the trade at hand. Nothing on any other market.

import type { AssetClass, OrderKind, TradeAction } from "../../data/types";
import { isWadaAsset, WADA_TEXT } from "../../lib/faucet";

const DOES: Record<TradeAction | OrderKind, string> = {
  buy: "You pay in ADA: the app wraps it to wADA in the same transaction.",
  sell: "What you receive is unwrapped to ADA in the same transaction.",
  bid: "This bid locks wADA: the app wraps that much ADA in the same transaction. Cancelling it unwraps what is left back to ADA.",
  ask: "Fills pay wADA into the order; cancelling it unwraps them to ADA.",
};

/** What wADA is (`for` omitted), or what this trade wraps or unwraps. */
export function WadaNote({ asset, for: what }: { asset: AssetClass; for?: TradeAction | OrderKind }) {
  if (!isWadaAsset(asset)) return null;
  return <p className="muted small wada-note">{what ? DOES[what] : WADA_TEXT}</p>;
}
