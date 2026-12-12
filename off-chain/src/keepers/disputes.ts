// The dispute round, without Node: let a disputed proposal stand once its
// arbiter has stayed silent into the last third of the window (DG3), and
// settle each bond whose dispute is over (DB3-DB5). `just bond-settle`
// (dispute-node.ts), the hosted keeper's `dispute-stand` and `bond-settle`
// jobs and practice mode's keeper all run it.

import {
  bondFate,
  type BondUtxo,
  type DisputeScripts,
  isDisputable,
  listBonds,
  listMarkets,
  settleBondParts,
  standFrom,
  standParts,
} from "../verdict/index.js";
import type { KeeperRuntime } from "./pass.js";

const plainText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export type DisputeEvent = { marketId: string; action: string; txHash?: string; note?: string };

/**
 * One round for disputes: let stand any dispute whose arbiter stayed silent
 * into the last third of its window, and settle every bond whose dispute is
 * over. Anyone may run it; `payer` pays the fees and keeps the settle tips.
 * Each market is handled on its own, so one failure does not stop the rest.
 * `steps` limits the round to letting stand or to settling (default both).
 */
export async function disputeRound(
  rt: KeeperRuntime,
  d: DisputeScripts,
  opts: {
    payer: string;
    dryRun?: boolean;
    ttlMs?: number;
    steps?: readonly ("stand" | "settle")[];
    /** A failure's text as the event may show it (a host scrubs secrets: dispute-node.ts passes node.ts safeErrorText). */
    errorText?: (e: unknown) => string;
  },
): Promise<DisputeEvent[]> {
  const errorText = opts.errorText ?? plainText;
  const stand = opts.steps === undefined || opts.steps.includes("stand");
  const settle = opts.steps === undefined || opts.steps.includes("settle");
  const now = await rt.now();
  const events: DisputeEvent[] = [];
  const bonds = await listBonds(rt.provider, d);
  const markets = new Map((await listMarkets(rt.provider, rt.scripts)).filter((m) => isDisputable(m.datum, d)).map((m) => [m.datum.marketId, m]));
  const byMarket = new Map<string, BondUtxo>(bonds.map((b) => [b.bond.marketId, b]));
  for (const [marketId, b] of byMarket) {
    const m = markets.get(marketId) ?? null;
    try {
      const st = m?.datum.status;
      const from = m ? standFrom(m.datum) : null;
      if (m && st?.kind === "Disputed" && from !== null && now >= from && now < st.decideBy - 30_000) {
        if (!stand) continue;
        if (opts.dryRun) {
          events.push({ marketId, action: "would let stand" });
          continue;
        }
        const built = await rt.send(opts.payer, standParts(rt.ctx, d, { market: m, bond: b, now, ttlMs: opts.ttlMs ?? 120_000 }));
        events.push({ marketId, action: "let stand", txHash: built.txHash, note: "the bond went back" });
        continue;
      }
      const fate = bondFate(b.bond, m?.datum ?? null, now);
      if (fate === "pending" || !settle) continue;
      if (opts.dryRun) {
        events.push({ marketId, action: `would settle (${fate})` });
        continue;
      }
      const a = settleBondParts(rt.ctx, d, { bond: b, market: now > b.bond.claimDeadline ? null : m, now, ttlMs: opts.ttlMs ?? 120_000 });
      const built = await rt.send(opts.payer, a);
      events.push({ marketId, action: `settled (${a.fate})`, txHash: built.txHash });
    } catch (e) {
      events.push({ marketId, action: "failed", note: errorText(e).slice(0, 200) });
    }
  }
  return events;
}
