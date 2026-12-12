// The CLI side of results as credentials on the TxEmulator: a grant gated on
// a market resolving Yes is locked, refused while the market is open,
// claimed once the proposal stands, and recorded; a grant on the side that
// lost is recovered by its locker after the recovery time.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MeshWallet, TxBuilder } from "@meshsdk/core";
import { ready } from "@cardano-sdk/crypto";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { describe, expect, it } from "vitest";

import type { ChainProvider } from "./node.js";
import { type Connection, deployOn, roleWallets, runtimeOn } from "./deploy-node.js";
import { createMarketParts, getMarket, marketTimeline, proposeResolutionParts, quantityOf, readConfig } from "./verdict/index.js";
import { claimOnVerdict, grantOnVerdict, loadWhenVerdictRecord, recoverGrant } from "./when-verdict-node.js";

describe("when_verdict grants from the CLI", () => {
  it("locks a grant, claims it after a final Yes, and recovers one gated on No", async () => {
    await ready();
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
    const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
    for (const r of ["creator", "resolver", "alice"] as const) em.fund(wallets[r].address, { lovelace: 300_000_000n });
    const conn: Connection = { network: "devnet", provider, networkInput: "preprod", builder, wallets, now: async () => em.time, waitFor: async () => {} };
    const { record } = await deployOn(conn);
    const rt = await runtimeOn(conn, record);
    const dir = mkdtempSync(join(tmpdir(), "wv-"));

    const settings = (await readConfig(em, rt.scripts))!;
    const seed = (await wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
    const create = createMarketParts(rt.ctx, {
      seed,
      settings,
      terms: {
        questionHash: "ab".repeat(32),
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
    const marketId = create.marketId;

    const opts = { marketId, holder: "alice" as const, locker: "deployer" as const, lovelace: 10_000_000n, vestMs: 60_000, recoverMs: 3_600_000, dir };
    const yes = await grantOnVerdict(rt, { ...opts, side: "Yes" });
    const no = await grantOnVerdict(rt, { ...opts, side: "No" });
    expect(yes.txs.register).toMatch(/^[0-9a-f]{64}$/);
    expect(yes.txs.lock).toMatch(/^[0-9a-f]{64}$/);
    expect(no.hash).not.toBe(yes.hash);
    expect(loadWhenVerdictRecord("devnet", dir).grants).toHaveLength(2);

    // Open: nothing to claim.
    await expect(claimOnVerdict(rt, { marketId, holder: "alice", dir })).rejects.toThrow(/does not point to Yes/);

    let m = (await getMarket(em, rt.scripts, marketId))!;
    em.advanceTo({ time: m.datum.resolveAfter + 1000 });
    await rt.send("resolver", proposeResolutionParts(rt.ctx, { market: m, outcome: "Yes", auth: { kind: "key", keyHash: wallets.resolver.pkh }, now: em.time, ttlMs: 60_000 }));
    m = (await getMarket(em, rt.scripts, marketId))!;
    if (m.datum.status.kind !== "Proposed") throw new Error("expected a proposal");
    em.advanceTo({ time: m.datum.status.finalizeAfter + 1000 });

    const lovelace = async () => (await wallets.alice.wallet.getUtxos()).reduce((s, u) => s + quantityOf(u, "lovelace"), 0n);
    const before = await lovelace();
    const claim = await claimOnVerdict(rt, { marketId, holder: "alice", dir });
    expect(claim).toMatch(/^[0-9a-f]{64}$/);
    expect((await lovelace()) - before).toBeGreaterThan(9_000_000n);

    // The No grant can never be claimed; its locker takes it back after the recovery time.
    await expect(recoverGrant(rt, { marketId, locker: "deployer", dir })).rejects.toThrow(/Not recoverable until/);
    em.advanceTo({ time: no.recoveryTime + 120_000 });
    expect(await recoverGrant(rt, { marketId, locker: "deployer", dir })).toMatch(/^[0-9a-f]{64}$/);
    const grants = loadWhenVerdictRecord("devnet", dir).grants;
    expect(grants.map((g) => [g.side, !!g.txs.claim, !!g.txs.recover])).toEqual([
      ["Yes", true, false],
      ["No", false, true],
    ]);
  }, 120_000);
});
