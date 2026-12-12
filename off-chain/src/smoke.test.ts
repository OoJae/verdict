// `smoke` on the TxEmulator: every check passes on a fresh deployment with an
// open market, and each failure is reported without stopping the others.

import { MeshWallet, TxBuilder } from "@meshsdk/core";
import { ready } from "@cardano-sdk/crypto";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { describe, expect, it, vi } from "vitest";

import type { ChainProvider } from "./node.js";
import { type Connection, deployOn, roleWallets, runtimeOn } from "./deploy-node.js";
import { smoke } from "./smoke.js";
import { createMarketParts, faucetParts, marketTimeline, readConfig } from "./verdict/index.js";

vi.mock("./dao-node.js", async (orig) => ({ ...(await orig<typeof import("./dao-node.js")>()), loadDaoRecord: () => null }));
vi.mock("./attestor-node.js", async (orig) => ({ ...(await orig<typeof import("./attestor-node.js")>()), loadAttestorRecord: () => null }));

describe("smoke", () => {
  it("passes on a live deployment, trades when asked, and reports what is wrong", async () => {
    await ready();
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
    const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
    for (const r of ["creator", "alice"] as const) em.fund(wallets[r].address, { lovelace: 300_000_000n });
    const conn: Connection = {
      network: "devnet",
      provider,
      networkInput: "preprod",
      builder,
      wallets,
      now: async () => em.time,
      waitFor: async () => {},
    };
    const { record } = await deployOn(conn);
    const rt = await runtimeOn(conn, record);

    // No market yet: that check fails, the rest pass.
    const bare = await smoke(rt);
    expect(bare.filter((r) => !r.ok).map((r) => r.name)).toEqual(["markets and pools"]);

    await rt.send("alice", faucetParts(rt.ctx, { amount: 100_000_000n }));
    const settings = (await readConfig(em, rt.scripts))!;
    const seed = (await wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
    const create = createMarketParts(rt.ctx, {
      seed,
      settings,
      terms: {
        questionHash: "cd".repeat(32),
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

    const seen: string[] = [];
    const fetchImpl = (async (u: string) =>
      String(u).endsWith("/genesis") ? Response.json({ network_magic: 1 }) : new Response('<div id="root"></div>')) as unknown as typeof fetch;
    const all = await smoke(rt, { trader: "alice", site: "https://app.example/", ttlMs: 60_000, fetchImpl }, (r) => seen.push(r.name));
    expect(all.filter((r) => !r.ok)).toEqual([]);
    expect(seen).toEqual(all.map((r) => r.name));
    expect(all.find((r) => r.name.startsWith("mint 1 set"))?.detail).toMatch(/paid 1005000, got 1000000 back; mint [0-9a-f]{64}, burn [0-9a-f]{64}/);

    // A reference script recorded under another hash, and a site that is down.
    const wrong = { ...rt, record: { ...record, hashes: { ...record.hashes, pool: "ab".repeat(28) } } };
    const down = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    const bad = (await smoke(wrong, { site: "https://app.example", fetchImpl: down })).filter((r) => !r.ok);
    expect(bad.map((r) => r.name)).toEqual(["reference scripts are unspent and as recorded", "hosted app"]);
    expect(bad[0]!.detail).toMatch(/^pool: carries [0-9a-f]{56}, not abab/);
  }, 120_000);
});
