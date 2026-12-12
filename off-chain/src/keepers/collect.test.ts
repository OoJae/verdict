// The collect keeper on the TxEmulator, through a deployed runtime: nothing
// to do while the market is open or its result can be vetoed; a dry run says
// what it would collect; a round fills the collect order and redeems, one
// transaction per market; a profit below --min-profit is skipped.

import { MeshWallet, TxBuilder } from "@meshsdk/core";
import { ready } from "@cardano-sdk/crypto";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { describe, expect, it } from "vitest";

import { type Connection, deployOn, roleWallets, runtimeOn } from "../deploy-node.js";
import type { ChainProvider } from "../node.js";
import {
  collectOrderParts,
  createMarketParts,
  faucetParts,
  getMarket,
  listOrders,
  marketTimeline,
  mintSetParts,
  proposeResolutionParts,
  readConfig,
} from "../verdict/index.js";
import { collectRound } from "./collect.js";

describe("the collect keeper", () => {
  it("fills a collect order once the result is final and redeems in the same transaction", async () => {
    await ready();
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
    const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
    for (const r of ["creator", "resolver", "alice", "bob"] as const) em.fund(wallets[r].address, { lovelace: 300_000_000n });
    const conn: Connection = { network: "devnet", provider, networkInput: "preprod", builder, wallets, now: async () => em.time, waitFor: async () => {} };
    const { record } = await deployOn(conn);
    const rt = await runtimeOn(conn, record);

    const settings = (await readConfig(em, rt.scripts))!;
    const seed = (await wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
    const tusd = { policy: rt.scripts.testUsd.hash, name: "74555344" };
    const create = createMarketParts(rt.ctx, {
      seed,
      settings,
      terms: {
        questionHash: "c0".repeat(32),
        collateral: tusd,
        unit: 1_000_000n,
        ...marketTimeline(settings.datum.current, em.time, { ttlMs: 60_000, tradingMs: 600_000 }),
        resolver: { kind: "single", credential: { kind: "key", hash: wallets.resolver.pkh } },
        creator: wallets.creator.address,
      },
      now: em.time,
      ttlMs: 60_000,
    });
    await rt.send("creator", create, ["resolver"]);
    const id = create.marketId;
    await rt.send("alice", faucetParts(rt.ctx, { amount: 100_000_000n }));
    let m = (await getMarket(em, rt.scripts, id))!;
    await rt.send("alice", mintSetParts(rt.ctx, { market: m, settings: settings.utxo, pools: [], k: 20n, now: em.time, ttlMs: 60_000 }));
    await rt.send("alice", collectOrderParts(rt.ctx, { owner: { kind: "key", hash: wallets.alice.pkh }, market: m.datum, side: "Yes", qty: 20n, now: em.time }));

    // Open, then proposed: nothing to collect.
    expect(await collectRound(rt, "bob")).toEqual([]);
    em.advanceTo({ time: m.datum.resolveAfter + 1000 });
    await rt.send("resolver", proposeResolutionParts(rt.ctx, { market: m, outcome: "Yes", auth: { kind: "key", keyHash: wallets.resolver.pkh }, now: em.time, ttlMs: 60_000 }));
    expect(await collectRound(rt, "bob")).toEqual([]);
    m = (await getMarket(em, rt.scripts, id))!;
    em.advanceTo({ time: (m.datum.status as { finalizeAfter: number }).finalizeAfter + 1000 });

    // Final: 20 YES redeem for 20 tUSD; the order asks 19.8; the keeper keeps 0.2.
    expect(await collectRound(rt, "bob", { minProfit: 200_001n })).toEqual([{ marketId: id, action: "skip", note: "profit 200000 is below 200001" }]);
    expect(await collectRound(rt, "bob", { dryRun: true })).toEqual([{ marketId: id, action: "would collect", note: "1 order(s), profit 200000" }]);
    const [done] = await collectRound(rt, "bob");
    expect(done).toMatchObject({ marketId: id, action: "collect", note: "1 order(s), paid 19800000, profit 200000" });
    expect(done!.txHash).toMatch(/^[0-9a-f]{64}$/);
    const [order] = await listOrders(em, rt.scripts, { marketId: id, collateral: tusd, allowEmpty: true });
    expect(order).toMatchObject({ offered: 0n, proceeds: 19_800_000n });
    // A filled-out order is not collected again.
    expect(await collectRound(rt, "bob")).toEqual([]);
  }, 180_000);
});
