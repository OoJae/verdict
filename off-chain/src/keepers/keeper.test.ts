// The hosted keeper on the TxEmulator, with its own mnemonic and stubbed
// price sources. The deployment's creator opens a market whose resolver is
// the hosted resolver without the keeper's key; a dry run reports what a pass
// would do and submits nothing; a pass capped at one transaction stops after
// it; the next pass proposes the market's answer and sweeps a market past its
// claim deadline (a step anyone may take); a pass after that finds nothing to
// do. A pass whose UTxOs another pass spends stops, and the keeper's runtime
// signs as nothing but the keeper.

import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ready } from "@cardano-sdk/crypto";
import { guard as required, MeshWallet, output, TxBuilder } from "@meshsdk/core";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { describe, expect, it } from "vitest";

import { type Connection, deployOn, recordQuestion, roleWallets, runtimeOn, type VerdictRuntime } from "../deploy-node.js";
import { assertUnprivileged, identityOf, KEEPER_SLOT, keeperWallets } from "../keeper-node.js";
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
const actions = (r: PassReport) => Object.fromEntries(r.jobs.map((j) => [j.name, j.skipped ? `skipped: ${j.skipped}` : j.events.map((e) => e.action)]));

async function world() {
  await ready();
  const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
  const provider = em as unknown as ChainProvider;
  const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
  // The deployment: every role is an account of its own mnemonic.
  const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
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

  /** An ADA/USD market whose resolver is the hosted resolver, opened by the creator alone. */
  async function keeperMarket(threshold: string): Promise<{ id: string; observeAt: number }> {
    const settings = (await readConfig(em, ops.scripts))!;
    const cfg = settings.datum.current;
    const tl = marketTimeline(cfg, em.time, { ttlMs: MIN, tradingMs: 2 * MIN });
    const cutoff = Math.ceil(tl.cutoff / MIN) * MIN;
    const doc = adaUsdQuestion(threshold, cutoff);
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
        resolutionTimeout: cutoff + 10 * MIN,
        claimDeadline: cutoff + 10 * MIN + 2 * cfg.challengeWindow + 60 * MIN,
        resolver: { kind: "single", credential: hostedResolverCredential(keeper.resolver) },
        creator: ops.wallets.creator.address,
      },
      now: em.time,
      ttlMs: MIN,
      knownScriptResolvers: [keeper.resolver.hash],
    });
    // No resolver signature: the keeper's key is nowhere in the deployment's runtime.
    await ops.send("creator", create);
    return { id: create.marketId, observeAt: cutoff };
  }

  /** One pass, as `just keeper` runs it. */
  async function pass(o: { dryRun?: boolean; caps?: Partial<Caps>; guard?: Guard } = {}): Promise<{ report: PassReport; rt: VerdictRuntime; guard: Guard }> {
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
      observe: at(0.5),
    });
    return { report, rt, guard: g };
  }

  return { em, ops, keeper, kconn, record, dir, plainMarket, keeperMarket, pass };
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

    // It signs as no role but its own, and submits nothing that needs another key.
    const { rt: fresh, guard } = await w.pass();
    await expect(fresh.send("g1", selfPay, ["g2"])).rejects.toThrow(`${MARK.refused} the hosted keeper signs only as itself, not as g1, g2`);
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
  }, 180_000);
});
