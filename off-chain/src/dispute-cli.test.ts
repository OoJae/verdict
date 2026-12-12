// The dispute and grant commands through runVerdictCommand on the TxEmulator:
// the committee makes the dispute script the guardian of new markets, bob
// disputes a wrong proposal, the guardian keys overturn it through the
// dispute script, bond-settle returns the bond, and a grant gated on the
// result is locked and claimed. Records go to a temporary directory.

import { MeshWallet, TxBuilder } from "@meshsdk/core";
import { ready } from "@cardano-sdk/crypto";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type Connection, deployOn, roleWallets, runtimeFromEnv, runtimeOn } from "./deploy-node.js";
import type { ChainProvider } from "./node.js";
import { runVerdictCommand } from "./verdict-cli.js";
import { createMarketParts, getMarket, marketTimeline, readConfig } from "./verdict/index.js";

const { DIR } = vi.hoisted(() => {
  // vi.mock is hoisted above the imports, so the directory is made here.
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  return { DIR: fs.mkdtempSync(path.join(os.tmpdir(), "dispute-cli-")) };
});

vi.mock("./deploy-node.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./deploy-node.js")>();
  return { ...actual, DEPLOYMENTS_DIR: DIR, runtimeFromEnv: vi.fn() };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("dispute and grant commands (emulator)", () => {
  it("dispute-deploy, market-dispute, bonds, market-arbitrate through the dispute script, bond-settle, grant-on and grant-claim", async () => {
    await ready();
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
    const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
    for (const r of ["creator", "resolver", "g1", "mm", "alice", "bob"] as const) em.fund(wallets[r].address, { lovelace: 500_000_000n });
    const conn: Connection = { network: "devnet", provider, networkInput: "preprod", builder, wallets, now: async () => em.time, waitFor: async () => {} };
    const { record } = await deployOn(conn);
    const rt = await runtimeOn(conn, record);
    vi.mocked(runtimeFromEnv).mockResolvedValue(rt);
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(" ")));
    const run = async (...argv: string[]) => {
      out.length = 0;
      await runVerdictCommand(argv[0]!, argv.slice(1));
      return out.join("\n");
    };

    // Options that are not options are refused rather than ignored.
    await expect(run("bond-settle", "-dry-run")).rejects.toThrow(/Unknown option -dry-run/);
    await expect(run("bond-settle", "—dry-run")).rejects.toThrow(/Unknown option/);
    await expect(run("bonds")).rejects.toThrow(/run dispute-deploy before this/);

    // One run registers the guardian and goes on to the committee's proposal, with --min-claim in it.
    expect(await run("dispute-deploy", "--min-claim", "1d")).toMatch(/Registered the dispute guardian[\s\S]*proposed the dispute guardian[\s\S]*Rerun after/);
    // Options a rerun could no longer apply are refused, not dropped.
    await expect(run("dispute-deploy", "--min-claim", "2d")).rejects.toThrow(/^The committee proposed the dispute guardian already \(tx [0-9a-f]{64}\); --min-claim goes only into that proposal\./);
    await expect(run("dispute-deploy", "--bond", "10")).rejects.toThrow(/^The dispute guardian on devnet has bonds of 50 ADA \(.*devnet\.dispute\.json\); the bond is part of its script/);
    em.advanceTo({ time: (await readConfig(em, rt.scripts))!.datum.nextApply! + 1000 });
    expect(await run("dispute-deploy")).toMatch(/applied it: new markets are open to disputes/);
    expect(await run("dispute-deploy")).toMatch(/already open to disputes/);

    const settings = (await readConfig(em, rt.scripts))!;
    expect(settings.datum.current.minClaimWindow).toBe(86_400_000);
    const seed = (await wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
    const create = createMarketParts(rt.ctx, {
      seed,
      settings,
      terms: {
        questionHash: "ef".repeat(32),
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
    const id = create.marketId;
    em.advanceTo({ time: (await getMarket(em, rt.scripts, id))!.datum.resolveAfter + 1000 });

    await run("market-propose", id, "yes", "--as", "resolver");
    const disputed = await run("market-dispute", id.slice(0, 12));
    expect(disputed).toMatch(/bob disputed the proposal with a bond of 50 ADA/);
    // Both times stated as what may happen from then, with the command that does it.
    expect(disputed).toMatch(/\n {2}the arbiter has until \S+Z to decide; from \S+Z anyone may also let the proposal stand \(bond-settle\)$/);
    expect(await run("bonds")).toMatch(/50 ADA against Yes: pending/);
    // G_ns decides through the dispute script, as the market's arbiter.
    await run("market-arbitrate", id, "no");
    expect((await getMarket(em, rt.scripts, id))!.datum.status).toEqual({ kind: "Decided", outcome: "No" });
    expect(await run("bonds")).toMatch(/: returned/);
    expect(await run("bond-settle", "--dry-run")).toMatch(/would settle \(returned\)/);
    expect(await run("bond-settle")).toMatch(/settled \(returned\)/);
    expect(await run("bonds")).toMatch(/No dispute bonds/);

    // A grant gated on the No result is claimable at once.
    expect(await run("grant-on", id, "no", "10", "--vest", "1m")).toMatch(/Locked 10 ADA for alice, vesting only if the market resolves No/);
    await expect(run("grant-claim", id, "--as", "bob")).rejects.toThrow(/not bob's/);
    em.advanceTo({ time: em.time + 120_000 });
    expect(await run("grant-claim", id)).toMatch(/alice claimed the grant/);
    expect(await run("grants")).toMatch(/10 ADA if No: claimed/);
  }, 180_000);
});
