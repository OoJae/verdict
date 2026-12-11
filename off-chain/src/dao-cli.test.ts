// The DAO commands of verdict-cli.ts on the TxEmulator, run exactly as from
// the shell: dao-deploy, dao-stake, market-create --dao, dao-poll, dao-vote,
// dao-polls and the dao-advance keeper, through to the market proposed by
// its poll. `runtimeFromEnv` is an emulator runtime, and the DAO record goes
// to a temporary directory, so nothing is written under deployments/.

import { ready } from "@cardano-sdk/crypto";
import { MeshWallet, TxBuilder } from "@meshsdk/core";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { describe, expect, it, vi } from "vitest";

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { type Connection, DEPLOYMENTS_DIR as dir, deployOn, roleWallets, runtimeFromEnv, runtimeOn } from "./deploy-node.js";
import type { ChainProvider } from "./node.js";
import { runVerdictCommand } from "./verdict-cli.js";
import { listMarkets, listPolls, pollTimes } from "./verdict/index.js";
import { requireDao } from "./dao-node.js";

vi.mock("./deploy-node.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./deploy-node.js")>();
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  return { ...actual, DEPLOYMENTS_DIR: mkdtempSync(`${tmpdir()}/verdict-dao-`), runtimeFromEnv: vi.fn(), recordQuestion: vi.fn() };
});

describe("DAO commands (emulator)", () => {
  it("deploy, stake, a DAO-resolved market, a poll, votes, and the keeper proposes the winner", async () => {
    await ready();
    expect(dir).toMatch(/verdict-dao-/);
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
    const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
    for (const r of ["creator", "resolver", "alice", "bob", "mm"] as const) em.fund(wallets[r].address, { lovelace: 300_000_000n });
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
    vi.mocked(runtimeFromEnv).mockResolvedValue(rt);

    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    const run = async (cmd: string, ...argv: string[]) => {
      out.length = 0;
      await runVerdictCommand(cmd, argv);
      return out.join("\n");
    };

    expect(await run("dao-deploy", "--draft", "1m", "--voting", "3m", "--tally", "3m")).toMatch(/DAO record/);
    expect(existsSync(join(dir, "devnet.dao.json"))).toBe(true);
    const rec = JSON.parse(readFileSync(join(dir, "devnet.dao.json"), "utf-8"));
    expect(rec.rules.thresholds.execute).toBe("150");
    expect(rec.txs.launch).toMatch(/^[0-9a-f]{64}$/);
    // A rerun is a no-op.
    expect(await run("dao-deploy")).toMatch(/DAO record/);

    for (const who of ["creator", "alice", "bob", "mm"]) {
      expect(await run("dao-stake", "100", "--as", who)).toMatch(/Staked 100 VGOV/);
    }
    await expect(run("dao-stake", "5", "--as", "alice")).rejects.toThrow(/already has a stake position/);

    expect(await run("market-create", "Will the DAO say yes?", "--dao", "--trading", "2m", "--resolution", "30m")).toMatch(
      /Created DAO-resolved market/,
    );
    const [m] = await listMarkets(em, rt.scripts);
    const id = m!.datum.marketId;
    expect(m!.datum.resolver.kind).toBe("perOutcome");

    em.advanceTo({ time: m!.datum.resolveAfter + 1000 });
    expect(await run("dao-poll", id, "--start", "30s")).toMatch(/Accepted it: voting until/);
    for (const [who, o] of [["alice", "yes"], ["bob", "yes"], ["mm", "no"]] as const) {
      expect(await run("dao-vote", id, o, "--as", who)).toMatch(new RegExp(`${who} voted ${o}`));
    }
    const dao = requireDao("devnet", dir);
    const [poll] = await listPolls(em, dao);
    const t = pollTimes(poll!.datum);

    em.advanceTo({ time: t.votingEnd + 1000 });
    expect(await run("dao-advance")).toMatch(/end-voting poll/);
    expect(await run("dao-advance")).toMatch(/tally poll .*3 vote\(s\)/);
    expect(await run("dao-polls")).toMatch(/tally: Yes 200, No 100, Void 0; winner Yes/);

    em.advanceTo({ time: t.tallyEnd + 1000 });
    expect(await run("dao-advance")).toMatch(/end\+propose Yes poll/);
    const [after] = await listMarkets(em, rt.scripts);
    expect(after!.datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });
    expect(await run("dao-polls")).toMatch(/No polls/);
    expect(await run("dao-advance")).toMatch(/nothing to do/);
  }, 120_000);
});
