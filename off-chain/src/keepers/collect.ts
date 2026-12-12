// The collect keeper: fills collect orders once a market is final and
// redeems their tokens in the same transaction (spec §5, "Collect orders",
// CO2). It keeps the difference between the payout and what the orders ask.
//
// Markets are taken in claim-deadline order, the soonest deadline ahead of
// the rest, since those are the winnings closest to the sweep. A market
// whose step fails is reported and the round goes on with the next.

import type { Role, VerdictRuntime } from "../deploy-node.js";
import {
  collectables,
  collectFillParts,
  isCanonicalPool,
  listMarkets,
  listOrders,
  listPools,
} from "../verdict/index.js";
import { failure, type KeeperEvent } from "./watch.js";

/** Orders one collect transaction fills at most: each runs the order script once. */
export const COLLECT_MAX_ORDERS = 4;

export type CollectOptions = {
  /** Least profit, in the market's collateral, worth a transaction (default: any profit). */
  minProfit?: bigint;
  maxOrders?: number;
  dryRun?: boolean;
  ttlMs?: number;
};

/**
 * One keeper round: in every market whose result is final, fill the most
 * profitable collect orders (whole) and redeem their tokens, one transaction
 * per market. Returns what it did.
 */
export async function collectRound(rt: VerdictRuntime, payer: Role, opts: CollectOptions = {}): Promise<KeeperEvent[]> {
  const now = await rt.now();
  const minProfit = opts.minProfit ?? 1n;
  const max = opts.maxOrders ?? COLLECT_MAX_ORDERS;
  if (!Number.isInteger(max) || max < 1) throw new Error("maxOrders must be a whole number of at least 1");
  const events: KeeperEvent[] = [];
  const markets = (await listMarkets(rt.provider, rt.scripts))
    .filter((m) => now < m.datum.claimDeadline)
    .sort((a, b) => a.datum.claimDeadline - b.datum.claimDeadline);
  for (const m of markets) {
    const md = m.datum;
    try {
      const orders = await listOrders(rt.provider, rt.scripts, { marketId: md.marketId, collateral: md.collateral });
      const picks = collectables(rt.ctx, md, orders, now).slice(0, max);
      const profit = picks.reduce((s, c) => s + c.profit, 0n);
      if (picks.length === 0) continue;
      if (profit < minProfit) {
        events.push({ marketId: md.marketId, action: "skip", note: `profit ${profit} is below ${minProfit}` });
        continue;
      }
      if (opts.dryRun) {
        events.push({ marketId: md.marketId, action: "would collect", note: `${picks.length} order(s), profit ${profit}` });
        continue;
      }
      const pools = (await listPools(rt.provider, rt.scripts, md.marketId))
        .filter((p) => isCanonicalPool(p, md, rt.scripts))
        .sort((a, b) => (b.collateral > a.collateral ? 1 : b.collateral < a.collateral ? -1 : 0));
      const action = collectFillParts(rt.ctx, { market: m, pools, picks, now, ttlMs: opts.ttlMs ?? 120_000 });
      const built = await rt.send(payer, action);
      events.push({
        marketId: md.marketId,
        action: "collect",
        txHash: built.txHash,
        note: `${picks.length} order(s), paid ${action.paid}, profit ${action.profit}`,
      });
    } catch (e) {
      events.push(failure(md.marketId, "collect", e));
    }
  }
  return events;
}
