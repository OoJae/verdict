// The stage-demo keeper on the TxEmulator: a full staging run (faucet, seven
// markets, positions, proposals, a veto and an arbitration, a timeout, a
// partial sweep and retire, and the committee's cw / pause / unpause rounds)
// with a simulated clock and a stubbed price feed, then a redeem due after its
// claim deadline. No network access.

import { ready } from "@cardano-sdk/crypto";
import { MeshWallet, TxBuilder } from "@meshsdk/core";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { describe, expect, it } from "vitest";

import { type Connection, deployOn, roleWallets, runtimeOn } from "./deploy-node.js";
import type { ChainProvider } from "./node.js";
import { DEVNET_STAGE, PLANS, type StageRecord, stageDemo } from "./stage-demo.js";
import {
  getMarket,
  listPools,
  phaseOf,
  positionsOf,
  type QuestionDoc,
  questionText,
  readConfig,
} from "./verdict/index.js";

describe("stage-demo (emulator)", () => {
  it("drives every demo market to its phase and records each step", async () => {
    await ready();
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
    const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 3_000_000_000n });
    for (const r of ["creator", "alice", "bob", "mm", "resolver", "g1"] as const) {
      em.fund(wallets[r].address, { lovelace: 500_000_000n });
    }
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

    let saved: StageRecord | null = null;
    const questions: QuestionDoc[] = [];
    const log: string[] = [];
    const deps = {
      sleep: async (ms: number) => void em.advanceTo({ time: em.time + ms }),
      // Both sources agree on 0.1300: above every threshold but M-ARB's (0.1305).
      observe: async () => ({ kraken: 0.13, coinbase: 0.1301 }),
      spot: async () => 0.13,
      load: () => saved,
      save: (r: StageRecord) => {
        saved = structuredClone(r);
      },
      recordQuestion: (q: QuestionDoc) => questions.push(q),
      log: (m: string) => log.push(m),
      maxRounds: 3000,
    };
    const rec = await stageDemo(rt, DEVNET_STAGE, deps);
    if (process.env.STAGE_LOG) console.log(log.filter((l) => !l.startsWith("  tx")).join("\n"));

    expect(rec.failed).toEqual({});
    const by = (label: string) => rec.markets.find((m) => m.label === label)!;
    expect(rec.markets.map((m) => m.label)).toEqual(PLANS.map((p) => p.label));
    for (const m of rec.markets) {
      expect(m.marketId).toMatch(/^[0-9a-f]{64}$/);
      expect(m.txs.create).toMatch(/^[0-9a-f]{64}$/);
    }

    // Questions: one document per market, committed by its canonical JSON.
    expect(questions).toHaveLength(PLANS.length);
    for (const m of rec.markets) {
      expect(questions.map(questionText)).toContain(questionText(m.question!));
    }

    const now = em.time;
    const phase = async (label: string) => {
      const m = await getMarket(em, rt.scripts, by(label).marketId!);
      return m ? phaseOf(m.datum, now) : "Retired";
    };

    // M-FINAL: the observed outcome (0.13005 >= 0.1290), final; bob redeemed, alice still holds 10 sets.
    expect(by("M-FINAL").observation?.outcome).toBe("Yes");
    expect(by("M-FINAL").proposed).toBe("Yes");
    expect(await phase("M-FINAL")).toBe("Final");
    expect(positionsOf(em.utxos({ address: wallets.alice.address }), rt.scripts, by("M-FINAL").marketId!)).toMatchObject({
      yes: 10n,
      no: 10n,
    });
    expect(positionsOf(em.utxos({ address: wallets.bob.address }), rt.scripts, by("M-FINAL").marketId!)).toMatchObject({
      yes: 0n,
      no: 0n,
    });

    // M-VOID: a wrong proposal, vetoed, never decided: Final (Void).
    expect(by("M-VOID").proposed).toBe("No");
    expect(by("M-VOID").txs.veto).toBeDefined();
    const mv = (await getMarket(em, rt.scripts, by("M-VOID").marketId!))!;
    expect(mv.datum.status.kind).toBe("Disputed");
    expect(await phase("M-VOID")).toBe("Final");

    // M-ARB: observed No (0.13005 < 0.1305), proposed Yes, vetoed, decided No.
    expect(by("M-ARB").observation?.outcome).toBe("No");
    expect(by("M-ARB").proposed).toBe("Yes");
    expect(by("M-ARB").decided).toBe("No");
    const ma = (await getMarket(em, rt.scripts, by("M-ARB").marketId!))!;
    expect(ma.datum.status).toMatchObject({ kind: "Decided", outcome: "No" });

    // M-TIMEOUT: no proposal; bob redeemed while S_M was paused.
    expect(await phase("M-TIMEOUT")).toBe("TimedOut");
    expect(rec.txs["paused:redeem"]).toBe(by("M-TIMEOUT").txs["redeem:bob"]);
    expect(rec.txs["paused:burn"]).toMatch(/^[0-9a-f]{64}$/);

    // M-SWEPT: one pool swept, the market retired, the last pool swept.
    expect(await phase("M-SWEPT")).toBe("Retired");
    expect(by("M-SWEPT").txs["sweep:1"]).toMatch(/^[0-9a-f]{64}$/);
    expect(by("M-SWEPT").txs["sweep:2"]).toMatch(/^[0-9a-f]{64}$/);
    const left = (await listPools(em, rt.scripts, by("M-SWEPT").marketId!)).filter((p) => !p.utxo.output.scriptRef);
    expect(left).toEqual([]);

    // M-OPEN and M-CLOSED snapshot the long challenge window.
    const mo = (await getMarket(em, rt.scripts, by("M-OPEN").marketId!))!;
    expect(mo.datum.challengeWindow).toBe(DEVNET_STAGE.longCw);
    expect(await phase("M-OPEN")).toBe("Trading");
    const mc = (await getMarket(em, rt.scripts, by("M-CLOSED").marketId!))!;
    expect(mc.datum.challengeWindow).toBe(DEVNET_STAGE.longCw);

    // Governance: long window, pause (with the short window), unpause.
    for (const k of ["long-cw:propose", "long-cw:apply", "pause:propose", "pause:apply", "unpause:propose", "unpause:apply"]) {
      expect(rec.governance[k], k).toMatch(/^[0-9a-f]{64}$/);
    }
    const cfg = (await readConfig(em, rt.scripts))!.datum.current;
    expect(cfg).toMatchObject({ paused: false, challengeWindow: DEVNET_STAGE.shortCw });

    // A rerun has nothing left to do.
    const before = JSON.stringify(saved);
    await stageDemo(rt, DEVNET_STAGE, deps);
    expect(JSON.stringify(saved)).toBe(before);

    // A record that lacks bob's M-FINAL redeem, read after the market's claim deadline: the redeem is given up
    // on with the reason, in the record returned (the CLI prints it) and in the one saved.
    const late = JSON.parse(before) as StageRecord;
    delete late.markets.find((m) => m.label === "M-FINAL")!.txs["redeem:bob"];
    em.advanceTo({ time: (await getMarket(em, rt.scripts, by("M-FINAL").marketId!))!.datum.claimDeadline + 1000 });
    const rerun = await stageDemo(rt, DEVNET_STAGE, { ...deps, load: () => late });
    const reason = { "M-FINAL:redeem:bob": "the claim deadline passed before the redeem ran" };
    expect(rerun.failed).toEqual(reason);
    expect(saved!.failed).toEqual(reason);
  }, 300_000);

  it("a step given up on is logged and saved without the provider's host or key", async () => {
    await ready();
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
    const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
    const conn: Connection = { network: "devnet", provider, networkInput: "preprod", builder, wallets, now: async () => em.time, waitFor: async () => {} };
    const { record } = await deployOn(conn);
    const rt = await runtimeOn(conn, record);
    // How a raw provider error reads when DNS fails on a Demeter URL: the host, with the key in it.
    rt.send = async () => {
      throw Object.assign(new Error("getaddrinfo ENOTFOUND dmtr_blockfrost1fakekeyfakekey.cardano-preprod.blockfrost-m1.dmtr.host"), { code: "ENOTFOUND" });
    };
    let saved = "";
    const log: string[] = [];
    await stageDemo(rt, DEVNET_STAGE, {
      sleep: async () => {},
      observe: async () => ({ kraken: 0.13, coinbase: 0.13 }),
      spot: async () => 0.13,
      load: () => null,
      save: (r: StageRecord) => void (saved = JSON.stringify(r, null, 2)),
      recordQuestion: () => {},
      log: (m: string) => void log.push(m),
      maxRounds: 5,
    }).catch(() => {});
    expect(saved).toMatch(/"failed": \{\n\s+"[^"]+": "getaddrinfo ENOTFOUND <host>"/);
    expect(`${saved}\n${log.join("\n")}`).not.toMatch(/fakekey/i);
  }, 120_000);
});
