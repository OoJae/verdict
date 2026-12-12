// The CLI side of open disputes on the TxEmulator: deployDispute registers the
// guardian and has the committee switch new markets to it (one step per run),
// a holder disputes a wrong proposal, the arbiter overturns it, and one
// disputeRound settles the bond back to the challenger; a dispute the
// arbiter confirms forfeits the bond to the treasury. deployDispute does not
// propose over another pending proposal.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MeshWallet, TxBuilder } from "@meshsdk/core";
import { ready } from "@cardano-sdk/crypto";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { describe, expect, it } from "vitest";

import type { ChainProvider } from "./node.js";
import { type Connection, deployOn, roleWallets, runtimeOn } from "./deploy-node.js";
import { challengeFor, deployDispute, disputeMarket, disputeRound, loadDisputeRecord, requireDispute } from "./dispute-node.js";
import {
  arbitrateParts,
  createMarketParts,
  getMarket,
  guardianOf,
  isDisputable,
  listBonds,
  marketTimeline,
  type Outcome,
  proposeConfigParts,
  proposeResolutionParts,
  readCommittee,
  readConfig,
} from "./verdict/index.js";

describe("open disputes from the CLI", () => {
  it("deploys the guardian step by step, then settles an overturned and a confirmed dispute", async () => {
    await ready();
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
    const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
    for (const r of ["creator", "resolver", "g1", "mm", "bob"] as const) em.fund(wallets[r].address, { lovelace: 300_000_000n });
    const conn: Connection = { network: "devnet", provider, networkInput: "preprod", builder, wallets, now: async () => em.time, waitFor: async () => {} };
    const { record } = await deployOn(conn);
    const rt = await runtimeOn(conn, record);
    const dir = mkdtempSync(join(tmpdir(), "dispute-"));

    expect(() => requireDispute(rt, dir)).toThrow(/run dispute-deploy before this/);
    const multisig = (await readConfig(em, rt.scripts))!.datum.current.guardian;
    expect(challengeFor(rt, multisig, dir)).toBe("veto");
    expect((await deployDispute(rt, { dir })).step).toBe("registered");
    const proposed = await deployDispute(rt, { dir, changes: { minClaimWindow: 86_400_000 } });
    expect(proposed.step).toBe("proposed");
    expect((await deployDispute(rt, { dir })).step).toBe("waiting");
    em.advanceTo({ time: proposed.nextApply! + 1000 });
    expect((await deployDispute(rt, { dir })).step).toBe("applied");
    expect((await deployDispute(rt, { dir })).step).toBe("done");
    const rec = loadDisputeRecord("devnet", dir)!;
    expect(Object.keys(rec.txs)).toEqual(["register", "propose", "apply"]);
    const d = requireDispute(rt, dir);
    const cfg = (await readConfig(em, rt.scripts))!.datum.current;
    expect(cfg.guardian).toEqual({ kind: "script", hash: d.hash });
    // A new ADA/USD question now names the open dispute, not the old guardian's veto.
    expect(challengeFor(rt, cfg.guardian, dir)).toBe("dispute");
    expect(challengeFor(rt, multisig, dir)).toBe("veto");
    expect(cfg.minClaimWindow).toBe(86_400_000);

    async function createdMarket(q: string) {
      const settings = (await readConfig(em, rt.scripts))!;
      const seed = (await wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
      const create = createMarketParts(rt.ctx, {
        seed,
        settings,
        terms: {
          questionHash: q.repeat(32),
          collateral: { policy: rt.scripts.testUsd.hash, name: "74555344" },
          unit: 1_000_000n,
          ...marketTimeline(settings.datum.current, em.time, { ttlMs: 60_000, tradingMs: 600_000 }),
          resolver: { kind: "single", credential: { kind: "key", hash: wallets.resolver.pkh } },
          creator: wallets.creator.address,
        },
        now: em.time,
        ttlMs: 60_000,
      });
      await rt.send("creator", create, ["resolver"]);
      const m = (await getMarket(em, rt.scripts, create.marketId))!;
      expect(isDisputable(m.datum, d)).toBe(true);
      return m;
    }

    async function propose(marketId: string, outcome: Outcome) {
      const m = (await getMarket(em, rt.scripts, marketId))!;
      await rt.send("resolver", proposeResolutionParts(rt.ctx, { market: m, outcome, auth: { kind: "key", keyHash: wallets.resolver.pkh }, now: em.time, ttlMs: 60_000 }));
    }

    async function rule(marketId: string, outcome: Outcome) {
      const m = (await getMarket(em, rt.scripts, marketId))!;
      const auth = guardianOf(rt.ctx, d, m.datum, [wallets.g1.pkh, wallets.g2.pkh]);
      await rt.send("g1", arbitrateParts(rt.ctx, { market: m, outcome, auth, now: em.time, ttlMs: 60_000 }), ["g2"]);
    }

    const [mw, mr] = [await createdMarket("a1"), await createdMarket("b2")];
    em.advanceTo({ time: Math.max(mw.datum.resolveAfter, mr.datum.resolveAfter) + 1000 });
    const [wrong, right] = [mw.datum.marketId, mr.datum.marketId];
    await propose(wrong, "Yes");
    await propose(right, "No");
    await disputeMarket(rt, d, wrong, "bob");
    await disputeMarket(rt, d, right, "bob");
    expect((await listBonds(em, d)).map((b) => b.bond.marketId).sort()).toEqual([wrong, right].sort());
    // Nothing to settle while both disputes are open.
    expect(await disputeRound(rt, d, { payer: "mm" })).toEqual([]);
    await rule(wrong, "No");
    await rule(right, "No");
    const dry = await disputeRound(rt, d, { payer: "mm", dryRun: true });
    expect(dry.map((e) => e.action).sort()).toEqual(["would settle (forfeited)", "would settle (returned)"]);
    // A round limited to letting stand leaves the bonds alone; one limited to settling finds them.
    expect(await disputeRound(rt, d, { payer: "mm", dryRun: true, steps: ["stand"] })).toEqual([]);
    expect((await disputeRound(rt, d, { payer: "mm", dryRun: true, steps: ["settle"] })).length).toBe(2);
    const events = await disputeRound(rt, d, { payer: "mm" });
    expect(Object.fromEntries(events.map((e) => [e.marketId, e.action]))).toEqual({ [wrong]: "settled (returned)", [right]: "settled (forfeited)" });
    expect(await listBonds(em, d)).toEqual([]);
  }, 120_000);

  it("does not propose the guardian while S_M holds another proposal, and says what to do", async () => {
    await ready();
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
    const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
    const conn: Connection = { network: "devnet", provider, networkInput: "preprod", builder, wallets, now: async () => em.time, waitFor: async () => {} };
    const { record } = await deployOn(conn);
    const rt = await runtimeOn(conn, record);
    const dir = mkdtempSync(join(tmpdir(), "dispute-"));

    expect((await deployDispute(rt, { dir })).step).toBe("registered");
    // The committee proposes another change before the guardian's.
    const settings = (await readConfig(em, rt.scripts))!;
    const sc = (await readCommittee(em, rt.scripts))!;
    const next = { ...settings.datum.current, mintFeeBps: settings.datum.current.mintFeeBps + 1 };
    await rt.send("deployer", proposeConfigParts(rt.ctx, { settings, next, scUtxo: sc.utxo, signers: [wallets.c1.pkh, wallets.c2.pkh], now: em.time }), ["c1", "c2"]);
    await expect(deployDispute(rt, { dir })).rejects.toThrow(/^S_M has another proposal pending; apply or replace it before proposing another$/);
    expect(Object.keys(loadDisputeRecord("devnet", dir)!.txs)).toEqual(["register"]);
    expect((await readConfig(em, rt.scripts))!.datum.next).toEqual(next);
  }, 120_000);
});
