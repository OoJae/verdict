// Must-reject pairs (spec §C.5) on the TxEmulator: every case is a base
// transaction that is accepted plus a mutation of it that fails script
// evaluation (TxBuildError EVALUATION_FAILED, never a builder error such as
// DUPLICATE_PART). The base is submitted on a fork of the same ledger the
// mutation is evaluated on.

import { mConStr0, mint, output, type PartEntry, type TxPart } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import { poolDatumToData, tagToData } from "./codec.js";
import { setupWorld, type Key, type World } from "./emulator.testkit.js";
import {
  type Action,
  accountantParts,
  burnSetParts,
  mergePoolsParts,
  mintSetParts,
  proposeResolutionParts,
  pureBurnParts,
  redeemParts,
  sweepParts,
  type VerdictContext,
} from "./parts.js";
import { canonical, collateralUnit } from "./readers.js";
import {
  createMarket,
  faucet,
  market,
  mintSets,
  pools,
  TTL,
  UNIT,
} from "./scenario.testkit.js";
import { noName, yesName } from "./scripts.js";
import type { MarketDatum } from "./types.js";
import { plutusAddressToBech32 } from "./codec.js";

let base: World;

beforeAll(async () => {
  base = await setupWorld();
  await faucet(base, base.traders[0]!, 1_000_000_000n);
  await faucet(base, base.traders[1]!, 1_000_000_000n);
}, 60_000);

type Failure = Awaited<ReturnType<World["reject"]>>[number];

/** Submit `ok` on a fork (must be accepted) and evaluate `bad` on `w` (must fail). */
async function pair(w: World, payer: Key, ok: Action, bad: Action): Promise<Failure[]> {
  const f = await w.fork();
  await f.send(payer, ok);
  const failures = await w.reject(payer, bad);
  expect(failures.length).toBeGreaterThan(0);
  return failures;
}

function flat(a: Action): TxPart[] {
  const out: TxPart[] = [];
  const walk = (e: PartEntry) => {
    if (!e) return;
    if (Array.isArray(e)) e.forEach(walk);
    else out.push(e as TxPart);
  };
  a.parts.forEach(walk);
  return out;
}

/** The action with parts labelled `label` replaced (or dropped when `by` is empty). */
function swap(a: Action, label: string, by: PartEntry[]): Action {
  let done = false;
  const parts: PartEntry[] = [];
  for (const p of flat(a)) {
    if (p.label === label && !done) {
      parts.push(...by);
      done = true;
    } else if (p.label !== label) {
      parts.push(p);
    }
  }
  if (!done) throw new Error(`no part labelled ${label}`);
  return { ...a, parts };
}

function positionsPart(ctx: VerdictContext, m: string, yes: bigint, no: bigint): TxPart {
  const assets: Record<string, bigint> = {};
  if (yes !== 0n) assets[yesName(m)] = yes;
  if (no !== 0n) assets[noName(m)] = no;
  return mint.plutus({
    script: ctx.refs?.pool ? { reference: ctx.refs.pool } : ctx.scripts.pool.script,
    redeemer: { data: mConStr0([]) },
    assets,
    label: "positions",
  });
}

function poolOut(ctx: VerdictContext, md: MarketDatum, collateral: bigint): TxPart {
  return output({
    label: "pool",
    address: ctx.scripts.pool.address,
    value: collateral > 0n ? { [collateralUnit(md.collateral)]: collateral } : {},
    datum: { type: "inline", data: poolDatumToData(canonical(md)) },
  });
}

const accountant = (f: Failure[]) => f.some((x) => x.tag === "REWARD" && x.label === "accountant");

describe("Must-reject pairs on the TxEmulator", () => {
  it("A9 (K2): minting 10 YES with 9 NO is rejected", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const { marketId } = await createMarket(w);
    const m = await market(w, marketId);
    const settings = await w.config();
    const ok = mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: [], k: 10n, now: w.now(), ttlMs: TTL });
    const bad = swap(ok, "positions", [positionsPart(w.ctx, marketId, 10n, 9n)]);
    expect(accountant(await pair(w, t, ok, bad))).toBe(true);
  });

  it("A3 (K11): minting one slot after the cutoff, or with no upper bound, is rejected", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const { marketId } = await createMarket(w);
    const m = await market(w, marketId);
    w.advanceTo(m.datum.cutoff - 5_000);
    const settings = await w.config();
    const ok = mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: [], k: 1n, now: w.now(), ttlMs: TTL });
    expect(ok.window.until).toBeLessThanOrEqual(m.datum.cutoff);
    const late = { ...ok, window: { until: m.datum.cutoff + 1000 } };
    expect(accountant(await pair(w, t, ok, late))).toBe(true);
    // hi = +infinity: the accountant refuses an unbounded ACCOUNT run (K12 is checked before K11).
    const open = { ...ok, window: {} };
    expect(accountant(await w.reject(t, open))).toBe(true);
  });

  it("A2 (K5 bound): two pool inputs may not each pay the redeem", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const { marketId } = await createMarket(w);
    let m = await market(w, marketId);
    const settings = await w.config();
    // Two pools of 3 sets each.
    for (let i = 0; i < 2; i++) {
      await w.send(t, mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: [], k: 3n, now: w.now(), ttlMs: TTL }));
    }
    w.advanceTo(m.datum.resolveAfter);
    const p = proposeResolutionParts(w.ctx, {
      market: m,
      outcome: "Yes",
      auth: { kind: "key", keyHash: w.resolver.pkh },
      now: w.now(),
      ttlMs: TTL,
    });
    await w.send(w.resolver, p);
    w.advanceTo(p.finalizeAfter + 1000);
    m = await market(w, marketId);
    const ps = await pools(w, marketId);
    const total = ps.reduce((s, x) => s + x.collateral, 0n);
    const ok = redeemParts(w.ctx, { market: m, pools: ps, yes: 4n, no: 0n, now: w.now(), ttlMs: TTL });
    expect(flat(ok).filter((x) => x.kind === "spend")).toHaveLength(2);
    // Each pool input "pays" the 4u claim: the output keeps total - 8u.
    const bad = swap(ok, "pool", [poolOut(w.ctx, m.datum, total - 8n * UNIT)]);
    expect(accountant(await pair(w, t, ok, bad))).toBe(true);
  });

  it("A11 (K10x): a no-op accountant run, or spending one pool and recreating it, is rejected", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const { marketId } = await createMarket(w);
    const m = await market(w, marketId);
    const settings = await w.config();
    for (let i = 0; i < 2; i++) {
      await w.send(t, mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: [], k: 1n, now: w.now(), ttlMs: TTL }));
    }
    const ps = await pools(w, marketId);
    const ok = mergePoolsParts(w.ctx, { market: m, pools: ps, now: w.now(), ttlMs: TTL });
    // No-op: the market reference and the withdrawal, nothing else.
    const noop: Action = {
      window: ok.window,
      parts: flat(ok).filter((x) => x.kind === "referenceInput" || x.kind === "withdrawal"),
    };
    expect(accountant(await pair(w, t, ok, noop))).toBe(true);
    // A39: spend one pool and recreate it unchanged.
    const touch = mergePoolsParts(w.ctx, { market: m, pools: [ps[0]!, ps[1]!], now: w.now(), ttlMs: TTL });
    const one: Action = {
      window: touch.window,
      parts: [
        ...flat(touch).filter((x) => !(x.kind === "spend" && x.utxo?.txHash === ps[1]!.utxo.input.txHash && x.utxo.outputIndex === ps[1]!.utxo.input.outputIndex) && x.label !== "pool"),
        poolOut(w.ctx, m.datum, ps[0]!.collateral),
      ],
    };
    expect(accountant(await w.reject(t, one))).toBe(true);
  });

  it("A12 (K9): an unpaired burn during the challenge window is rejected", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const { marketId } = await createMarket(w);
    await mintSets(w, t, marketId, 4n);
    let m = await market(w, marketId);
    w.advanceTo(m.datum.resolveAfter);
    await w.send(
      w.resolver,
      proposeResolutionParts(w.ctx, { market: m, outcome: "Yes", auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL }),
    );
    m = await market(w, marketId);
    expect(m.datum.status.kind).toBe("Proposed");
    const ps = await pools(w, marketId);
    const ok = burnSetParts(w.ctx, { market: m, pools: ps, k: 1n, now: w.now(), ttlMs: TTL });
    // Burn one YES alone and take u out of the pool while the proposal can still be vetoed.
    const total = ps.reduce((s, x) => s + x.collateral, 0n);
    const bad = swap(swap(ok, "positions", [positionsPart(w.ctx, marketId, -1n, 0n)]), "pool", [poolOut(w.ctx, m.datum, total - UNIT)]);
    expect(accountant(await pair(w, t, ok, bad))).toBe(true);
  });

  it("A14 (K12): a redeem whose window straddles the claim deadline is rejected", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const { marketId } = await createMarket(w);
    await mintSets(w, t, marketId, 2n);
    let m = await market(w, marketId);
    w.advanceTo(m.datum.resolveAfter);
    const p = proposeResolutionParts(w.ctx, { market: m, outcome: "No", auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL });
    await w.send(w.resolver, p);
    m = await market(w, marketId);
    w.advanceTo(m.datum.claimDeadline - 20_000);
    const ok = redeemParts(w.ctx, { market: m, pools: await pools(w, marketId), yes: 0n, no: 2n, now: w.now(), ttlMs: TTL });
    expect(ok.window.until).toBeLessThanOrEqual(m.datum.claimDeadline);
    const straddle = { ...ok, window: { from: ok.window.from, until: m.datum.claimDeadline + 1000 } };
    expect(accountant(await pair(w, t, ok, straddle))).toBe(true);
  });

  it("A15 (K13): sweeping before D, short, untagged or single-output sweeps are rejected", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const { marketId } = await createMarket(w);
    await mintSets(w, t, marketId, 3n);
    const m = await market(w, marketId);
    w.advanceTo(m.datum.claimDeadline + 5_000);
    const ps = await pools(w, marketId);
    const ok = sweepParts(w.ctx, { pools: ps, now: w.now() });
    expect(ok.protocol).toBeGreaterThan(0n);
    expect(ok.creator).toBeGreaterThan(0n);
    const unit = collateralUnit(m.datum.collateral);
    const feeAddr = plutusAddressToBech32(m.datum.feeAddress, 0);
    const tag = (role: "Protocol" | "Creator") => ({
      type: "inline" as const,
      data: tagToData({ kind: "SweepTag", marketId, role }),
    });

    // Before D: a lower bound at D runs the ACCOUNT branch, which needs the beacon reference.
    expect(accountant(await pair(w, t, ok, { ...ok, window: { from: m.datum.claimDeadline } }))).toBe(true);
    // Short protocol share.
    const short = swap(ok, "sweepProtocol", [output({ label: "sweepProtocol", address: feeAddr, value: { [unit]: ok.protocol - 1n }, datum: tag("Protocol") })]);
    expect(accountant(await w.reject(t, short))).toBe(true);
    // Untagged protocol share.
    const untagged = swap(ok, "sweepProtocol", [output({ label: "sweepProtocol", address: feeAddr, value: { [unit]: ok.protocol } })]);
    expect(accountant(await w.reject(t, untagged))).toBe(true);
    // Both shares in one Protocol-tagged output: the creator's share is missing.
    const merged = swap(swap(ok, "sweepCreator", []), "sweepProtocol", [
      output({ label: "sweepProtocol", address: feeAddr, value: { [unit]: ok.protocol + ok.creator }, datum: tag("Protocol") }),
    ]);
    expect(accountant(await w.reject(t, merged))).toBe(true);
  });

  it("A33 (K16): minting on a market whose resolver is Script(pool) is rejected; the threat it blocks is real", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const attacker = w.traders[1]!;
    const honest = await createMarket(w);
    const poisoned = await createMarket(w, {
      resolver: { kind: "single", credential: { kind: "script", hash: w.scripts.pool.hash } },
      allowUnverifiedResolver: true,
    });
    const settings = await w.config();
    const hm = await market(w, honest.marketId);
    const pm = await market(w, poisoned.marketId);
    const ok = mintSetParts(w.ctx, { market: hm, settings: settings.utxo, pools: [], k: 2n, now: w.now(), ttlMs: TTL });
    const bad = mintSetParts(w.ctx, { market: pm, settings: settings.utxo, pools: [], k: 2n, now: w.now(), ttlMs: TTL });
    expect(accountant(await pair(w, t, ok, bad))).toBe(true);

    // Control: anyone holding a position of ANY market can satisfy Script(pool)
    // with a pure burn, and so propose on the poisoned market. K16 is what
    // keeps such a market from ever holding collateral.
    await mintSets(w, attacker, honest.marketId, 1n);
    w.advanceTo(pm.datum.resolveAfter);
    const burn = pureBurnParts(w.ctx, { marketId: honest.marketId, yes: 1n, no: 0n });
    const propose = proposeResolutionParts(w.ctx, {
      market: pm,
      outcome: "Yes",
      auth: { kind: "parts", parts: burn.parts },
      now: w.now(),
      ttlMs: TTL,
    });
    await w.send(attacker, propose);
    expect((await market(w, poisoned.marketId)).datum.status.kind).toBe("Proposed");
  });

  it("A23 (K15): a pool spend without the accountant withdrawal is rejected", async () => {
    const w = await base.fork();
    const t = w.traders[0]!;
    const { marketId } = await createMarket(w);
    await mintSets(w, t, marketId, 2n);
    const m = await market(w, marketId);
    const ok = burnSetParts(w.ctx, { market: m, pools: await pools(w, marketId), k: 1n, now: w.now(), ttlMs: TTL });
    const bad = swap(ok, "accountant", []);
    const f = await pair(w, t, ok, bad);
    expect(f.some((x) => x.tag === "SPEND" || x.tag === "MINT")).toBe(true);
    void accountantParts;
  });
});
