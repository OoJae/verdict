// Practice mode's keeper (spec §10, PM8–PM11), end to end on the committed
// preprod snapshot: the hosted keeper's own pass and jobs, run in the tab
// when the practice clock moves or when asked. It sweeps past a claim
// deadline, lets a disputed proposal stand and settles bonds, does nothing
// with its switch off, and asks the price sources only for a minute they
// serve in real time (the sources are stubbed here; nothing reaches a
// network).

import { faucetParts, listBonds, listPools, scriptsFromRecord } from "verdict-off-chain";
import { beforeAll, describe, expect, it } from "vitest";

import dispute from "../../../../deployments/preprod.dispute.json";
import { DEFAULT_CAPS, type KeeperJob, MARK, type PassEvent } from "../../../../off-chain/src/keepers/pass";
import { VerdictError } from "../client";
import { PracticeSwitch } from "./switch";
import { startPractice } from "./index";
import { KRAKEN_GONE, leftOver, NO_PRICE_YET, type KeeperAction, WALK_MAX_PASSES } from "./keeper";
import type { PracticeSession } from "./session";

const MIN = 60_000;
const ADA = 1_000_000n;
const HOUR = 60 * MIN;

/** The snapshot's two markets whose claim deadlines had passed when it was taken. */
const EXPIRED = ["ee74a88b", "d98893e1"];

const did = (s: PracticeSession, job: string, action: string | RegExp, marketId?: string): KeeperAction[] =>
  s.keeper.actions.filter(
    (a) =>
      a.job === job &&
      (typeof action === "string" ? a.event.action === action : action.test(a.event.action)) &&
      (marketId === undefined || a.event.target === marketId),
  );

describe("the practice keeper", () => {
  let s: PracticeSession;
  // Real time, as the sources see it: the tests move it on their own.
  let real = 0;
  const asked: number[] = [];
  let closes = { kraken: 0.62 as number | null, coinbase: 0.6201 as number | null };

  const poolsOf = async (prefix: string) =>
    (await listPools(s.ledger, scriptsFromRecord(s.deployment))).filter((p) => p.datum.marketId.startsWith(prefix));
  const bondOf = async (marketId: string) => listBonds(s.ledger, dispute, marketId);

  beforeAll(async () => {
    s = await startPractice({
      keeper: {
        realNow: () => real,
        observe: async (at) => {
          asked.push(at);
          return { ...closes };
        },
      },
    });
    real = s.now() + 2 * HOUR;
  }, 120_000);

  it("has a funded wallet of its own, outside the session's wallets, and starts on", async () => {
    expect(s.keeper.enabled).toBe(true);
    expect(s.accounts.map((a) => a.wallet.address)).not.toContain(s.keeper.address);
    expect((await s.client.balancesOf(s.keeper.address)).lovelace).toBe(1_000n * ADA);
    // It cannot be made the acting wallet (PM11).
    const sw = new PracticeSwitch(() => undefined, async () => s);
    await sw.enter();
    const posing = { ...s.account, wallet: s.keeper.wallet, ctx: { ...s.account.ctx, address: s.keeper.address, wallet: s.keeper.wallet } };
    expect(() => sw.actAs(posing)).toThrow(VerdictError);
  }, 120_000);

  it("does nothing with its switch off: the clock just moves", async () => {
    s.keeper.enabled = false;
    const before = s.ledger.history().length;
    await s.jumpTo(s.now() + 5 * MIN);
    expect(s.keeperRuns).toEqual([]);
    expect(s.keeper.runs).toEqual([]);
    expect(s.keeper.actions).toEqual([]);
    expect(s.ledger.history()).toHaveLength(before);
    for (const m of EXPIRED) expect((await poolsOf(m)).length).toBeGreaterThan(0);
    s.keeper.enabled = true;
  }, 120_000);

  it("sweeps a market's pools once its claim deadline has passed; two passes asked at once run one after the other", async () => {
    const before = s.ledger.history().length;
    const [a, b] = await Promise.all([s.runKeeper(), s.runKeeper()]);
    expect(a.trigger).toBe("asked");
    expect(a.report.keeper?.source).toBe("practice");
    expect(a.report.caps).toEqual(DEFAULT_CAPS);
    for (const m of EXPIRED) {
      expect(await poolsOf(m)).toEqual([]);
      const swept = s.keeper.actions.filter((x) => x.job === "sweep" && x.event.action === "swept" && x.event.target?.startsWith(m));
      expect(swept).toHaveLength(1);
      expect(s.ledger.history().map((t) => t.hash)).toContain(swept[0]!.event.txHash);
    }
    // The second pass found them swept: nothing failed, nothing was sent twice.
    expect(b.report.txs).toEqual([]);
    expect(s.keeper.actions.filter((x) => x.event.action === "failed")).toEqual([]);
    expect(s.ledger.history().length - before).toBe(a.report.txs.length);
    expect(s.keeperRuns).toHaveLength(1);
  }, 120_000);

  it("lets a disputed proposal stand when the clock jumps past its deadline, the bond going back; then sweeps the market", async () => {
    const me = s.account;
    const other = await s.newAccount();
    const cfg = (await s.client.readConfig()).current;
    const { marketId } = await s.createMarket(me.ctx, { threshold: "0.4500", tradingMs: cfg.minTradingWindow, resolutionMs: cfg.minResolutionWindow });
    await s.client.mint(me.ctx, { marketId, sets: 2n });
    await s.jumpTo("proposal", marketId);
    await s.propose(me.ctx, marketId, "Yes");
    const before = (await s.client.balancesOf(other.ctx)).lovelace;
    await s.client.disputeResult(other.ctx, { marketId });
    const disputed = (await s.client.getMarket(marketId))!.datum.status;
    expect(disputed.type).toBe("Disputed");
    expect(await bondOf(marketId)).toHaveLength(1);

    // Past decide_by in one jump: the keeper's pass at the start of the last third let it stand.
    const decideBy = disputed.type === "Disputed" ? disputed.decideBy : 0;
    await s.jumpTo(decideBy + MIN);
    const stood = did(s, "dispute-stand", "let stand", marketId);
    expect(stood).toHaveLength(1);
    expect(stood[0]!.at).toBeLessThan(decideBy);
    expect(s.ledger.history().map((t) => t.hash)).toContain(stood[0]!.event.txHash);
    expect((await s.client.getMarket(marketId))!.datum.status).toMatchObject({ type: "Decided", outcome: "Yes" });
    expect(await bondOf(marketId)).toEqual([]);
    expect(before - (await s.client.balancesOf(other.ctx)).lovelace).toBeLessThan(5n * ADA);

    // Past its claim deadline, the keeper sweeps what is left.
    await s.client.redeem(me.ctx, { marketId, yes: 1n, no: 2n });
    expect((await poolsOf(marketId)).length).toBeGreaterThan(0);
    const m = (await s.client.getMarket(marketId))!;
    await s.jumpTo(m.datum.claimDeadline + MIN);
    expect(s.keeperRuns.length).toBeGreaterThan(1);
    expect(await poolsOf(marketId)).toEqual([]);
    expect(did(s, "sweep", "swept", marketId)).toHaveLength(1);
  }, 300_000);

  it("settles a bond whose dispute ran out with nobody letting it stand", async () => {
    const me = s.account;
    const other = s.accounts[1]!;
    const cfg = (await s.client.readConfig()).current;
    const { marketId } = await s.createMarket(me.ctx, { threshold: "0.4500", tradingMs: cfg.minTradingWindow, resolutionMs: cfg.minResolutionWindow });
    await s.jumpTo("proposal", marketId);
    await s.propose(me.ctx, marketId, "No");
    await s.client.disputeResult(other.ctx, { marketId });
    const st = (await s.client.getMarket(marketId))!.datum.status;
    const decideBy = st.type === "Disputed" ? st.decideBy : 0;
    s.keeper.enabled = false;
    await s.jumpTo(decideBy + MIN);
    expect(did(s, "dispute-stand", "let stand", marketId)).toEqual([]);
    s.keeper.enabled = true;
    const tipBefore = (await s.client.balancesOf(s.keeper.address)).lovelace;
    const run = await s.runKeeper();
    const settled = did(s, "bond-settle", "settled (forfeited)", marketId);
    expect(settled).toHaveLength(1);
    expect(run.report.txs.map((t) => t.txHash)).toContain(settled[0]!.event.txHash);
    expect(await bondOf(marketId)).toEqual([]);
    // The settler's 2 tADA tip, less the fee.
    expect((await s.client.balancesOf(s.keeper.address)).lovelace).toBeGreaterThan(tipBefore);
  }, 300_000);

  it("never asks the sources for a minute they do not serve; once they do, it proposes from their closes", async () => {
    const me = s.account;
    const cfg = (await s.client.readConfig()).current;
    real = s.now() + 2 * HOUR;
    const req = { threshold: "0.6000", tradingMs: cfg.minTradingWindow, resolutionMs: 60 * MIN };
    const cutoff = (await s.observationOf(req))!;
    expect(s.keeper.cannotAnswer(cutoff)).toBeNull();
    const { marketId } = await s.createMarket(me.ctx, req, { resolver: "keeper" });
    const m = (await s.client.getMarket(marketId))!;
    expect(m.keeper).not.toBeNull();
    expect(m.keeper?.recorded).toBe(true);
    expect(m.datum.cutoff).toBe(cutoff);

    // Real time behind the minute (the practice clock ran ahead of it): no price yet.
    real = cutoff - HOUR;
    asked.length = 0;
    await s.jumpTo(cutoff + 2 * MIN);
    expect(asked).toEqual([]);
    expect(s.keeperRuns.length).toBeGreaterThan(0);
    const waits = did(s, "propose", "wait", marketId);
    expect(waits.at(-1)?.event.note).toBe(NO_PRICE_YET);
    expect((await s.client.getMarket(marketId))!.datum.status.type).toBe("Open");

    // Real time so far past it that Kraken no longer serves the minute: never read as a missing candle.
    real = cutoff + 13 * HOUR;
    await s.runKeeper();
    expect(asked).toEqual([]);
    expect(did(s, "propose", "wait", marketId).at(-1)?.event.note).toBe(KRAKEN_GONE);
    expect((await s.client.getMarket(marketId))!.datum.status.type).toBe("Open");

    // Served: it asks for the market's minute, registers its resolver, and proposes from the closes.
    real = cutoff + HOUR;
    closes = { kraken: 0.62, coinbase: 0.6201 };
    const run = await s.runKeeper();
    expect(asked).toEqual([cutoff]);
    // Its resolver was registered once, by an earlier pass, as soon as a market named it.
    const registered = did(s, "register", "registered the hosted resolver");
    expect(registered).toHaveLength(1);
    const proposed = did(s, "propose", /Yes$/, marketId);
    expect(proposed).toHaveLength(1);
    expect(registered[0]!.at).toBeLessThanOrEqual(proposed[0]!.at);
    expect(run.report.txs.map((t) => t.txHash)).toEqual([proposed[0]!.event.txHash]);
    expect((await s.client.getMarket(marketId))!.datum.status).toMatchObject({ type: "Proposed", outcome: "Yes" });
  }, 300_000);

  it("refuses to open a market for the keeper whose minute the sources do not serve", async () => {
    const me = s.account;
    const cfg = (await s.client.readConfig()).current;
    const req = { threshold: "0.6000", tradingMs: cfg.minTradingWindow, resolutionMs: cfg.minResolutionWindow };
    const cutoff = (await s.observationOf(req))!;
    const before = s.ledger.history().length;
    for (const [at, why] of [
      [cutoff, NO_PRICE_YET],
      [cutoff + 5 * MIN, NO_PRICE_YET],
      [cutoff + 13 * HOUR, KRAKEN_GONE],
      [cutoff + 11 * HOUR + 30 * MIN, "Kraken stops serving that minute within the hour"],
    ] as const) {
      real = at;
      expect(s.keeper.cannotAnswer(cutoff)).toBe(why);
      await expect(s.createMarket(me.ctx, req, { resolver: "keeper" })).rejects.toThrow(/The practice keeper cannot resolve a market observed at/);
    }
    expect(s.ledger.history()).toHaveLength(before);
    // The window it offers is the one it answers.
    real = cutoff + HOUR;
    const w = s.keeper.answerable();
    expect(s.keeper.cannotAnswer(w.from)).toBeNull();
    expect(s.keeper.cannotAnswer(w.to)).toBeNull();
    expect(s.keeper.cannotAnswer(w.from - MIN)).not.toBeNull();
    expect(s.keeper.cannotAnswer(w.to + MIN)).not.toBeNull();
  }, 120_000);
});

describe("the practice keeper's guard", () => {
  // A job that asks for more than a pass may: as another role, then more transactions than the cap.
  const greedy = (): readonly KeeperJob[] => [
    {
      name: "greedy",
      may: "try the guard",
      applies: () => null,
      async run(ctx) {
        const events: PassEvent[] = [];
        try {
          await ctx.rt.send("deployer", faucetParts(ctx.rt.ctx, { amount: 1n }));
          events.push({ action: "sent as the deployer" });
        } catch (e) {
          events.push({ action: "failed", note: (e as Error).message });
        }
        for (let i = 0; i < DEFAULT_CAPS.maxTx + 2; i++) {
          try {
            const built = await ctx.rt.send(ctx.payer, faucetParts(ctx.rt.ctx, { amount: 1n }));
            events.push({ action: "sent", txHash: built.txHash });
          } catch (e) {
            events.push({ action: "failed", note: (e as Error).message });
            break;
          }
        }
        return events;
      },
    },
  ];

  it("lets it pay only as itself, and stops a pass at its transaction cap", async () => {
    const s = await startPractice({ keeper: { jobs: greedy, realNow: () => 0, observe: async () => ({ kraken: null, coinbase: null }) } });
    const before = s.ledger.history().length;
    const run = await s.runKeeper();
    const events = run.report.jobs.find((j) => j.name === "greedy")!.events;
    expect(events[0]!.note).toContain(MARK.refused);
    expect(events[0]!.note).toContain("the practice keeper signs only as itself");
    expect(events.filter((e) => e.action === "sent")).toHaveLength(DEFAULT_CAPS.maxTx);
    expect(run.report.txs).toHaveLength(DEFAULT_CAPS.maxTx);
    expect(run.report.stopped).not.toBeNull();
    expect(leftOver(run.report)).toBe(true);
    expect(s.ledger.history().length - before).toBe(DEFAULT_CAPS.maxTx);
  }, 120_000);

  it("does nothing below its balance floor", async () => {
    const s = await startPractice({ keeper: { ada: 10n * ADA, realNow: () => 0, observe: async () => ({ kraken: null, coinbase: null }) } });
    const before = s.ledger.history().length;
    const run = await s.runKeeper();
    expect(run.report.txs).toEqual([]);
    expect(run.report.status).toBe("failed");
    expect(s.ledger.history()).toHaveLength(before);
  }, 120_000);

  it("runs at most WALK_MAX_PASSES passes on the way when every pass leaves work for the next, then one at the time asked", async () => {
    // A job that always sends one transaction and leaves a market waiting: each pass calls for another 10 minutes later.
    const restless = (): readonly KeeperJob[] => [
      {
        name: "restless",
        may: "try the walk's bound",
        applies: () => null,
        async run(ctx) {
          const built = await ctx.rt.send(ctx.payer, faucetParts(ctx.rt.ctx, { amount: 1n }));
          return [{ action: "sent", txHash: built.txHash }, { action: "not looked at", note: "one more market waits", level: "skip" }];
        },
      },
    ];
    const s = await startPractice({ keeper: { jobs: restless, realNow: () => 0, observe: async () => ({ kraken: null, coinbase: null }) } });
    const target = s.now() + 30 * HOUR;
    await s.jumpTo(target);
    expect(s.keeperRuns).toHaveLength(WALK_MAX_PASSES + 1);
    expect(s.keeperCut).toBe(true);
    expect(s.keeperRuns.at(-1)!.at).toBe(s.now());
    expect(s.now()).toBeGreaterThanOrEqual(target);
    // The keeper's switch survives a reset.
    s.keeper.enabled = false;
    expect((await s.reset()).keeper.enabled).toBe(false);
  }, 300_000);
});
