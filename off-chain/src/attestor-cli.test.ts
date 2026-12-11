// The attestor commands of verdict-cli.ts on the TxEmulator, run exactly as
// from the shell: attest-deploy, market-create --attestor, attest-sign and
// attest-propose; then the attestor keeper round, with stubbed price sources
// that let the attestors disagree. `runtimeFromEnv` is an emulator runtime,
// and the record goes to a temporary directory, so nothing is written under
// deployments/.

import { ready } from "@cardano-sdk/crypto";
import { MeshWallet, TxBuilder } from "@meshsdk/core";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { describe, expect, it, vi } from "vitest";

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { attestorRound, requireAttestor } from "./attestor-node.js";
import { type Connection, DEPLOYMENTS_DIR as dir, deployOn, roleWallets, runtimeFromEnv, runtimeOn } from "./deploy-node.js";
import { adaUsdQuestion, type Observation } from "./keepers/ada-usd.js";
import { questionsByHash } from "./keepers/watch.js";
import type { ChainProvider } from "./node.js";
import { runVerdictCommand } from "./verdict-cli.js";
import { getMarket, listMarkets, questionText } from "./verdict/index.js";

vi.mock("./deploy-node.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./deploy-node.js")>();
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  return { ...actual, DEPLOYMENTS_DIR: mkdtempSync(`${tmpdir()}/verdict-attestor-`), runtimeFromEnv: vi.fn(), recordQuestion: vi.fn() };
});

describe("attestor commands (emulator)", () => {
  it("deal and register the group, an attested market, sign, propose, and the keeper proposes what 3 of 5 agree on", async () => {
    await ready();
    expect(dir).toMatch(/verdict-attestor-/);
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
    const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
    for (const r of ["creator", "resolver"] as const) em.fund(wallets[r].address, { lovelace: 300_000_000n });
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

    await expect(run("market-create", "Q?", "--attestor")).rejects.toThrow(/run attest-deploy first/);
    expect(await run("attest-deploy")).toMatch(/group: 3 of 5, network tag "verdict-devnet"/);
    const path = join(dir, "devnet.attestor.json");
    expect(existsSync(path)).toBe(true);
    const rec = JSON.parse(readFileSync(path, "utf-8"));
    expect(rec.groupKey).toHaveLength(192);
    expect(rec.shareKeys).toHaveLength(5);
    expect(rec.txs.register).toMatch(/^[0-9a-f]{64}$/);
    // The record holds public values only.
    expect(JSON.stringify(rec)).not.toMatch(/share"|secret|seed/i);
    // A rerun is a no-op, and the same key deals the same group.
    expect(await run("attest-deploy")).toMatch(new RegExp(rec.groupKey));

    const create = (threshold: string) => run("market-create", "--ada-usd", threshold, "--attestor", "--trading", "2m", "--resolution", "30m");
    await expect(run("market-create", "Q?", "--attestor", "--dao")).rejects.toThrow(/one resolver/);
    expect(await create("0.3000")).toMatch(/Created attestor-resolved market/);
    const [m] = await listMarkets(em, rt.scripts);
    const id = m!.datum.marketId;
    expect(m!.datum.resolver).toEqual({ kind: "single", credential: { kind: "script", hash: rec.hash } });

    // Any 3 attestors make the same signature; 2 cannot.
    const signed = await run("attest-sign", id, "yes", "--signers", "1,3,5");
    expect(signed).toMatch(/partial 1: [0-9a-f]{96}/);
    expect(signed).toMatch(/partial 5: [0-9a-f]{96}/);
    const combined = /combined: {2}([0-9a-f]{96})/.exec(signed)![1];
    expect(await run("attest-sign", id, "yes", "--signers", "2,4,5")).toContain(combined);
    await expect(run("attest-sign", id, "yes", "--signers", "1,3")).rejects.toThrow(/needs 3 distinct attestors/);
    await expect(run("attest-sign", id, "yes", "--signers", "1,3,9")).rejects.toThrow(/no attestor 9/);

    em.advanceTo({ time: m!.datum.resolveAfter + 1000 });
    expect(await run("attest-propose", id, "yes", "--signers", "2,4,5")).toMatch(/Proposed yes .* with attestors 2,4,5/);
    expect((await getMarket(em, rt.scripts, id))!.datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });

    // The keeper: each attestor observes on its own. A market whose
    // attestors split 2-3 is proposed with the 3; a 2-2-1 split waits.
    expect(await create("0.3000")).toMatch(/Created attestor-resolved market/);
    const open = (await listMarkets(em, rt.scripts)).find((x) => x.datum.status.kind === "Open")!;
    const doc = adaUsdQuestion("0.3000", open.datum.cutoff);
    expect(createHash("sha256").update(questionText(doc)).digest("hex")).toBe(open.datum.questionHash);
    const questions = questionsByHash([doc]);
    const seen = (prices: number[]): (() => Promise<Observation>) => {
      let n = 0;
      return async () => {
        const p = prices[n++ % prices.length]!;
        return { kraken: p, coinbase: p };
      };
    };
    em.advanceTo({ time: open.datum.cutoff + 2 * 60_000 });
    const attestor = requireAttestor(rt);
    // 2 see No (below 0.30) and 2 see Yes: no 3 agree.
    const split = await attestorRound(rt, attestor, questions, { signers: [1, 2, 3, 4], observe: seen([0.25, 0.25, 0.35, 0.35]) });
    expect(split).toEqual([expect.objectContaining({ action: "wait", note: expect.stringMatching(/3 of 5 must agree \(No 2, Yes 2\)/) })]);
    const done = await attestorRound(rt, attestor, questions, { observe: seen([0.25, 0.25, 0.35, 0.35, 0.35]) });
    expect(done).toEqual([expect.objectContaining({ action: "propose", outcome: "Yes", note: "attestors 3,4,5" })]);
    expect((await getMarket(em, rt.scripts, open.datum.marketId))!.datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });
    // Nothing left to do.
    expect(await attestorRound(rt, attestor, questions, { observe: seen([0.35]) })).toEqual([]);
  }, 180_000);
});
