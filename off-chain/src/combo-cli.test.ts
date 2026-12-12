// The combo commands through runVerdictCommand on the TxEmulator: mm quotes
// two legs at 5 to 1, alice takes the quote, the legs resolve her way and
// combo-settle pays her; a second quote is cancelled; the instance's settle
// window cannot be changed once recorded. Records go to a temporary directory.

import { MeshWallet, TxBuilder } from "@meshsdk/core";
import { ready } from "@cardano-sdk/crypto";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { afterEach, describe, expect, it, vi } from "vitest";

import { requireCombo } from "./combo-node.js";
import { type Connection, deployOn, roleWallets, runtimeFromEnv, runtimeOn } from "./deploy-node.js";
import type { ChainProvider } from "./node.js";
import { runVerdictCommand } from "./verdict-cli.js";
import { createMarketParts, getMarket, marketTimeline, quantityOf, readConfig } from "./verdict/index.js";

const { DIR } = vi.hoisted(() => {
  // vi.mock is hoisted above the imports, so the directory is made here.
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  return { DIR: fs.mkdtempSync(path.join(os.tmpdir(), "combo-cli-")) };
});

vi.mock("./deploy-node.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./deploy-node.js")>();
  return { ...actual, DEPLOYMENTS_DIR: DIR, runtimeFromEnv: vi.fn() };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("combo commands (emulator)", () => {
  it("combo-deploy, combo-quote, combos, combo-take, combo-settle and combo-cancel", async () => {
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
    const tusd = async (role: "mm" | "alice") =>
      (await provider.fetchAddressUTxOs(wallets[role].address)).reduce((s, u) => s + quantityOf(u, rt.scripts.testUsd.unit), 0n);

    await expect(run("combos")).rejects.toThrow(/run combo-deploy before this/);
    expect(await run("combo-deploy", "--window", "1m", "--ref")).toMatch(/Recorded the combo instance[\s\S]*Published the combo script[\s\S]*settle window/);
    await expect(run("combo-deploy", "--window", "2m")).rejects.toThrow(/already has a combo instance/);
    // Later transactions carry the script's hash, not the script.
    expect((await requireCombo(rt)).ref).toBeDefined();
    expect(await run("combos")).toMatch(/No quotes or tickets/);

    const ids: string[] = [];
    for (const q of ["ab", "cd"]) {
      const settings = (await readConfig(em, rt.scripts))!;
      const seed = (await wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
      const create = createMarketParts(rt.ctx, {
        seed,
        settings,
        terms: {
          questionHash: q.repeat(32),
          collateral: { policy: rt.scripts.testUsd.hash, name: "74555344" },
          unit: 1_000_000n,
          ...marketTimeline(settings.datum.current, em.time, { ttlMs: 60_000, tradingMs: 600_000, resolutionMs: 600_000, claimMs: 600_000 }),
          resolver: { kind: "single", credential: { kind: "key", hash: wallets.resolver.pkh } },
          creator: wallets.creator.address,
        },
        now: em.time,
        ttlMs: 60_000,
      });
      await rt.send("creator", create, ["resolver"]);
      ids.push(create.marketId);
    }
    await run("faucet", "200000000", "--as", "mm");
    await run("faucet", "200000000", "--as", "alice");

    await expect(run("combo-quote", `${ids[0]!.slice(0, 10)}:maybe`, "50", "10")).rejects.toThrow(/Not a leg/);
    await expect(run("combo-quote", `${ids[0]}:yes`, "50", "10", "--on-void", "half")).rejects.toThrow(/refund or drop/);
    // Trading on the legs closes in 10 minutes: a quote cannot stay takeable past that.
    await expect(run("combo-quote", `${ids[0]}:yes`, "50", "10", "--until", "1h")).rejects.toThrow(/after market .*'s cutoff/);
    expect((await run("combo-quote", "--help")).replace(/\s+/g, " ")).toContain("--until is how long the quote can be taken: at most until the earliest leg cutoff");
    const quoted = await run("combo-quote", `${ids[0]!.slice(0, 10)}:yes,${ids[1]!.slice(0, 10)}:no`, "50", "10");
    expect(quoted).toMatch(/mm quoted 2 leg\(s\) at 5 to 1/);
    const ref = /: ([0-9a-f]{64}#\d+)/.exec(quoted)![1]!;
    expect(await run("combos", ids[1]!.slice(0, 8))).toMatch(/quote: every leg ends on its side, pays 5 to 1[\s\S]*breaks even at 16.67%[\s\S]*takeable until/);

    const before = await tusd("alice");
    const took = await run("combo-take", ref);
    expect(took).toMatch(/alice took the quote, staking 10 tUSD for a pot of 60/);
    const ticket = /: ([0-9a-f]{64}#\d+)/.exec(took)![1]!;
    expect(await run("combos")).toMatch(/ticket[\s\S]*Unknown[\s\S]*waiting for the legs/);
    expect(await run("combo-settle")).toMatch(/combos: nothing to do/);
    // A ticket that names neither mm nor alice is not bob's to pay for, unless he says --all.
    expect(await run("combo-settle", "--as", "bob")).toMatch(/combos: left alone: 1 ticket\(s\) \(they do not name bob as maker or taker; --all settles them too\)/);
    expect(await run("combo-settle", "--as", "bob", "--all", "--dry-run")).toMatch(/--all: settling anyone's tickets, at most 10 transactions a round[\s\S]*combos: nothing to do/);
    await expect(run("combo-settle", "--all", "--max", "0")).rejects.toThrow(/--max must be a positive whole number; got 0/);
    await expect(run("combo-settle", ticket, "--all")).rejects.toThrow(/give no out ref with them/);

    // A quote nobody took goes back to its maker, and only to its maker.
    const again = await run("combo-quote", `${ids[0]}:no`, "5", "5", "--until", "5m", "--as", "mm");
    const ref2 = /: ([0-9a-f]{64}#\d+)/.exec(again)![1]!;
    await expect(run("combo-cancel", ref2, "--as", "alice")).rejects.toThrow(/have not signed it/);
    expect(await run("combo-cancel", ref2)).toMatch(/Cancelled 1 quote/);

    em.advanceTo({ time: (await getMarket(em, rt.scripts, ids[1]!))!.datum.resolveAfter + 1000 });
    await run("market-propose", ids[0]!, "yes", "--as", "resolver");
    await run("market-propose", ids[1]!, "no", "--as", "resolver");
    em.advanceTo({ time: em.time + 200_000 });
    expect(await run("combos")).toMatch(/Hit[\s\S]*Hit[\s\S]*decided \(TakerWins\)/);
    expect(await run("combo-settle", "--dry-run")).toMatch(/would settle \(TakerWins\)/);
    expect(await run("combo-settle", ticket)).toMatch(/settled \(TakerWins\)/);
    expect((await tusd("alice")) - before).toBe(50_000_000n);

    expect(await run("combos")).toMatch(/No quotes or tickets/);
  }, 180_000);
});
