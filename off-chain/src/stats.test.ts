// `just stats` counts on fixed data.

import { describe, expect, it } from "vitest";

import { formatStats, resolverKind, statsOf } from "./stats.js";
import type { MarketUtxo, OrderUtxo, PoolUtxo, VerdictScripts } from "./verdict/index.js";

const h = (c: string, n: number) => c.repeat(n * 2);
const NOW = Date.parse("2026-12-11T18:00:00Z");
const MIN = 60_000;

function market(id: string, over: Partial<MarketUtxo["datum"]>): MarketUtxo {
  return {
    utxo: { input: { txHash: h("0", 32), outputIndex: 0 }, output: { address: "", amount: [] } },
    datum: {
      marketId: id,
      cutoff: NOW + 10 * MIN,
      resolveAfter: NOW + 10 * MIN,
      resolutionTimeout: NOW + 40 * MIN,
      challengeWindow: 15 * MIN,
      claimDeadline: NOW + 120 * MIN,
      status: { kind: "Open" },
      resolver: { kind: "single", credential: { kind: "key", hash: h("a", 28) } },
      ...over,
    } as MarketUtxo["datum"],
  };
}

function order(kind: "ask" | "bid", offered: bigint, validUntil: number | null): OrderUtxo {
  return { offered, datum: { validUntil }, book: { kind } } as unknown as OrderUtxo;
}

describe("stats", () => {
  const attestor = h("b", 28);
  const markets = [
    market(h("1", 32), {}),
    market(h("2", 32), { resolver: { kind: "single", credential: { kind: "script", hash: attestor } } }),
    market(h("3", 32), {
      resolver: {
        kind: "perOutcome",
        yes: { kind: "script", hash: h("c", 28) },
        no: { kind: "script", hash: h("d", 28) },
        void: { kind: "script", hash: h("e", 28) },
      },
      cutoff: NOW - 60 * MIN,
      resolveAfter: NOW - 60 * MIN,
      status: { kind: "Decided", outcome: "No" },
    }),
    market(h("4", 32), {
      cutoff: NOW - 30 * MIN,
      resolveAfter: NOW - 30 * MIN,
      status: { kind: "Proposed", outcome: "Yes", finalizeAfter: NOW + 5 * MIN },
    }),
    market(h("5", 32), { resolver: { kind: "single", credential: { kind: "script", hash: h("f", 28) } } }),
  ];

  it("counts markets by phase and resolver, and only live orders on a book", () => {
    const s = statsOf({
      markets,
      // A pool of a market that is not listed is not counted.
      pools: [{ datum: { marketId: h("9", 32) }, collateral: 5n } as unknown as PoolUtxo],
      orders: [order("ask", 10n, null), order("bid", 3n, NOW + MIN), order("bid", 0n, null), order("ask", 4n, NOW - MIN)],
      scripts: {} as VerdictScripts,
      attestorHash: attestor,
      now: NOW,
    });
    expect(s.markets).toBe(5);
    expect(s.byPhase).toMatchObject({ Trading: 3, Challenge: 1, Final: 1 });
    expect(s.byResolver).toEqual({ key: 2, attestor: 1, dao: 1, script: 1 });
    expect([s.proposed, s.vetoed, s.decidedByGuardian]).toEqual([2, 1, 1]);
    expect([s.locked, s.pools]).toEqual([0n, 0]);
    expect(s.orders).toEqual({ live: 2, asks: 1, bids: 1 });
    // The ask past its expiry still holds 4: only its owner can take them back.
    expect(s.expiredOrders).toBe(1);
    const text = formatStats(s, "preprod").join("\n");
    expect(text).toContain("resolved by: a resolver key 2, the attestor group 1, a DAO poll 1, another script 1");
    expect(text).toContain("venue: 2 live order(s), 1 ask(s) and 1 bid(s); 1 expired order(s) still hold funds (their owners take them back with order-cancel)");
  });

  it("knows no attestor group without a record", () => {
    expect(resolverKind(markets[1]!, null)).toBe("script");
    expect(formatStats(statsOf({ markets: [], pools: [], orders: null, scripts: {} as VerdictScripts, attestorHash: null, now: NOW }), "devnet")).toContain(
      "  venue: not deployed",
    );
  });
});
