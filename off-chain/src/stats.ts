// `just stats`: what a deployment holds right now, read from the chain alone.
// Markets by phase and by kind of resolver, collateral locked in canonical
// pools, the venue's live orders, and the expired ones that still hold funds
// (a retired market's among them), which only their owners can cancel. `statsOf` is pure, so it is tested on
// fixed data; the CLI reads the chain and prints it.

import {
  assetLabel,
  isCanonicalPool,
  type MarketUtxo,
  type OrderUtxo,
  type Phase,
  phaseOf,
  type PoolUtxo,
  type VerdictScripts,
} from "./verdict/index.js";

export const PHASES: Phase[] = ["Trading", "Closed", "Challenge", "Dispute", "Final", "TimedOut", "Expired"];

/** How a market is resolved, by the credential its terms name. */
export type ResolverKind = "key" | "attestor" | "dao" | "script";

export type Stats = {
  markets: number;
  byPhase: Record<Phase, number>;
  byResolver: Record<ResolverKind, number>;
  /** Markets whose status left Open: a proposal landed (and maybe a veto or a decision). */
  proposed: number;
  vetoed: number;
  decidedByGuardian: number;
  /** tUSD in canonical pools, in base units, and how many canonical pools there are. */
  locked: bigint;
  /** Other collateral in canonical pools, by name, in base units (absent when there is none). */
  lockedOther?: Record<string, string>;
  pools: number;
  /** Orders still offering something, by side of a market book; null without the venue. */
  orders: { live: number; asks: number; bids: number } | null;
  /** Orders on a market book past their expiry that still offer something: their owners get it back with order-cancel. */
  expiredOrders: number;
};

/**
 * The orders of every book. `lists` are the order address read once per
 * collateral (`listOrders` puts an order on a book only against the collateral
 * it is given); each order keeps the reading that puts it on one.
 */
export function ordersOnEveryBook(lists: OrderUtxo[][]): OrderUtxo[] {
  const byRef = new Map<string, OrderUtxo>();
  for (const o of lists.flat()) {
    const ref = `${o.utxo.input.txHash}#${o.utxo.input.outputIndex}`;
    const seen = byRef.get(ref);
    if (!seen || (seen.book === null && o.book !== null)) byRef.set(ref, o);
  }
  return [...byRef.values()];
}

export function resolverKind(m: MarketUtxo, attestorHash: string | null): ResolverKind {
  const r = m.datum.resolver;
  if (r.kind === "perOutcome") return "dao";
  if (r.credential.kind === "key") return "key";
  if (attestorHash !== null && r.credential.hash.toLowerCase() === attestorHash.toLowerCase()) return "attestor";
  return "script";
}

export function statsOf(p: {
  markets: MarketUtxo[];
  pools: PoolUtxo[];
  orders: OrderUtxo[] | null;
  scripts: VerdictScripts;
  attestorHash: string | null;
  now: number;
}): Stats {
  const byPhase = Object.fromEntries(PHASES.map((ph) => [ph, 0])) as Record<Phase, number>;
  const byResolver: Record<ResolverKind, number> = { key: 0, attestor: 0, dao: 0, script: 0 };
  let proposed = 0;
  let vetoed = 0;
  let decidedByGuardian = 0;
  const lockedBy = new Map<string, bigint>();
  let pools = 0;
  const byId = new Map(p.markets.map((m) => [m.datum.marketId, m]));
  for (const m of p.markets) {
    byPhase[phaseOf(m.datum, p.now)]++;
    byResolver[resolverKind(m, p.attestorHash)]++;
    const s = m.datum.status.kind;
    if (s !== "Open") proposed++;
    if (s === "Disputed") vetoed++;
    if (s === "Decided") {
      vetoed++;
      decidedByGuardian++;
    }
  }
  for (const pool of p.pools) {
    const m = byId.get(pool.datum.marketId);
    if (!m || !isCanonicalPool(pool, m.datum, p.scripts)) continue;
    const c = assetLabel(m.datum.collateral);
    lockedBy.set(c, (lockedBy.get(c) ?? 0n) + pool.collateral);
    pools++;
  }
  let orders: Stats["orders"] = null;
  let expiredOrders = 0;
  if (p.orders) {
    const held = p.orders.filter((o) => o.offered > 0n && o.book !== null);
    const live = held.filter((o) => o.datum.validUntil === null || o.datum.validUntil >= p.now);
    const asks = live.filter((o) => o.book!.kind === "ask").length;
    orders = { live: live.length, asks, bids: live.length - asks };
    expiredOrders = held.length - live.length;
  }
  const locked = lockedBy.get("tUSD") ?? 0n;
  lockedBy.delete("tUSD");
  const lockedOther = lockedBy.size > 0 ? { lockedOther: Object.fromEntries([...lockedBy].map(([c, v]) => [c, v.toString()])) } : {};
  return { markets: p.markets.length, ...lockedOther, byPhase, byResolver, proposed, vetoed, decidedByGuardian, locked, pools, orders, expiredOrders };
}

const RESOLVER_LABEL: Record<ResolverKind, string> = {
  key: "a resolver key",
  attestor: "the attestor group",
  dao: "a DAO poll",
  script: "another script",
};

/** `units` base units of a 6-decimal asset, as "12.5". */
export const whole = (units: bigint) => {
  const s = (Number(units) / 1e6).toFixed(6).replace(/\.?0+$/, "");
  return s === "" ? "0" : s;
};

export function formatStats(s: Stats, network: string): string[] {
  const out = [`Verdict on ${network}`, `  markets: ${s.markets}`];
  const phases = PHASES.filter((ph) => s.byPhase[ph] > 0).map((ph) => `${ph} ${s.byPhase[ph]}`);
  if (phases.length) out.push(`    by phase: ${phases.join(", ")}`);
  const kinds = (Object.keys(s.byResolver) as ResolverKind[]).filter((k) => s.byResolver[k] > 0);
  if (kinds.length) out.push(`    resolved by: ${kinds.map((k) => `${RESOLVER_LABEL[k]} ${s.byResolver[k]}`).join(", ")}`);
  out.push(`    proposals landed: ${s.proposed}; vetoed: ${s.vetoed}; decided by the guardian: ${s.decidedByGuardian}`);
  const amounts = [`${whole(s.locked)} tUSD`, ...Object.entries(s.lockedOther ?? {}).map(([c, v]) => `${whole(BigInt(v))} ${c}`)];
  out.push(`  collateral locked: ${amounts.join(" + ")} in ${s.pools} canonical pool(s)`);
  const expired = s.expiredOrders > 0 ? `; ${s.expiredOrders} expired order(s) still hold funds (their owners take them back with order-cancel)` : "";
  out.push(s.orders ? `  venue: ${s.orders.live} live order(s), ${s.orders.asks} ask(s) and ${s.orders.bids} bid(s)${expired}` : "  venue: not deployed");
  return out;
}
