// Lifecycle cases E1-E10 (spec §C.6) on the Mesh TxEmulator, against the
// real validators from the bundled blueprint, deployed by `runDeploy`.
// Every case forks one deployed ledger and moves its clock with `advanceTo`.

import { beforeAll, describe, expect, it } from "vitest";

import { decodeTag, plutusAddressToBech32 } from "./codec.js";
import { setupWorld, type World } from "./emulator.testkit.js";
import {
  applyConfigParts,
  arbitrateParts,
  burnSetParts,
  createMarketParts,
  creatorAuth,
  marketTimeline,
  mergePoolsParts,
  mintSetParts,
  proposeConfigParts,
  proposeResolutionParts,
  pureBurnParts,
  redeemParts,
  retireParts,
  sweepParts,
  vetoParts,
} from "./parts.js";
import { fee, listMarkets, phaseOf, readConfig, sweepSplit } from "./readers.js";
import {
  createMarket,
  faucet,
  guardians,
  market,
  mintSets,
  poolTotal,
  pools,
  positions,
  questionHash,
  TTL,
  tusdOf,
  UNIT,
  walletUtxos,
} from "./scenario.testkit.js";

let base: World;

beforeAll(async () => {
  base = await setupWorld();
}, 60_000);

const resolverKey = (w: World) => ({ kind: "key" as const, keyHash: w.resolver.pkh });

/** A market with `k` sets minted by trader 0, who was funded with 1000 tUSD. */
async function tradingMarket(w: World, k = 5n) {
  const [t] = w.traders;
  await faucet(w, t!, 1_000_000_000n);
  const { marketId, terms } = await createMarket(w);
  await mintSets(w, t!, marketId, k);
  return { marketId, terms, trader: t! };
}

async function propose(w: World, marketId: string, outcome: "Yes" | "No" | "Void") {
  const m = await market(w, marketId);
  w.advanceTo(m.datum.resolveAfter);
  const a = proposeResolutionParts(w.ctx, { market: m, outcome, auth: resolverKey(w), now: w.now(), ttlMs: TTL });
  await w.send(w.resolver, a);
  return a.finalizeAfter;
}

describe("Verdict lifecycle on the TxEmulator", () => {
  it("E1: creates a market with resolver consent and mints tUSD from the faucet", async () => {
    const w = await base.fork();
    const [t] = w.traders;
    await faucet(w, t!, 100_000_000n);
    expect(tusdOf(w, t!)).toBe(100_000_000n);

    const { marketId } = await createMarket(w);
    const m = await market(w, marketId);
    expect(m.datum.status).toEqual({ kind: "Open" });
    expect(m.datum.guardian).toEqual({ kind: "script", hash: w.scripts.gNs.hash });
    expect(phaseOf(m.datum, w.now())).toBe("Trading");
    expect((await listMarkets(w.em, w.scripts)).map((x) => x.datum.marketId)).toContain(marketId);

    // The tagged creation fee reached the fee address.
    const feeOut = w.em
      .utxos({ address: w.feeKey.address })
      .find((u) => u.output.plutusData && decodeTag(u.output.plutusData).kind === "CreationFee");
    expect(feeOut?.output.amount.find((a) => a.unit === "lovelace")?.quantity).toBe("2000000");
    expect(decodeTag(feeOut!.output.plutusData!)).toEqual({ kind: "CreationFee", marketId });
  });

  it("E1: refuses a create the resolver key does not sign (C11)", async () => {
    const w = await base.fork();
    const settings = await w.config();
    const now = w.now();
    const action = createMarketParts(w.ctx, {
      seed: walletUtxos(w, w.creator)[0]!,
      settings,
      terms: {
        questionHash: questionHash("consent"),
        collateral: w.tusd,
        unit: UNIT,
        ...marketTimeline(settings.datum.current, now, { ttlMs: TTL }),
        resolver: { kind: "single", credential: { kind: "key", hash: w.resolver.pkh } },
        creator: w.creator.address,
      },
      now,
      ttlMs: TTL,
    });
    // Drop the consent guard: the beacon policy must reject.
    const parts = action.parts.flat(3).filter((p) => !(p && typeof p === "object" && "label" in p && p.label === "resolverConsent"));
    const failures = await w.reject(w.creator, { ...action, parts });
    expect(failures[0]?.tag).toBe("MINT");
  });

  it("E2: mints into a fresh pool, then tops it up", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 5n);
    let ps = await pools(w, marketId);
    expect(ps).toHaveLength(1);
    expect(ps[0]!.collateral).toBe(5n * UNIT + fee(5n, UNIT, 50));

    await mintSets(w, trader, marketId, 3n);
    ps = await pools(w, marketId);
    expect(ps).toHaveLength(1);
    expect(ps[0]!.collateral).toBe(5n * UNIT + fee(5n, UNIT, 50) + 3n * UNIT + fee(3n, UNIT, 50));
    expect(positions(w, trader, marketId)).toEqual({ yes: 8n, no: 8n });
  });

  it("E3: burns complete sets for collateral and pure-burns a single side", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 5n);
    const before = tusdOf(w, trader);
    const poolBefore = await poolTotal(w, marketId);
    const m = await market(w, marketId);
    await w.send(trader, burnSetParts(w.ctx, { market: m, pools: await pools(w, marketId), k: 2n, now: w.now(), ttlMs: TTL }));
    expect(tusdOf(w, trader) - before).toBe(2n * UNIT);
    expect(await poolTotal(w, marketId)).toBe(poolBefore - 2n * UNIT);
    expect(positions(w, trader, marketId)).toEqual({ yes: 3n, no: 3n });

    await w.send(trader, pureBurnParts(w.ctx, { marketId, yes: 1n, no: 0n }));
    expect(positions(w, trader, marketId)).toEqual({ yes: 2n, no: 3n });
    expect(await poolTotal(w, marketId)).toBe(poolBefore - 2n * UNIT);
  });

  it("E4: propose Yes, final by time, the winner redeems u per token", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 5n);
    const f = await propose(w, marketId, "Yes");
    let m = await market(w, marketId);
    expect(m.datum.status).toEqual({ kind: "Proposed", outcome: "Yes", finalizeAfter: f });
    expect(phaseOf(m.datum, w.now())).toBe("Challenge");

    // Still pending: an unpaired redeem is refused off-chain.
    expect(() => redeemParts(w.ctx, { market: m, pools: [], yes: 5n, no: 0n, now: w.now() })).toThrow(/not valid yet|not final/i);

    w.advanceTo(f + 1000);
    m = await market(w, marketId);
    expect(phaseOf(m.datum, w.now())).toBe("Final");
    const before = tusdOf(w, trader);
    const r = redeemParts(w.ctx, { market: m, pools: await pools(w, marketId), yes: 5n, no: 0n, now: w.now(), ttlMs: TTL });
    expect(r.payout).toBe(5n * UNIT);
    await w.send(trader, r);
    expect(tusdOf(w, trader) - before).toBe(5n * UNIT);
    // Only the fee is left in the pool; the losing side is worth nothing.
    expect(await poolTotal(w, marketId)).toBe(fee(5n, UNIT, 50));
    const lose = redeemParts(w.ctx, { market: m, pools: await pools(w, marketId), yes: 0n, no: 5n, now: w.now(), ttlMs: TTL });
    expect(lose.payout).toBe(0n);
    await w.send(trader, lose);
    expect(positions(w, trader, marketId)).toEqual({ yes: 0n, no: 0n });
  });

  it("E5: veto, the dispute lapses, Void pays u/2 per token", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 4n);
    await propose(w, marketId, "Yes");
    let m = await market(w, marketId);
    const v = vetoParts(w.ctx, { market: m, auth: guardians(w), now: w.now(), ttlMs: TTL });
    await w.send(w.guardians[0]!, v);
    m = await market(w, marketId);
    expect(m.datum.status).toEqual({ kind: "Disputed", proposed: "Yes", decideBy: v.decideBy });
    expect(phaseOf(m.datum, w.now())).toBe("Dispute");

    w.advanceTo(v.decideBy + 1000);
    const before = tusdOf(w, trader);
    const r = redeemParts(w.ctx, { market: m, pools: await pools(w, marketId), yes: 3n, no: 0n, now: w.now(), ttlMs: TTL });
    expect(r.payout).toBe((3n * UNIT) / 2n);
    await w.send(trader, r);
    expect(tusdOf(w, trader) - before).toBe((3n * UNIT) / 2n);
  });

  it("E6: veto, arbitrate No, the No holder redeems u per token", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 4n);
    await propose(w, marketId, "Yes");
    let m = await market(w, marketId);
    await w.send(w.guardians[0]!, vetoParts(w.ctx, { market: m, auth: guardians(w), now: w.now(), ttlMs: TTL }));
    m = await market(w, marketId);
    await w.send(
      w.guardians[0]!,
      arbitrateParts(w.ctx, { market: m, outcome: "No", auth: guardians(w), now: w.now(), ttlMs: TTL }),
    );
    m = await market(w, marketId);
    expect(m.datum.status).toEqual({ kind: "Decided", outcome: "No" });

    const before = tusdOf(w, trader);
    const r = redeemParts(w.ctx, { market: m, pools: await pools(w, marketId), yes: 0n, no: 4n, now: w.now(), ttlMs: TTL });
    expect(r.payout).toBe(4n * UNIT);
    await w.send(trader, r);
    expect(tusdOf(w, trader) - before).toBe(4n * UNIT);
  });

  it("E7: no proposal before the timeout, singles pay u/2", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 4n);
    const m = await market(w, marketId);
    w.advanceTo(m.datum.resolutionTimeout + 2000);
    expect(phaseOf(m.datum, w.now())).toBe("TimedOut");
    const before = tusdOf(w, trader);
    const r = redeemParts(w.ctx, { market: m, pools: await pools(w, marketId), yes: 2n, no: 1n, now: w.now(), ttlMs: TTL });
    expect(r.payout).toBe((3n * UNIT) / 2n);
    await w.send(trader, r);
    expect(tusdOf(w, trader) - before).toBe((3n * UNIT) / 2n);
  });

  it("E8: merges two pools into one", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 2n);
    // A second, fresh pool (no top-up).
    const m = await market(w, marketId);
    const settings = await w.config();
    await w.send(trader, mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: [], k: 1n, now: w.now(), ttlMs: TTL }));
    const ps = await pools(w, marketId);
    expect(ps).toHaveLength(2);
    const total = await poolTotal(w, marketId);
    await w.send(trader, mergePoolsParts(w.ctx, { market: m, pools: ps, now: w.now(), ttlMs: TTL }));
    const after = await pools(w, marketId);
    expect(after).toHaveLength(1);
    expect(after[0]!.collateral).toBe(total);
  });

  it("E9: after the claim deadline, sweep splits by role and the creator retires the market", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 4n);
    await propose(w, marketId, "Yes");
    const m = await market(w, marketId);
    w.advanceTo(m.datum.claimDeadline + 2000);
    expect(phaseOf(m.datum, w.now())).toBe("Expired");

    // Redeeming is closed after D (K12); A14 shows the on-chain rejection.
    expect(() => redeemParts(w.ctx, { market: m, pools: [], yes: 1n, no: 0n, now: w.now() })).toThrow(/Window closed/);

    const residual = await poolTotal(w, marketId);
    const split = sweepSplit(residual, m.datum.creatorShareBps);
    const sw = sweepParts(w.ctx, { pools: await pools(w, marketId), now: w.now() });
    expect({ protocol: sw.protocol, creator: sw.creator }).toEqual(split);
    await w.send(trader, sw);
    expect(await pools(w, marketId)).toHaveLength(0);
    const tagged = (addr: string, role: string) =>
      w.em
        .utxos({ address: addr })
        .filter((u) => {
          if (!u.output.plutusData) return false;
          const t = decodeTag(u.output.plutusData);
          return t.kind === "SweepTag" && t.marketId === marketId && t.role === role;
        })
        .reduce((s, u) => s + BigInt(u.output.amount.find((a) => a.unit === w.scripts.testUsd.unit)?.quantity ?? "0"), 0n);
    expect(tagged(plutusAddressToBech32(m.datum.feeAddress, 0), "Protocol")).toBe(split.protocol);
    expect(tagged(w.creator.address, "Creator")).toBe(split.creator);

    await w.send(w.creator, retireParts(w.ctx, { market: m, auth: creatorAuth(m.datum), now: w.now() }));
    expect(await listMarkets(w.em, w.scripts)).toHaveLength(0);
    // Positions can still be destroyed after Retire (A45).
    await w.send(trader, pureBurnParts(w.ctx, { marketId, yes: 4n, no: 4n }));
    expect(positions(w, trader, marketId)).toEqual({ yes: 0n, no: 0n });
  });

  it("E10: pause through S_M propose/apply; entries stop, exits still work", async () => {
    const w = await base.fork();
    const { marketId, trader } = await tradingMarket(w, 4n);
    const signers = w.committee.slice(0, 2).map((k) => k.pkh);
    let settings = await w.config();
    const p = proposeConfigParts(w.ctx, {
      settings,
      next: { ...settings.datum.current, paused: true },
      scUtxo: await w.sc(),
      signers,
      now: w.now(),
    });
    await w.send(w.deployer, p);
    settings = await w.config();
    expect(settings.datum.next?.paused).toBe(true);
    expect(() => applyConfigParts(w.ctx, { settings, scUtxo: {} as never, signers, now: w.now() })).toThrow(/not valid yet/i);
    w.advanceTo(settings.datum.nextApply! + 1000);
    await w.send(w.deployer, applyConfigParts(w.ctx, { settings, scUtxo: await w.sc(), signers, now: w.now() }));
    settings = (await readConfig(w.em, w.scripts))!;
    expect(settings.datum.current.paused).toBe(true);

    // Entries: minting and creating are rejected on chain (C5, K1).
    const m = await market(w, marketId);
    await expect(
      w.reject(trader, mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: await pools(w, marketId), k: 1n, now: w.now(), ttlMs: TTL })),
    ).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ tag: "REWARD" })]));
    const unpausedView = { ...settings, datum: { ...settings.datum, current: { ...settings.datum.current, paused: false } } };
    const now = w.now();
    const create = createMarketParts(w.ctx, {
      seed: walletUtxos(w, w.creator)[0]!,
      settings: unpausedView,
      terms: {
        questionHash: questionHash("paused"),
        collateral: w.tusd,
        unit: UNIT,
        ...marketTimeline(settings.datum.current, now, { ttlMs: TTL }),
        resolver: { kind: "single", credential: { kind: "key", hash: w.resolver.pkh } },
        creator: w.creator.address,
      },
      now,
      ttlMs: TTL,
    });
    await expect(w.reject(w.creator, create)).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ tag: "MINT" })]),
    );

    // Exits: burn sets now, redeem after a timeout.
    const before = tusdOf(w, trader);
    await w.send(trader, burnSetParts(w.ctx, { market: m, pools: await pools(w, marketId), k: 1n, now: w.now(), ttlMs: TTL }));
    expect(tusdOf(w, trader) - before).toBe(UNIT);
    w.advanceTo(m.datum.resolutionTimeout + 2000);
    await w.send(trader, redeemParts(w.ctx, { market: m, pools: await pools(w, marketId), yes: 3n, no: 0n, now: w.now(), ttlMs: TTL }));
    expect(tusdOf(w, trader) - before).toBe(UNIT + (3n * UNIT) / 2n);
  });
});
