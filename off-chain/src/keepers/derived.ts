// The derived-market keeper, run by `resolver-run` after the resolver's own
// round (spec §8, "Derived markets"). On every Open derived market whose
// resolution window is open it applies the formula to the legs as they are on
// chain, and proposes as soon as they decide it, reading only the legs it
// needs. It fetches nothing off chain and holds no key the protocol trusts:
// the instance checks the outcome against the legs, so any funded role can
// run it.

import type { Role, VerdictRuntime } from "../deploy-node.js";
import { findDerived, type FormulaSources, proposeDerived } from "../derived-node.js";
import { derivedProposal, formulaMarketIds, listMarkets, type MarketUtxo } from "../verdict/index.js";
import { failure, type KeeperEvent } from "./watch.js";

/** A proposal needs this long before the resolution timeout to be worth building. */
const TIMEOUT_MARGIN_MS = 30_000;

export async function derivedRound(
  rt: VerdictRuntime,
  opts: FormulaSources & { as?: Role; dryRun?: boolean; ttlMs?: number } = {},
): Promise<KeeperEvent[]> {
  const now = await rt.now();
  const events: KeeperEvent[] = [];
  const markets = (await listMarkets(rt.provider, rt.scripts)).sort((a, b) => a.datum.resolutionTimeout - b.datum.resolutionTimeout);
  const byId = new Map(markets.map((m) => [m.datum.marketId, m]));
  for (const m of markets) {
    const md = m.datum;
    if (md.status.kind !== "Open" || md.resolver.kind !== "single" || md.resolver.credential.kind !== "script") continue;
    if (now < md.resolveAfter || now >= md.resolutionTimeout - TIMEOUT_MARGIN_MS) continue;
    try {
      // Not a derived market, or one whose formula the provider could not
      // produce this round (it is asked again next round).
      const d = await findDerived(rt, m, opts);
      if (!d) continue;
      const legs = formulaMarketIds(d.formula)
        .map((id) => byId.get(id))
        .filter((l): l is MarketUtxo => l !== undefined);
      const prop = derivedProposal(d.formula, legs, now);
      if (prop.outcome === null) {
        events.push({ marketId: md.marketId, action: "wait", note: prop.reason });
        continue;
      }
      const read = `from ${prop.legs.length} of ${formulaMarketIds(d.formula).length} legs`;
      if (opts.dryRun) {
        events.push({ marketId: md.marketId, action: "would propose", outcome: prop.outcome, note: read });
        continue;
      }
      const done = await proposeDerived(rt, d, m, { payer: opts.as, ttlMs: opts.ttlMs, legs, dir: opts.dir });
      events.push({ marketId: md.marketId, action: "propose", outcome: done.outcome, txHash: done.txHash, note: read });
    } catch (e) {
      events.push(failure(md.marketId, "propose", e));
    }
  }
  return events;
}
