// Verdict end to end on a local Yaci devnet (a subset of the lifecycle cases).
//
// Gated like every devnet test here: it runs only when INDEXER_URL points at a
// devnet (exported by the devnet component's `just test`, or written to ../.env
// by its `just dev`) and the blueprint is bundled. Otherwise it skips, except
// that CARDANO_INIT_REQUIRE_DEVNET turns "devnet live, nothing to test" into a
// failure.
//
// One deploy through the Node path (connectFromEnv, then deployOn, with the
// role wallets of a throwaway mnemonic funded from the faucet), then one story
// on the chain's own clock. Three markets run side by side so that their
// windows overlap and the whole file takes a few minutes:
//
//   A  Y1  mint into a fresh pool, top up, burn a set, propose Yes, final by
//          time, the winner redeems u per token (E1-E4)
//      Y5  A9 (10 YES with 9 NO) and A3 (one slot past the cutoff, or no upper
//          bound)
//   C  Y2  propose, guardian veto, the dispute lapses, Void pays u/2 (E5)
//   M  Y2  no proposal, timeout, singles pay u/2 (E7)
//      Y5  A14 (a redeem whose window straddles the claim deadline)
//      Y3  after the claim deadline: sweep by role, retire (E9)
//   V  L1 venue, once the rest is done: mm quotes a YES ask and a NO bid,
//      alice buys YES in one signature (mint + a fill of the NO bid), bob
//      fills part of the ask (and A31's short payment fails evaluation),
//      mm cancels both for the proceeds
//
// Every must-reject pair submits the base transaction, which lands, and builds
// its mutation from the same chain state, which fails script evaluation twice:
// in the local evaluator the SDK builds with, and in the chain's own evaluator
// (Yaci Store's `utils/txs/evaluate`, backed by Ogmios and the node's ledger).
// Both must name the same failing redeemers.
//
// Validity upper bounds stay short: this devnet (k = 100, f = 1) only converts
// slots to time within its forecast horizon, 3k/f = 300 slots (5 minutes).

import { createHash } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, TxBuildError, TxBuilder } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import {
  causeText,
  type Connection,
  connectFromEnv,
  deployOn,
  fundRolesOnDevnet,
  loadRecord,
  type Role,
  runtimeOn,
  saveRecord,
  type VerdictRuntime,
} from "../deploy-node.js";
import { waitUntil } from "../chain.js";
import { decodeTag, plutusAddressToBech32 } from "./codec.js";
import { orderNext, positionsPart, swap } from "./mutate.testkit.js";
import {
  type Action,
  burnSetParts,
  buyParts,
  cancelOrderParts,
  compose,
  createMarketParts,
  creatorAuth,
  faucetParts,
  guardianAuth,
  mintSetParts,
  orderLabel,
  orderNextLabel,
  placeOrderParts,
  proposeResolutionParts,
  redeemParts,
  retireParts,
  sweepParts,
  vetoParts,
} from "./parts.js";
import {
  bestBidAsk,
  fee,
  getMarket,
  isCanonicalPool,
  listMarkets,
  listOrders,
  listPools,
  type MarketUtxo,
  phaseOf,
  type PoolUtxo,
  positionsOf,
  quantityOf,
  readCommittee,
  readConfig,
  readOrder,
  sweepSplit,
} from "./readers.js";
import { hasBundledBlueprint, noName, TUSD_NAME, yesName } from "./scripts.js";
import type { Outcome } from "./types.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the strict gate), a skip is a failure, but only once a devnet
// is actually live (INDEXER_URL set).
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Verdict on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint — build the on-chain component before running this.");
    });
  });
}

const S = 1000;
/** Validity length of every action. */
const TTL = 20 * S;
/** 2 tUSD per complete set. */
const UNIT = 2_000_000n;

const log = (msg: string) => console.log(`[devnet] ${msg}`);

let conn: Connection;
let rt: VerdictRuntime;
/** Builds with the chain's evaluator instead of the local one. */
let chainBuilder: TxBuilder;

const send = async (label: string, payer: Role, action: Action, signers: Role[] = []): Promise<BuiltTx> => {
  const built = await rt.send(payer, action, signers);
  log(`${label}: ${built.txHash}`);
  return built;
};

/** Build `action` with `builder`; the build must fail script evaluation. */
async function evaluationFailure(builder: TxBuilder, payer: Role, action: Action) {
  try {
    await builder.build(compose(action), { payer: rt.wallets[payer].wallet });
  } catch (e) {
    if (TxBuildError.is(e, "EVALUATION_FAILED")) return e;
    throw e;
  }
  throw new Error("Expected script evaluation to fail, but the transaction built");
}

/** Ogmios's name for each redeemer tag Mesh reports. */
const PURPOSE: Record<string, string> = { SPEND: "spend", MINT: "mint", CERT: "publish", REWARD: "withdraw", VOTE: "vote", PROPOSE: "propose" };

/**
 * The redeemers the chain's evaluator reports as failing. Yaci Store relays
 * Ogmios's EvaluateTx answer; code 3010 means scripts ran and failed (other
 * codes mean the transaction itself was refused before any script ran).
 */
function chainFailures(err: unknown): { purpose: string; index: number }[] {
  type Ogmios = { result?: { EvaluationFailure?: { code?: number; data?: { validator?: { index: number; purpose: string } }[] } } };
  let failure: NonNullable<Ogmios["result"]>["EvaluationFailure"];
  try {
    const http = JSON.parse(String((err as { cause?: unknown }).cause)) as { data?: { message?: string } };
    failure = (JSON.parse(http.data?.message ?? "null") as Ogmios | null)?.result?.EvaluationFailure;
  } catch {
    failure = undefined;
  }
  if (failure?.code !== 3010) throw new Error(`The chain's evaluator did not report failing scripts: ${causeText(err)}`);
  return (failure.data ?? []).map((d) => ({ purpose: d.validator!.purpose, index: d.validator!.index }));
}

const byPointer = (a: { purpose: string; index: number }, b: { purpose: string; index: number }) =>
  a.purpose === b.purpose ? a.index - b.index : a.purpose < b.purpose ? -1 : 1;

/**
 * The mutation fails script evaluation locally and on the chain's evaluator,
 * and both blame the same redeemers. Returns the local failures (tag, index
 * and part label).
 */
async function rejected(payer: Role, action: Action) {
  const local = (await evaluationFailure(rt.builder, payer, action)).details.failures.map((f) => ({
    tag: f.tag,
    index: f.index,
    label: f.label,
  }));
  // Under load the devnet's evaluator sometimes answers with an empty 500, or
  // does not know the latest UTxOs yet. That is no verdict on the scripts: ask
  // again. A transaction it accepts still fails the test at once.
  const ask = async (tries: number): Promise<{ purpose: string; index: number }[]> => {
    const err = await evaluationFailure(chainBuilder, payer, action);
    try {
      return chainFailures(err);
    } catch (e) {
      if (tries <= 1) throw e;
      log(`the chain's evaluator gave no answer, asking again: ${causeText(err).slice(0, 120)}`);
      await new Promise((r) => setTimeout(r, 2_500));
      return ask(tries - 1);
    }
  };
  const chain = await ask(6);
  expect(chain.sort(byPointer)).toEqual(local.map((f) => ({ purpose: PURPOSE[f.tag] ?? f.tag, index: f.index })).sort(byPointer));
  return { failures: local };
}

const accountantFailed = (r: { failures: { tag: string; label?: string }[] }) =>
  r.failures.some((f) => f.tag === "REWARD" && f.label === "accountant");

async function utxosOf(role: Role) {
  try {
    return await rt.provider.fetchAddressUTxOs(rt.wallets[role].address);
  } catch {
    return [];
  }
}

async function tusdOf(role: Role): Promise<bigint> {
  return (await utxosOf(role)).reduce((s, u) => s + quantityOf(u, rt.scripts.testUsd.unit), 0n);
}

async function positions(role: Role, marketId: string) {
  return positionsOf(await utxosOf(role), rt.scripts, marketId);
}

async function market(marketId: string): Promise<MarketUtxo> {
  const m = await getMarket(rt.provider, rt.scripts, marketId);
  if (!m) throw new Error(`market ${marketId} not found`);
  return m;
}

async function pools(m: MarketUtxo): Promise<PoolUtxo[]> {
  return (await listPools(rt.provider, rt.scripts, m.datum.marketId))
    .filter((p) => isCanonicalPool(p, m.datum, rt.scripts))
    .sort((a, b) => (a.collateral === b.collateral ? 0 : a.collateral > b.collateral ? -1 : 1));
}

async function poolTotal(m: MarketUtxo): Promise<bigint> {
  return (await pools(m)).reduce((s, p) => s + p.collateral, 0n);
}

const at = (time: number) => waitUntil(rt.provider, time);

type Times = { cutoff: number; resolutionTimeout: number; claimDeadline: number };

/** Create a market resolved by the resolver role, with its consent (C11). */
function createAction(label: string, seed: Parameters<typeof createMarketParts>[1]["seed"], settings: NonNullable<Awaited<ReturnType<typeof readConfig>>>, times: Times, now: number) {
  return createMarketParts(rt.ctx, {
    seed,
    settings,
    terms: {
      questionHash: createHash("sha256").update(`Devnet market ${label} at ${now}`).digest("hex"),
      collateral: { policy: rt.scripts.testUsd.hash, name: TUSD_NAME },
      unit: UNIT,
      cutoff: times.cutoff,
      resolveAfter: times.cutoff,
      resolutionTimeout: times.resolutionTimeout,
      claimDeadline: times.claimDeadline,
      resolver: { kind: "single", credential: { kind: "key", hash: rt.wallets.resolver.pkh } },
      creator: rt.wallets.creator.address,
    },
    now,
    ttlMs: TTL,
  });
}

async function createMarket(label: string, times: Times): Promise<string> {
  const settings = await readConfig(rt.provider, rt.scripts);
  if (!settings) throw new Error("S_M is not on chain");
  const seed = (await rt.wallets.creator.wallet.getUtxos()).find(
    (u) => u.output.amount.length === 1 && !u.output.scriptRef,
  );
  if (!seed) throw new Error("the creator has no ADA-only UTxO");
  const action = createAction(label, seed, settings, times, await rt.now());
  await send(`create ${label}`, "creator", action, ["resolver"]);
  return action.marketId;
}

async function mint(label: string, who: Role, marketId: string, k: bigint, ttlMs = TTL): Promise<void> {
  const m = await market(marketId);
  const settings = (await readConfig(rt.provider, rt.scripts))!;
  const action = mintSetParts(rt.ctx, { market: m, settings: settings.utxo, pools: await pools(m), k, now: await rt.now(), ttlMs });
  await send(label, who, action);
}

async function redeem(label: string, who: Role, marketId: string, yes: bigint, no: bigint) {
  const m = await market(marketId);
  const action = redeemParts(rt.ctx, { market: m, pools: await pools(m), yes, no, now: await rt.now(), ttlMs: TTL });
  await send(label, who, action);
  return action.payout;
}

async function propose(marketId: string, outcome: Outcome): Promise<number> {
  const m = await market(marketId);
  await at(m.datum.resolveAfter);
  const action = proposeResolutionParts(rt.ctx, {
    market: m,
    outcome,
    auth: { kind: "key", keyHash: rt.wallets.resolver.pkh },
    now: await rt.now(),
    ttlMs: TTL,
  });
  await send(`propose ${outcome}`, "resolver", action);
  return action.finalizeAfter;
}

// The story's schedule, from T0 (the chain time once the traders hold tUSD).
// A's trading window holds its mints and the A9/A3 pairs; C's resolution window
// stays open until A3 is done; M's claim deadline falls after A and C settle.
let T0 = 0;
const ids = { A: "", C: "", M: "" };
const times = (): Record<"A" | "C" | "M", Times> => ({
  M: { cutoff: T0 + 50 * S, resolutionTimeout: T0 + 62 * S, claimDeadline: T0 + 260 * S },
  C: { cutoff: T0 + 55 * S, resolutionTimeout: T0 + 150 * S, claimDeadline: T0 + 300 * S },
  A: { cutoff: T0 + 100 * S, resolutionTimeout: T0 + 145 * S, claimDeadline: T0 + 300 * S },
});
// What the steps leave behind for later ones.
const state = { mintFees: 0n, decideByC: 0 };

(canRun ? describe.sequential : describe.skip)("Verdict on a Yaci devnet", () => {
  beforeAll(async () => {
    const words = MeshWallet.brew() as string[];
    conn = await connectFromEnv("devnet", log, { mnemonic: words });
    expect(await fundRolesOnDevnet(conn)).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "verdict-devnet-"));
    const { record } = await deployOn(conn, { save: (r) => saveRecord(r, dir) });
    expect(loadRecord("devnet", dir)).toEqual(record);
    rt = await runtimeOn(conn, record);
    // Order continuations are sized on the chain's own min-UTxO price.
    rt.ctx.coinsPerUtxoSize = (await rt.builder.chain()).params.coinsPerUtxoSize;
    chainBuilder = new TxBuilder({ network: rt.networkInput, provider: rt.provider, evaluator: rt.provider });
  }, 600_000);

  it("deploys through the Node path; a resumed deploy submits nothing", async () => {
    expect(Object.keys(rt.refs).sort()).toEqual(["committee", "order", "outcome", "pool", "sm", "testUsd"]);
    const sm = await readConfig(rt.provider, rt.scripts);
    expect(sm?.datum.current.guardian).toEqual({ kind: "script", hash: rt.scripts.gNs.hash });
    expect(sm?.datum.current.paused).toBe(false);
    const sc = await readCommittee(rt.provider, rt.scripts);
    expect(sc?.current).toEqual({
      members: [rt.wallets.c1.pkh, rt.wallets.c2.pkh, rt.wallets.c3.pkh],
      threshold: 2,
    });
    expect(await tusdOf("deployer")).toBe(1_000_000_000n);

    const again = await deployOn(conn, { prev: rt.record });
    expect(again.record.txs).toEqual(rt.record.txs);
  }, 120_000);

  it("E1 (Y1): faucets tUSD, refuses a create without the resolver's consent, creates three markets", async () => {
    for (const who of ["alice", "bob"] as const) {
      await send(`faucet ${who}`, who, faucetParts(rt.ctx, { amount: 100_000_000n }));
      expect(await tusdOf(who)).toBe(100_000_000n);
    }
    T0 = await rt.now();

    // C11: without the resolver's signature the beacon policy refuses.
    const settings = (await readConfig(rt.provider, rt.scripts))!;
    const seed = (await rt.wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
    const unconsented = swap(createAction("unconsented", seed, settings, times().A, T0), "resolverConsent", []);
    const r = await rejected("creator", unconsented);
    expect(r.failures.map((f) => f.tag)).toContain("MINT");

    for (const label of ["M", "C", "A"] as const) ids[label] = await createMarket(label, times()[label]);
    const listed = (await listMarkets(rt.provider, rt.scripts)).map((m) => m.datum.marketId);
    expect(listed).toEqual(expect.arrayContaining(Object.values(ids)));
    const a = await market(ids.A);
    expect(a.datum.status).toEqual({ kind: "Open" });
    expect(a.datum.guardian).toEqual({ kind: "script", hash: rt.scripts.gNs.hash });
    expect(phaseOf(a.datum, await rt.now())).toBe("Trading");

    // Each create paid its tagged creation fee to the fee address.
    const feeUtxos = await rt.provider.fetchAddressUTxOs(plutusAddressToBech32(a.datum.feeAddress, 0));
    const tagged = feeUtxos
      .filter((u) => u.output.plutusData && decodeTag(u.output.plutusData).kind === "CreationFee")
      .map((u) => decodeTag(u.output.plutusData!));
    expect(tagged).toEqual(expect.arrayContaining(Object.values(ids).map((marketId) => ({ kind: "CreationFee", marketId }))));
  }, 180_000);

  it("E2, E3 (Y1): mints into fresh pools, tops one up, burns a set", async () => {
    await mint("mint M", "bob", ids.M, 4n);
    await mint("mint C", "bob", ids.C, 4n);

    const a = await market(ids.A);
    await mint("mint A (fresh pool)", "alice", ids.A, 5n);
    expect((await pools(a)).map((p) => p.collateral)).toEqual([5n * UNIT + fee(5n, UNIT, 50)]);
    await mint("mint A (top-up)", "alice", ids.A, 3n);
    const after = await pools(a);
    expect(after).toHaveLength(1);
    expect(after[0]!.collateral).toBe(8n * UNIT + fee(5n, UNIT, 50) + fee(3n, UNIT, 50));
    expect(await positions("alice", ids.A)).toEqual({ yes: 8n, no: 8n });
    state.mintFees = fee(5n, UNIT, 50) + fee(3n, UNIT, 50);

    const before = await tusdOf("alice");
    await send("burn A", "alice", burnSetParts(rt.ctx, { market: a, pools: after, k: 2n, now: await rt.now(), ttlMs: TTL }));
    expect((await tusdOf("alice")) - before).toBe(2n * UNIT);
    expect(await positions("alice", ids.A)).toEqual({ yes: 6n, no: 6n });
  }, 180_000);

  it("A9 (Y5): minting 10 YES with 9 NO fails evaluation; the equal mint lands", async () => {
    const a = await market(ids.A);
    const settings = (await readConfig(rt.provider, rt.scripts))!;
    const ok = mintSetParts(rt.ctx, { market: a, settings: settings.utxo, pools: await pools(a), k: 10n, now: await rt.now(), ttlMs: TTL });
    const bad = swap(ok, "positions", [positionsPart(rt.ctx, ids.A, 10n, 9n)]);
    expect(accountantFailed(await rejected("alice", bad))).toBe(true);
    await send("A9 base", "alice", ok);
    expect(await positions("alice", ids.A)).toEqual({ yes: 16n, no: 16n });
    state.mintFees += fee(10n, UNIT, 50);
  }, 180_000);

  it("A3 (Y5): minting one slot past the cutoff, or with no upper bound, fails evaluation; minting up to it lands", async () => {
    const a = await market(ids.A);
    // Close enough that the base's upper bound is the cutoff itself.
    await at(a.datum.cutoff - 35 * S);
    const settings = (await readConfig(rt.provider, rt.scripts))!;
    const ok = mintSetParts(rt.ctx, { market: a, settings: settings.utxo, pools: await pools(a), k: 1n, now: await rt.now(), ttlMs: 40 * S });
    expect(ok.window.until).toBe(a.datum.cutoff);
    expect(accountantFailed(await rejected("alice", { ...ok, window: { until: a.datum.cutoff + S } }))).toBe(true);
    expect(accountantFailed(await rejected("alice", { ...ok, window: {} }))).toBe(true);
    await send("A3 base", "alice", ok);
    expect(await positions("alice", ids.A)).toEqual({ yes: 17n, no: 17n });
    state.mintFees += fee(1n, UNIT, 50);
  }, 180_000);

  it("E7 (Y2): M times out without a proposal; singles pay u/2", async () => {
    const m = await market(ids.M);
    await at(m.datum.resolutionTimeout + S);
    expect(phaseOf(m.datum, await rt.now())).toBe("TimedOut");
    const before = await tusdOf("bob");
    const payout = await redeem("redeem M (timed out)", "bob", ids.M, 2n, 1n);
    expect(payout).toBe((3n * UNIT) / 2n);
    expect((await tusdOf("bob")) - before).toBe((3n * UNIT) / 2n);
    expect(await positions("bob", ids.M)).toEqual({ yes: 2n, no: 3n });
  }, 180_000);

  it("E5 (Y2): the resolver proposes C and the guardian vetoes it", async () => {
    await propose(ids.C, "Yes");
    let c = await market(ids.C);
    expect(c.datum.status.kind).toBe("Proposed");
    const veto = vetoParts(rt.ctx, {
      market: c,
      auth: guardianAuth(rt.ctx, [rt.wallets.g1.pkh, rt.wallets.g2.pkh]),
      now: await rt.now(),
      ttlMs: TTL,
    });
    await send("veto C", "g1", veto, ["g1", "g2"]);
    c = await market(ids.C);
    expect(c.datum.status).toEqual({ kind: "Disputed", proposed: "Yes", decideBy: veto.decideBy });
    expect(phaseOf(c.datum, await rt.now())).toBe("Dispute");
    state.decideByC = veto.decideBy;
  }, 180_000);

  it("E4 (Y1): A is proposed Yes, final by time, and the winner redeems u per token", async () => {
    const finalizeAfter = await propose(ids.A, "Yes");
    let a = await market(ids.A);
    expect(a.datum.status).toEqual({ kind: "Proposed", outcome: "Yes", finalizeAfter });
    expect(phaseOf(a.datum, await rt.now())).toBe("Challenge");
    // Still pending: the SDK refuses an unpaired redeem.
    const pendingNow = await rt.now();
    expect(() => redeemParts(rt.ctx, { market: a, pools: [], yes: 17n, no: 0n, now: pendingNow })).toThrow(/not valid yet|not final/i);

    await at(finalizeAfter + S);
    a = await market(ids.A);
    expect(phaseOf(a.datum, await rt.now())).toBe("Final");
    const before = await tusdOf("alice");
    expect(await redeem("redeem A (winner)", "alice", ids.A, 17n, 0n)).toBe(17n * UNIT);
    expect((await tusdOf("alice")) - before).toBe(17n * UNIT);
    // Only the mint fees are left in the pool; the losing side is worth nothing.
    expect(await poolTotal(a)).toBe(state.mintFees);
    expect(await redeem("redeem A (loser)", "alice", ids.A, 0n, 17n)).toBe(0n);
    expect(await positions("alice", ids.A)).toEqual({ yes: 0n, no: 0n });
  }, 300_000);

  it("E5 (Y2): C's dispute lapses and Void pays u/2", async () => {
    await at(state.decideByC + S);
    const before = await tusdOf("bob");
    expect(await redeem("redeem C (void)", "bob", ids.C, 3n, 0n)).toBe((3n * UNIT) / 2n);
    expect((await tusdOf("bob")) - before).toBe((3n * UNIT) / 2n);
  }, 180_000);

  it("A14 (Y5): a redeem whose window straddles M's claim deadline fails evaluation; one up to it lands", async () => {
    let m = await market(ids.M);
    await at(m.datum.claimDeadline - 35 * S);
    m = await market(ids.M);
    const ok = redeemParts(rt.ctx, { market: m, pools: await pools(m), yes: 1n, no: 0n, now: await rt.now(), ttlMs: 40 * S });
    expect(ok.window.until).toBe(m.datum.claimDeadline);
    const straddle = { ...ok, window: { from: ok.window.from, until: m.datum.claimDeadline + S } };
    expect(accountantFailed(await rejected("bob", straddle))).toBe(true);
    const before = await tusdOf("bob");
    await send("A14 base", "bob", ok);
    expect((await tusdOf("bob")) - before).toBe(UNIT / 2n);
  }, 300_000);

  it("E9 (Y3): after M's claim deadline the sweep splits by role and the creator retires M", async () => {
    const m = await market(ids.M);
    await at(m.datum.claimDeadline + S);
    expect(phaseOf(m.datum, await rt.now())).toBe("Expired");
    // Redeeming is closed after D (K12): the SDK refuses to build one.
    const expiredNow = await rt.now();
    expect(() => redeemParts(rt.ctx, { market: m, pools: [], yes: 1n, no: 0n, now: expiredNow })).toThrow(/Window closed/);

    const ps = await pools(m);
    const residual = ps.reduce((s, p) => s + p.collateral, 0n);
    const split = sweepSplit(residual, m.datum.creatorShareBps);
    const sweep = sweepParts(rt.ctx, { pools: ps, now: await rt.now() });
    expect({ protocol: sweep.protocol, creator: sweep.creator }).toEqual(split);
    await send("sweep M", "bob", sweep);
    expect(await pools(m)).toHaveLength(0);
    const tagged = async (address: string, role: "Protocol" | "Creator") =>
      (await rt.provider.fetchAddressUTxOs(address))
        .filter((u) => {
          if (!u.output.plutusData) return false;
          const t = decodeTag(u.output.plutusData);
          return t.kind === "SweepTag" && t.marketId === ids.M && t.role === role;
        })
        .reduce((s, u) => s + quantityOf(u, rt.scripts.testUsd.unit), 0n);
    expect(await tagged(plutusAddressToBech32(m.datum.feeAddress, 0), "Protocol")).toBe(split.protocol);
    expect(await tagged(rt.wallets.creator.address, "Creator")).toBe(split.creator);

    await send("retire M", "creator", retireParts(rt.ctx, { market: m, auth: creatorAuth(m.datum), now: await rt.now() }));
    const listed = (await listMarkets(rt.provider, rt.scripts)).map((x) => x.datum.marketId);
    expect(listed).not.toContain(ids.M);
    expect(listed).toEqual(expect.arrayContaining([ids.A, ids.C]));
  }, 180_000);
  it("Venue (V): place, buy YES in one signature (mint + NO bid), fill part of the ask (a short payment fails evaluation), cancel", async () => {
    await send("faucet mm", "mm", faucetParts(rt.ctx, { amount: 100_000_000n }));
    const t = await rt.now();
    const V = await createMarket("V", { cutoff: t + 150 * S, resolutionTimeout: t + 170 * S, claimDeadline: t + 330 * S });
    await mint("mint V (mm)", "mm", V, 10n);
    const md = (await market(V)).datum;
    const yes = { policy: rt.scripts.pool.hash, name: yesName(V) };
    const no = { policy: rt.scripts.pool.hash, name: noName(V) };
    const tusd = md.collateral;
    const owner = { kind: "key" as const, hash: rt.wallets.mm.pkh };
    const book = () => listOrders(rt.provider, rt.scripts, { marketId: V, collateral: tusd });

    // With u = 2 tUSD: an ask of 10 YES at 1.24 (fills of 2 or more), a bid for 4 NO at 0.80.
    const now = await rt.now();
    await send("place V orders", "mm", {
      window: {},
      parts: [
        placeOrderParts(rt.ctx, { owner, offer: yes, amount: 10n, ask: tusd, price: { num: 1_240_000n, den: 1n }, minFill: 2n, market: md, now, label: "yesAsk" }),
        placeOrderParts(rt.ctx, { owner, offer: tusd, amount: 4n * 800_000n, ask: no, price: { num: 1n, den: 800_000n }, minFill: 800_000n, market: md, now, label: "noBid" }),
      ].flatMap((a) => a.parts),
    });
    let orders = await book();
    const top = bestBidAsk(orders, V);
    expect(top.yes.ask).toMatchObject({ price: { num: 1_240_000n, den: 1n }, size: 10n });
    expect(top.no.bid).toMatchObject({ price: { num: 800_000n, den: 1n }, size: 4n });
    const bidUtxo = top.no.bid!.order.utxo;

    // alice buys 4 YES: minting 4 sets (8.04) and selling 4 NO into the bid (3.20)
    // costs 4.84, the ask 4.96. One transaction, alice's signature alone.
    const aliceStart = await tusdOf("alice");
    const settings = (await readConfig(rt.provider, rt.scripts))!;
    const m = await market(V);
    const buy = buyParts(rt.ctx, { market: m, side: "Yes", qty: 4n, orders, settings: settings.utxo, pools: await pools(m), now: await rt.now(), ttlMs: TTL });
    expect(buy.route).toBe("mint");
    expect(buy.collateral).toBe(4n * UNIT + fee(4n, UNIT, md.mintFeeBps) - 3_200_000n);
    const built = await send("buy YES (mint + NO bid)", "alice", buy);
    expect(await positions("alice", V)).toEqual({ yes: 4n, no: 0n });
    expect(aliceStart - (await tusdOf("alice"))).toBe(buy.collateral);
    const bidRef = { txHash: built.txHash, outputIndex: built.outputs.findIndex((o) => o.label === orderNextLabel(bidUtxo)) };
    expect(await readOrder(rt.provider, rt.scripts, bidRef, tusd)).toMatchObject({ offered: 0n, proceeds: 4n });

    // bob buys 3 YES from the ask (the bid is gone). Paying one base unit short
    // fails evaluation in both evaluators, on the order's own spend.
    orders = await book();
    expect(orders.map((o) => o.book?.kind)).toEqual(["ask"]);
    const fill = buyParts(rt.ctx, { market: m, side: "Yes", qty: 3n, orders, now: await rt.now(), ttlMs: TTL });
    expect(fill).toMatchObject({ route: "book", collateral: 3_720_000n });
    const [askOrder] = orders;
    const short = swap(fill, orderNextLabel(askOrder!.utxo), [orderNext(askOrder!, 3n, 3_720_000n - 1n)]);
    const r = await rejected("bob", short);
    expect(r.failures.some((f) => f.tag === "SPEND" && f.label === orderLabel(askOrder!.utxo))).toBe(true);
    const bobStart = await tusdOf("bob");
    await send("fill YES ask (bob)", "bob", fill);
    expect(await positions("bob", V)).toEqual({ yes: 3n, no: 0n });
    expect(bobStart - (await tusdOf("bob"))).toBe(3_720_000n);

    // mm cancels both orders and takes back 7 YES, 3.72 tUSD and 4 NO.
    const [rest] = await book();
    expect(rest).toMatchObject({ offered: 7n, proceeds: 3_720_000n });
    const filledBid = (await readOrder(rt.provider, rt.scripts, bidRef, tusd))!;
    const mmStart = { tusd: await tusdOf("mm"), ...(await positions("mm", V)) };
    await send("cancel V orders (mm)", "mm", cancelOrderParts(rt.ctx, { orders: [rest!, filledBid] }));
    expect(await book()).toHaveLength(0);
    expect((await tusdOf("mm")) - mmStart.tusd).toBe(3_720_000n);
    expect(await positions("mm", V)).toEqual({ yes: mmStart.yes + 7n, no: mmStart.no + 4n });
  }, 300_000);
});
