import { describe, expect, it } from "vitest";
import { MockClient } from "./MockClient";
import { phaseOf } from "../phase";
import type { Market, Phase } from "../types";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const ctx = { address: "addr_test1demo", wallet: null };

function client() {
  return new MockClient({ now: () => NOW, latencyMs: 0 });
}

async function byPhase(c: MockClient, phase: Phase): Promise<Market> {
  const ms = await c.listMarkets();
  const m = ms.find((x) => phaseOf(x.datum, NOW).phase === phase);
  if (!m) throw new Error(`no ${phase} fixture`);
  return m;
}

describe("MockClient fixtures", () => {
  it("covers every lifecycle phase", async () => {
    const ms = await client().listMarkets();
    const phases = new Set(ms.map((m) => phaseOf(m.datum, NOW).phase));
    for (const p of ["Trading", "Closed", "Challenge", "Dispute", "Final", "TimedOut", "Expired"]) {
      expect(phases.has(p as Phase)).toBe(true);
    }
  });

  it("every live market is solvent: collateral >= unit * max(S_Y, S_N)", async () => {
    for (const m of await client().listMarkets()) {
      if (phaseOf(m.datum, NOW).phase === "Expired") continue;
      const c = m.pools.reduce((s, p) => s + p.collateral, 0n);
      const max = m.supply.yes > m.supply.no ? m.supply.yes : m.supply.no;
      expect(c >= m.datum.unit * max).toBe(true);
    }
  });
});

describe("MockClient actions", () => {
  it("mint charges k * unit + ceil fee and credits k YES and k NO", async () => {
    const c = client();
    const m = await byPhase(c, "Trading");
    const before = (await c.positionsOf(ctx.address)).find((p) => p.marketId === m.datum.marketId)!;
    const bal0 = (await c.balancesOf(ctx.address)).collateral;
    await c.mint(ctx, { marketId: m.datum.marketId, sets: 3n });
    const after = (await c.positionsOf(ctx.address)).find((p) => p.marketId === m.datum.marketId)!;
    expect(after.yes - before.yes).toBe(3n);
    expect(after.no - before.no).toBe(3n);
    const bal1 = (await c.balancesOf(ctx.address)).collateral;
    expect(bal0 - bal1).toBe(3n * m.datum.unit + (3n * m.datum.unit * 50n + 9999n) / 10000n);
  });

  it("rejects mint outside Trading", async () => {
    const c = client();
    const m = await byPhase(c, "Closed");
    await expect(c.mint(ctx, { marketId: m.datum.marketId, sets: 1n })).rejects.toThrow(/trading/);
  });

  it("burns complete sets for unit each in a pending market", async () => {
    const c = client();
    const m = await byPhase(c, "Closed");
    const bal0 = (await c.balancesOf(ctx.address)).collateral;
    await c.burn(ctx, { marketId: m.datum.marketId, sets: 2n });
    expect((await c.balancesOf(ctx.address)).collateral - bal0).toBe(2n * m.datum.unit);
  });

  it("refuses unpaired redemption while pending", async () => {
    const c = client();
    const m = await byPhase(c, "Challenge");
    await expect(c.redeem(ctx, { marketId: m.datum.marketId, yes: 1n, no: 0n })).rejects.toThrow(/final/);
  });

  it("redeems the winning side at unit after resolution", async () => {
    const c = client();
    const ms = await c.listMarkets();
    const m = ms.find((x) => x.datum.status.type === "Decided")!; // Decided No
    const bal0 = (await c.balancesOf(ctx.address)).collateral;
    await c.redeem(ctx, { marketId: m.datum.marketId, yes: 4n, no: 9n });
    expect((await c.balancesOf(ctx.address)).collateral - bal0).toBe(9n * m.datum.unit);
  });

  it("merges the smallest pools into one", async () => {
    const c = client();
    const m = await byPhase(c, "Trading");
    const total = m.pools.reduce((s, p) => s + p.collateral, 0n);
    await c.merge(ctx, { marketId: m.datum.marketId, pools: 2 });
    const after = (await c.getMarket(m.datum.marketId))!;
    expect(after.pools.length).toBe(m.pools.length - 1);
    expect(after.pools.reduce((s, p) => s + p.collateral, 0n)).toBe(total);
  });

  it("refuses everything after the claim deadline", async () => {
    const c = client();
    const m = await byPhase(c, "Expired");
    await expect(c.burn(ctx, { marketId: m.datum.marketId, sets: 1n })).rejects.toThrow(/claim deadline/);
  });
});
