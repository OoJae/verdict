// The hosted keeper on the TxEmulator, with its own mnemonic and stubbed
// price sources. The deployment's creator opens a market whose resolver is
// the hosted resolver without the keeper's key; a dry run reports what a pass
// would do and submits nothing; a pass capped at one transaction stops after
// it; the next pass proposes the market's answer and sweeps a market past its
// claim deadline (a step anyone may take); a pass after that finds nothing to
// do. A pass whose UTxOs another pass spends stops, and so does one of two
// passes run at once (the other takes every step, and their reports add up to
// what left the keeper's address). The keeper's runtime signs as nothing but
// the keeper, and the deployment's own mnemonic is refused as the keeper's.
// Price sources that never answer turn the operator's recorded market into an
// alert well before it times out; a market observed before its cutoff is not
// answered; strangers' markets never crowd the operator's out of a pass.

import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ready } from "@cardano-sdk/crypto";
import { guard as required, MeshWallet, output, TxBuilder } from "@meshsdk/core";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { describe, expect, it } from "vitest";

import { type Connection, deployOn, recordQuestion, roleWallets, runtimeOn, type VerdictRuntime } from "../deploy-node.js";
import { accountKeys, assertUnprivileged, checkKeeperAccounts, identityOf, KEEPER_SLOT, keeperWallets, protectedKeys } from "../keeper-node.js";
import type { ChainProvider } from "../node.js";
import {
  createMarketParts,
  faucetParts,
  getMarket,
  guardianAuth,
  hostedResolverCredential,
  listPools,
  type MarketTerms,
  marketTimeline,
  mintSetParts,
  questionText,
  readConfig,
  registered,
  TUSD_NAME,
  vetoParts,
} from "../verdict/index.js";
import { adaUsdQuestion, type Observation } from "./ada-usd.js";
import { type Caps, DEFAULT_CAPS, Guard, guardedRuntime, MARK, type PassReport, runPass } from "./hosted.js";
import { KEEPER_JOBS } from "./jobs.js";

const MIN = 60_000;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const at = (p: number) => async (): Promise<Observation> => ({ kraken: p, coinbase: p });
const silent = async (): Promise<Observation> => ({ kraken: null, coinbase: null, errors: { kraken: "HTTP 403", coinbase: "HTTP 403" } });
const actions = (r: PassReport) => Object.fromEntries(r.jobs.map((j) => [j.name, j.skipped ? `skipped: ${j.skipped}` : j.events.map((e) => e.action)]));

async function world() {
  await ready();
  const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
  const provider = em as unknown as ChainProvider;
  const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
  // The deployment: every role is an account of its own mnemonic.
  const deploymentWords = MeshWallet.brew() as string[];
  const wallets = await roleWallets(deploymentWords, 0, em, provider);
  em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
  for (const r of ["creator", "resolver", "alice"] as const) em.fund(wallets[r].address, { lovelace: 300_000_000n });
  const conn: Connection = { network: "devnet", provider, networkInput: "preprod", builder, wallets, now: async () => em.time, waitFor: async () => {} };
  const { record } = await deployOn(conn);
  const ops = await runtimeOn(conn, record);
  // The keeper: a mnemonic of its own, of which it holds account 0 alone.
  const kw = await keeperWallets(MeshWallet.brew() as string[], em, provider);
  const keeper = identityOf(kw);
  em.fund(keeper.address, { lovelace: 100_000_000n });
  const kconn: Connection = { ...conn, wallets: kw };
  const dir = mkdtempSync(join(tmpdir(), "keeper-"));
  const collateral = { policy: ops.scripts.testUsd.hash, name: TUSD_NAME };

  const seed = async () => (await ops.wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;

  /** A market with 2 sets minted, resolved by the deployment's resolver key. */
  async function plainMarket(): Promise<{ id: string; claimDeadline: number }> {
    const settings = (await readConfig(em, ops.scripts))!;
    const tl = marketTimeline(settings.datum.current, em.time, { ttlMs: MIN, tradingMs: 2 * MIN });
    const terms: MarketTerms = {
      questionHash: sha256("Will this market be swept?"),
      collateral,
      unit: 1_000_000n,
      ...tl,
      resolver: { kind: "single", credential: { kind: "key", hash: ops.wallets.resolver.pkh } },
      creator: ops.wallets.creator.address,
    };
    const create = createMarketParts(ops.ctx, { seed: await seed(), settings, terms, now: em.time, ttlMs: MIN });
    await ops.send("creator", create, ["resolver"]);
    await ops.send("alice", faucetParts(ops.ctx, { amount: 10_000_000n }));
    const m = (await getMarket(em, ops.scripts, create.marketId))!;
    const fresh = (await readConfig(em, ops.scripts))!;
    await ops.send("alice", mintSetParts(ops.ctx, { market: m, settings: fresh.utxo, pools: [], k: 2n, now: em.time, ttlMs: 30_000 }));
    return { id: create.marketId, claimDeadline: tl.claimDeadline };
  }

  /**
   * An ADA/USD market whose resolver is the hosted resolver, opened by the
   * creator alone. `early` observes its question that many minutes before
   * its cutoff; `window` is its resolution window in minutes.
   */
  async function keeperMarket(
    threshold: string,
    o: { early?: number; window?: number } = {},
  ): Promise<{ id: string; observeAt: number; cutoff: number; timeout: number }> {
    const settings = (await readConfig(em, ops.scripts))!;
    const cfg = settings.datum.current;
    const tl = marketTimeline(cfg, em.time, { ttlMs: MIN, tradingMs: 2 * MIN });
    const cutoff = Math.ceil(tl.cutoff / MIN) * MIN;
    const observeAt = cutoff - (o.early ?? 0) * MIN;
    const window = (o.window ?? 10) * MIN;
    const doc = adaUsdQuestion(threshold, observeAt);
    recordQuestion("devnet", doc, dir);
    const create = createMarketParts(ops.ctx, {
      seed: await seed(),
      settings,
      terms: {
        questionHash: sha256(questionText(doc)),
        collateral,
        unit: 1_000_000n,
        ...tl,
        cutoff,
        resolveAfter: cutoff,
        resolutionTimeout: cutoff + window,
        claimDeadline: cutoff + window + 2 * cfg.challengeWindow + 60 * MIN,
        resolver: { kind: "single", credential: hostedResolverCredential(keeper.resolver) },
        creator: ops.wallets.creator.address,
      },
      now: em.time,
      ttlMs: MIN,
      knownScriptResolvers: [keeper.resolver.hash],
    });
    // No resolver signature: the keeper's key is nowhere in the deployment's runtime.
    await ops.send("creator", create);
    return { id: create.marketId, observeAt, cutoff, timeout: cutoff + window };
  }

  /** One pass, as `just keeper` runs it. */
  async function pass(
    o: { dryRun?: boolean; caps?: Partial<Caps>; guard?: Guard; recorded?: string[]; observe?: (at: number) => Promise<Observation> } = {},
  ): Promise<{ report: PassReport; rt: VerdictRuntime; guard: Guard }> {
    const g =
      o.guard ??
      new Guard({
        caps: { ...DEFAULT_CAPS, ...o.caps },
        dryRun: o.dryRun === true,
        address: keeper.address,
        keyHash: keeper.keyHash,
        fetch: (a) => em.fetchAddressUTxOs(a),
      });
    const rt = guardedRuntime(await runtimeOn(kconn, record), kconn, g, kw[KEEPER_SLOT].wallet);
    const report = await runPass({
      rt,
      guard: g,
      jobs: KEEPER_JOBS,
      keeper,
      keeperSource: "KEEPER_MNEMONIC",
      dryRun: o.dryRun === true,
      ttlMs: MIN,
      network: "devnet",
      provider: "TxEmulator",
      dir,
      recorded: o.recorded,
      observe: o.observe ?? at(0.5),
    });
    return { report, rt, guard: g };
  }

  const balance = async () =>
    (await em.fetchAddressUTxOs(keeper.address)).reduce((s, u) => s + BigInt(u.output.amount.find((a) => a.unit === "lovelace")!.quantity), 0n);

  return { em, ops, keeper, kconn, record, dir, deploymentWords, plainMarket, keeperMarket, pass, balance };
}

describe("the hosted keeper", () => {
  it("proposes on its own markets and sweeps after the claim deadline, within its caps, and a second pass does nothing", async () => {
    const w = await world();
    const { em, ops, keeper } = w;
    const swept = await w.plainMarket();
    em.advanceTo({ time: swept.claimDeadline + MIN });
    const ours = await w.keeperMarket("0.40");
    em.advanceTo({ time: ours.observeAt + MIN + 1000 });
    expect(await listPools(em, ops.scripts, swept.id)).toHaveLength(1);
    expect(await registered(em, keeper.resolver.rewardAddress)).toBe(false);

    // A dry run says what it would do and submits nothing.
    const dry = (await w.pass({ dryRun: true })).report;
    expect(actions(dry)).toEqual({
      "dispute-stand": "skipped: no open-dispute guardian on devnet",
      register: ["would register the hosted resolver"],
      propose: ["would propose Yes"],
      "dao-advance": "skipped: no DAO on devnet",
      "bond-settle": "skipped: no open-dispute guardian on devnet",
      sweep: ["would sweep"],
    });
    expect(dry.txs).toEqual([]);
    expect(dry.status).toBe("ok");
    expect((await getMarket(em, ops.scripts, ours.id))!.datum.status.kind).toBe("Open");

    // Capped at one transaction: the registration goes in, the proposal waits for the next pass.
    const capped = (await w.pass({ caps: { maxTx: 1 } })).report;
    expect(capped.txs).toHaveLength(1);
    expect(actions(capped).register).toEqual(["registered the hosted resolver"]);
    expect(actions(capped).propose).toEqual(["not submitted (cap reached)"]);
    expect(actions(capped).sweep).toBe("skipped: not run: the pass has submitted its 1 transaction(s)");
    expect(capped.status).toBe("ok");
    expect(await registered(em, keeper.resolver.rewardAddress)).toBe(true);

    // The next pass proposes the answer its sources give and sweeps the old market.
    const before = (await em.fetchAddressUTxOs(keeper.address)).reduce((s, u) => s + BigInt(u.output.amount.find((a) => a.unit === "lovelace")!.quantity), 0n);
    const live = (await w.pass()).report;
    expect(actions(live)).toMatchObject({ register: [], propose: ["propose Yes"], sweep: ["swept"] });
    expect(live.txs).toHaveLength(2);
    expect(live.status).toBe("ok");
    const m = (await getMarket(em, ops.scripts, ours.id))!;
    expect(m.datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });
    expect(await listPools(em, ops.scripts, swept.id)).toEqual([]);
    // What the guard counted is what left the keeper's address.
    const after = (await em.fetchAddressUTxOs(keeper.address)).reduce((s, u) => s + BigInt(u.output.amount.find((a) => a.unit === "lovelace")!.quantity), 0n);
    expect(before - after).toBe(live.spent);
    expect(live.spent).toBeLessThan(DEFAULT_CAPS.maxLovelace);

    // Run again: nothing is due.
    const again = (await w.pass()).report;
    expect(again.txs).toEqual([]);
    expect(again.jobs.flatMap((j) => j.events)).toEqual([]);
    expect(again.status).toBe("ok");
  }, 180_000);

  it("stops when another pass spends its UTxOs, signs as nothing but the keeper, and its key holds no role", async () => {
    const w = await world();
    const { ops, keeper } = w;
    const selfPay = { window: {}, parts: [output({ address: keeper.address, value: { lovelace: 3_000_000n } })] };

    // This pass lists the keeper's UTxOs; another pass, with the same key, spends them before it can.
    const mine = new Guard({ caps: DEFAULT_CAPS, dryRun: false, address: keeper.address, keyHash: keeper.keyHash, fetch: (a) => w.em.fetchAddressUTxOs(a) });
    await mine.start();
    const { rt: other } = await w.pass();
    await other.send(KEEPER_SLOT, selfPay);
    const rt = guardedRuntime(await runtimeOn(w.kconn, w.record), w.kconn, mine, w.kconn.wallets[KEEPER_SLOT].wallet);
    await expect(rt.send(KEEPER_SLOT, selfPay)).rejects.toThrow(MARK.conflict);
    expect(mine.stopped?.kind).toBe("conflict");
    expect(mine.txs).toEqual([]);

    // Two passes that list the keeper's UTxOs and build before either submits: their transactions differ (each
    // carries its pass's id), so the ledger takes one and refuses the other, whose pass stops on the conflict.
    const both: Guard[] = [];
    let arrived = 0;
    let go!: () => void;
    const barrier = new Promise<void>((r) => (go = r));
    const reads = new Map<Guard, number>();
    const racer = () => {
      const g: Guard = new Guard({
        caps: DEFAULT_CAPS,
        dryRun: false,
        address: keeper.address,
        keyHash: keeper.keyHash,
        fetch: async (a) => {
          const list = await w.em.fetchAddressUTxOs(a);
          const n = (reads.get(g) ?? 0) + 1;
          reads.set(g, n);
          // The second read is the payer snapshot: hold it until the other pass has taken its own.
          if (n === 2 && ++arrived === 2) go();
          if (n === 2) await barrier;
          return list;
        },
      });
      both.push(g);
      return g;
    };
    const [ga, gb] = [racer(), racer()];
    await Promise.all([ga.start(), gb.start()]);
    const send = async (g: Guard) => guardedRuntime(await runtimeOn(w.kconn, w.record), w.kconn, g, w.kconn.wallets[KEEPER_SLOT].wallet).send(KEEPER_SLOT, selfPay);
    const raced = await Promise.allSettled([send(ga), send(gb)]);
    expect(raced.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = raced.find((r): r is PromiseRejectedResult => r.status === "rejected")!;
    expect(String(lost.reason)).toContain(`${MARK.conflict} the ledger refused`);
    expect(both.map((g) => g.txs.length).sort()).toEqual([0, 1]);
    expect(both.find((g) => g.txs.length === 0)!.stopped?.kind).toBe("conflict");

    // It signs as no role but its own, and submits nothing that needs another key.
    const { rt: fresh, guard } = await w.pass();
    await expect(fresh.send("g1", selfPay, ["g2"])).rejects.toThrow(`${MARK.refused} the hosted keeper signs only as itself, not as g1, g2`);
    // Helpers that pay as the deployer by default meet a sealed slot, not the keeper's key.
    await expect(fresh.send("deployer", selfPay)).rejects.toThrow(`${MARK.refused} the hosted keeper signs only as itself, not as deployer`);
    expect(() => fresh.wallets.deployer.wallet).toThrow(/holds no deployer key/);
    await expect(fresh.send(KEEPER_SLOT, selfPay, ["c1"])).rejects.toThrow(`${MARK.refused} the hosted keeper signs only as itself, not as c1`);
    const needsGuardian = { window: {}, parts: [required.pubKey({ keyHash: ops.wallets.g1.pkh })] };
    await expect(fresh.send(KEEPER_SLOT, needsGuardian)).rejects.toThrow(new RegExp(`^\\${MARK.refused} [0-9a-f]{64} needs a signature the keeper does not hold \\(${ops.wallets.g1.pkh}\\)$`));
    expect(() => fresh.wallets.g1.wallet).toThrow(/holds no g1 key/);
    expect(guard.txs).toEqual([]);
    // A veto built with the guardian's keys is refused before it is signed.
    const ours = await w.keeperMarket("0.40");
    w.em.advanceTo({ time: ours.observeAt + MIN + 1000 });
    await w.pass();
    await w.pass();
    const proposed = (await getMarket(w.em, ops.scripts, ours.id))!;
    expect(proposed.datum.status.kind).toBe("Proposed");
    const veto = vetoParts(ops.ctx, { market: proposed, auth: guardianAuth(ops.ctx, [ops.wallets.g1.pkh, ops.wallets.g2.pkh]), now: w.em.time, ttlMs: MIN });
    // (A pass that started before those two would stop on their spending; this one starts after.)
    const { rt: later, guard: laterGuard } = await w.pass();
    await expect(later.send(KEEPER_SLOT, veto)).rejects.toThrow(/needs a signature the keeper does not hold/);
    expect(laterGuard.txs).toEqual([]);
    expect((await getMarket(w.em, ops.scripts, ours.id))!.datum.status.kind).toBe("Proposed");

    // A keeper key that holds a role of the deployment is refused.
    await expect(assertUnprivileged(ops, ops.wallets.g1.pkh)).rejects.toThrow(/is guardian key 1 of this deployment/);
    await expect(assertUnprivileged(ops, ops.wallets.c2.pkh)).rejects.toThrow(/is committee member 2 of this deployment/);
    await expect(assertUnprivileged(ops, ops.wallets.a1.pkh)).rejects.toThrow(/is S_C admin key 1 of this deployment/);
    await expect(assertUnprivileged(ops, ops.wallets.deployer.pkh)).rejects.toThrow(/is the protocol's fee address of this deployment/);
    await expect(assertUnprivileged(ops, keeper.keyHash)).resolves.toBeUndefined();
    // The deployment's own mnemonic given as the keeper's: refused, whatever account 0 is.
    const keys = await protectedKeys(ops, w.dir);
    const deploymentAccounts = await accountKeys(w.deploymentWords);
    expect(() => checkKeeperAccounts(deploymentAccounts, keys)).toThrow(
      /^KEEPER_MNEMONIC is the deployment's own mnemonic: its account 2 is S_C admin key 1 of this deployment/,
    );
    expect(() => checkKeeperAccounts([{ account: 0, keyHash: keeper.keyHash }], keys)).not.toThrow();
  }, 180_000);

  it("runs two passes at once with one key: the ledger takes one of each pair, the other pass stops, and the reports add up", async () => {
    const w = await world();
    const sweepable = [await w.plainMarket(), await w.plainMarket(), await w.plainMarket()];
    w.em.advanceTo({ time: Math.max(...sweepable.map((m) => m.claimDeadline)) + MIN });
    const ours = await w.keeperMarket("0.40");
    w.em.advanceTo({ time: ours.observeAt + MIN + 1000 });
    const before = await w.balance();
    const [p1, p2] = await Promise.all([w.pass({ caps: { maxOthers: 5 } }), w.pass({ caps: { maxOthers: 5 } })]);
    const after = await w.balance();
    // Exactly one of them met the other's transaction and stopped.
    const stopped = [p1, p2].filter((p) => p.guard.stopped?.kind === "conflict");
    expect(stopped).toHaveLength(1);
    expect(stopped[0]!.report.jobs.flatMap((j) => j.events).some((e) => e.action === "not submitted (another pass is at work)")).toBe(true);
    // No transaction is claimed twice, and what both counted is what left the keeper's address.
    const hashes = [...p1.report.txs, ...p2.report.txs].map((t) => t.txHash);
    expect(new Set(hashes).size).toBe(hashes.length);
    expect(p1.report.spent + p2.report.spent).toBe(before - after);
    // Between them every step was taken, once.
    const m = (await getMarket(w.em, w.ops.scripts, ours.id))!;
    expect(m.datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });
    const left = await Promise.all(sweepable.map((x) => listPools(w.em, w.ops.scripts, x.id)));
    expect(left.flat().length).toBeLessThan(3);
    // A third pass finishes what the stopped one left, and then nothing is due.
    await w.pass({ caps: { maxOthers: 5 } });
    expect((await Promise.all(sweepable.map((x) => listPools(w.em, w.ops.scripts, x.id)))).flat()).toEqual([]);
    expect((await w.pass({ caps: { maxOthers: 5 } })).report.txs).toEqual([]);
  }, 300_000);

  it("raises an alert for a recorded market whose sources stay silent, serves recorded markets before strangers', and does not answer a market observed before its cutoff", async () => {
    const w = await world();
    const { em, ops } = w;
    // The operator's market (recorded), three strangers' that time out sooner, and a stranger's observed 2 minutes into trading.
    const ours = await w.keeperMarket("0.40", { window: 120 });
    const spam = [];
    for (let i = 0; i < 3; i++) spam.push(await w.keeperMarket("0.40", { window: 90 }));
    const trap = await w.keeperMarket("0.40", { early: 2, window: 120 });
    const recorded = [ours.id];
    const status = async (id: string) => (await getMarket(em, ops.scripts, id))!.datum.status.kind;
    const proposeEvents = (r: PassReport) => r.jobs.find((j) => j.name === "propose")!.events;
    em.advanceTo({ time: Math.max(ours.observeAt, trap.cutoff, ...spam.map((x) => x.observeAt)) + MIN + 1000 });

    // Sources that never answer from the host: quiet to begin with (the registration still goes in) ...
    const early = (await w.pass({ observe: silent, recorded })).report;
    expect(actions(early).register).toEqual(["registered the hosted resolver"]);
    expect(proposeEvents(early).every((e) => e.level === "skip")).toBe(true);
    expect(early.status).toBe("ok");
    // ... then, half an hour past the observation time and long before the timeout, an alert for the recorded market alone.
    em.advanceTo({ time: ours.observeAt + 31 * MIN });
    const late = (await w.pass({ observe: silent, recorded })).report;
    expect(proposeEvents(late).filter((e) => e.level === "alert").map((e) => e.target)).toEqual([ours.id]);
    expect(late.status).toBe("failed");
    expect(em.time).toBeLessThan(ours.timeout - 60 * MIN);

    // Sources back, one transaction a pass: the recorded market goes ahead, though strangers' time out sooner.
    const ahead = (await w.pass({ recorded, caps: { maxTx: 1 } })).report;
    expect(ahead.txs).toHaveLength(1);
    expect(await status(ours.id)).toBe("Proposed");
    expect(await Promise.all(spam.map((x) => status(x.id)))).toEqual(["Open", "Open", "Open"]);
    // Then at most two strangers' markets a pass, soonest timeout at the head; the rest wait.
    const next = (await w.pass({ recorded })).report;
    expect(proposeEvents(next).map((e) => e.action)).toEqual(["not looked at", "propose Yes", "propose Yes"]);
    // The market observed before its cutoff is looked at, and never answered.
    const last = (await w.pass({ recorded })).report;
    expect(proposeEvents(last).find((e) => e.target === trap.id)).toMatchObject({
      action: "skip",
      note: "its question is observed before trading closes, so its answer is public while it trades",
      level: "skip",
    });
    expect(await status(trap.id)).toBe("Open");
    expect(await Promise.all(spam.map((x) => status(x.id)))).toEqual(["Proposed", "Proposed", "Proposed"]);
  }, 300_000);
});
