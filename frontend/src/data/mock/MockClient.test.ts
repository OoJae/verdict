import { adaUsdTerms, questionText } from "verdict-off-chain";
import { describe, expect, it } from "vitest";
import { checkAttestation } from "../attestor";
import { isUnverified } from "../checks";
import { sha256Hex } from "../chain/questions";
import { phaseOf } from "../phase";
import { checkResolution, pickEvidence } from "../resolution";
import type { Market, Phase, RouteOption, RouteQuote } from "../types";
import { describeQuote, formatPrice } from "../venue";
import { demoMarketId } from "./fixtures";
import { MockClient } from "./MockClient";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const ctx = { address: "addr_test1demo", wallet: null };

function client() {
  return new MockClient({ now: () => NOW, latencyMs: 0 });
}

async function byPhase(c: MockClient, phase: Phase): Promise<Market> {
  const ms = await c.listMarkets();
  const m = ms.find((x) => phaseOf(x.datum, NOW).phase === phase);
  if (!m) throw new Error(`no ${phase} fixture`);
  return m;
}

describe("MockClient fixtures", () => {
  it("covers every lifecycle phase", async () => {
    const ms = await client().listMarkets();
    const phases = new Set(ms.map((m) => phaseOf(m.datum, NOW).phase));
    for (const p of ["Trading", "Closed", "Challenge", "Dispute", "Final", "TimedOut", "Expired"]) {
      expect(phases.has(p as Phase)).toBe(true);
    }
  });

  it("no demo market fails a serious check of its terms, so the demo list shows them all", async () => {
    const ms = await client().listMarkets();
    expect(ms.filter(isUnverified).map((m) => [m.datum.marketId, m.warnings])).toEqual([]);
    // The list comes in the market list's order: by phase, trading at the top.
    expect(phaseOf(ms[0]!.datum, NOW).phase).toBe("Trading");
  });

  it("every live market is solvent: collateral >= unit * max(S_Y, S_N)", async () => {
    for (const m of await client().listMarkets()) {
      if (phaseOf(m.datum, NOW).phase === "Expired") continue;
      const c = m.pools.reduce((s, p) => s + p.collateral, 0n);
      const s = m.supply!;
      const max = s.yes > s.no ? s.yes : s.no;
      expect(c >= m.datum.unit * max).toBe(true);
    }
  });
});

describe("MockClient actions", () => {
  it("mint charges k * unit + ceil fee and credits k YES and k NO", async () => {
    const c = client();
    const m = await byPhase(c, "Trading");
    const before = (await c.positionsOf(ctx.address)).find((p) => p.marketId === m.datum.marketId)!;
    const bal0 = (await c.balancesOf(ctx.address)).collateral;
    await c.mint(ctx, { marketId: m.datum.marketId, sets: 3n });
    const after = (await c.positionsOf(ctx.address)).find((p) => p.marketId === m.datum.marketId)!;
    expect(after.yes - before.yes).toBe(3n);
    expect(after.no - before.no).toBe(3n);
    const bal1 = (await c.balancesOf(ctx.address)).collateral;
    expect(bal0 - bal1).toBe(3n * m.datum.unit + (3n * m.datum.unit * 50n + 9999n) / 10000n);
  });

  it("rejects mint outside Trading", async () => {
    const c = client();
    const m = await byPhase(c, "Closed");
    await expect(c.mint(ctx, { marketId: m.datum.marketId, sets: 1n })).rejects.toThrow(/trading/);
  });

  it("burns complete sets for unit each in a pending market", async () => {
    const c = client();
    const m = await byPhase(c, "Closed");
    const bal0 = (await c.balancesOf(ctx.address)).collateral;
    await c.burn(ctx, { marketId: m.datum.marketId, sets: 2n });
    expect((await c.balancesOf(ctx.address)).collateral - bal0).toBe(2n * m.datum.unit);
  });

  it("refuses unpaired redemption while pending", async () => {
    const c = client();
    const m = await byPhase(c, "Challenge");
    await expect(c.redeem(ctx, { marketId: m.datum.marketId, yes: 1n, no: 0n })).rejects.toThrow(/final/);
  });

  it("redeems the winning side at unit after resolution", async () => {
    const c = client();
    const ms = await c.listMarkets();
    const m = ms.find((x) => x.datum.status.type === "Decided")!; // Decided No
    const bal0 = (await c.balancesOf(ctx.address)).collateral;
    await c.redeem(ctx, { marketId: m.datum.marketId, yes: 4n, no: 9n });
    expect((await c.balancesOf(ctx.address)).collateral - bal0).toBe(9n * m.datum.unit);
  });

  it("merges the smallest pools into one", async () => {
    const c = client();
    const m = await byPhase(c, "Trading");
    const total = m.pools.reduce((s, p) => s + p.collateral, 0n);
    await c.merge(ctx, { marketId: m.datum.marketId, pools: 2 });
    const after = (await c.getMarket(m.datum.marketId))!;
    expect(after.pools.length).toBe(m.pools.length - 1);
    expect(after.pools.reduce((s, p) => s + p.collateral, 0n)).toBe(total);
  });

  it("refuses everything after the claim deadline", async () => {
    const c = client();
    const m = await byPhase(c, "Expired");
    await expect(c.burn(ctx, { marketId: m.datum.marketId, sets: 1n })).rejects.toThrow(/claim deadline/);
  });
});

// ------------------------------------------------------------------ L1 venue (demo)

const me = { address: "addr_test1_demo_account", wallet: null }; // owns some demo orders
const OPEN = demoMarketId("open");
const isQuote = (o: RouteOption): o is RouteQuote => !("error" in o);

describe("MockClient venue", () => {
  it("serves both books of a trading market, best at the top, marking the viewer's orders", async () => {
    const c = client();
    const b = await c.orderBook(OPEN, me.address);
    expect(formatPrice(b.yes.ask!.price!)).toBe("0.64");
    expect(formatPrice(b.yes.bid!.price!)).toBe("0.60");
    expect(formatPrice(b.no.ask!.price!)).toBe("0.41");
    expect(formatPrice(b.no.bid!.price!)).toBe("0.37");
    expect(b.yes.asks.map((o) => formatPrice(o.price!))).toEqual(["0.64", "0.66", "0.68", "0.70"]);
    const mine = b.yes.asks.find((o) => o.mine)!;
    expect([formatPrice(mine.price!), mine.size, mine.proceeds]).toEqual(["0.68", 4n, 6n * 680_000n]); // 6 of 10 filled
    expect((await c.getMarket(OPEN))!.impliedYes).toBeCloseTo(0.62, 6); // mid of 0.60 / 0.64
  });

  it("quotes a buy on both routes and picks the cheaper", async () => {
    const q = await client().quoteTrade({ marketId: OPEN, action: "buy", side: "Yes", qty: 10n });
    expect(q.chosen).toMatchObject({ route: "mint", collateral: 6_350_000n }); // 10.05 to mint, 3.70 back for 10 NO at 0.37
    const book = q.options.filter(isQuote).find((o) => o.route === "book")!;
    expect(book.collateral).toBe(6_400_000n); // 10 YES at 0.64
    expect(describeQuote(q).alternatives[0]).toMatch(/^Order book: buy from YES asks: 6\.40 tUSD .*0\.05 tUSD more$/);
  });

  it("trades at the quoted price or not at all", async () => {
    const c = client();
    const req = { marketId: OPEN, action: "buy" as const, side: "Yes" as const, qty: 10n };
    await expect(c.trade(me, { ...req, limit: { num: 6_000_000n, den: 10n } })).rejects.toThrow(/book changed/);
    const pos0 = (await c.positionsOf(me.address)).find((p) => p.marketId === OPEN)?.yes ?? 0n;
    const bal0 = (await c.balancesOf(me.address)).collateral;
    await c.trade(me, { ...req, limit: { num: 6_350_000n, den: 10n } });
    expect((await c.positionsOf(me.address)).find((p) => p.marketId === OPEN)!.yes - pos0).toBe(10n);
    expect(bal0 - (await c.balancesOf(me.address)).collateral).toBe(6_350_000n);
    expect((await c.orderBook(OPEN)).no.bid!.size).toBe(40n); // the 10 NO went into the best NO bid
  });

  it("places and cancels a limit order, returning what it locked", async () => {
    const c = client();
    const bal0 = (await c.balancesOf(me.address)).collateral;
    const req = { marketId: OPEN, side: "No" as const, kind: "bid" as const, qty: 10n, price: 350_000n };
    expect(await c.previewOrder(req)).toMatchObject({ locks: 3_500_000n });
    await c.placeOrder(me, req);
    expect(bal0 - (await c.balancesOf(me.address)).collateral).toBe(3_500_000n);
    const placed = (await c.ordersOf(me.address)).find((o) => o.side === "No" && o.kind === "bid" && o.size === 10n)!;
    expect(formatPrice(placed.price!)).toBe("0.35");
    await c.cancelOrders(me, { refs: [placed.ref] });
    expect((await c.balancesOf(me.address)).collateral).toBe(bal0);
    await expect(c.cancelOrders(ctx, { refs: [(await c.ordersOf(me.address))[0]!.ref] })).rejects.toThrow(/not owned/);
  });

  it("lists filled-out orders that still hold proceeds", async () => {
    const mine = await client().ordersOf(me.address);
    const filled = mine.find((o) => o.size === 0n)!;
    expect(filled).toMatchObject({ marketId: demoMarketId("closed"), side: "No", kind: "ask", proceeds: 2_250_000n });
  });
});

describe("MockClient resolution check", () => {
  async function check(key: string) {
    const c = client();
    const m = (await c.getMarket(demoMarketId(key)))!;
    const terms = adaUsdTerms(m.question!)!;
    const [fresh, ev] = await Promise.all([c.observe(terms.observeAt), c.evidenceOf(m)]);
    return checkResolution({ ...terms, now: NOW, fresh, status: m.datum.status, evidence: pickEvidence(ev) });
  }

  it("matches the hash of every demo question document", async () => {
    for (const m of await client().listMarkets()) {
      expect(await sha256Hex(questionText(m.question!))).toBe(m.datum.questionHash);
    }
  });

  it("past Kraken's 12 hours, checks what it still can", async () => {
    const c = await check("challenge");
    expect(c.verdict).toBe("partial");
    expect(c.headline).toBe("Can't fully re-check: Kraken history expired; Coinbase close matches the stated evidence.");
  });

  it("re-checks recent observations against the proposal or the decision", async () => {
    expect((await check("final")).headline).toBe("Matches: the sources give Yes, and the resolver proposed Yes.");
    expect((await check("arbitrated")).headline).toBe("Matches: the sources give No, and the guardian decided No.");
    const v = await check("void");
    expect(v.verdict).toBe("differs");
    expect(v.headline).toBe("Differs: the sources give Yes, but the resolver proposed No.");
    expect((await check("timeout")).verdict).toBe("unproposed");
  });
});

describe("MockClient DAO markets (L2)", () => {
  const DAO_KEYS = ["dao-voting", "dao-tally", "dao-proposed"];

  it("marks exactly the DAO fixtures as DAO-resolved, their resolver naming their effects", async () => {
    const ms = await client().listMarkets();
    const dao = ms.filter((m) => m.dao).map((m) => m.datum.marketId);
    expect(dao.sort()).toEqual(DAO_KEYS.map(demoMarketId).sort());
    for (const m of ms.filter((x) => x.dao)) {
      const r = m.datum.resolver;
      expect(r.type).toBe("PerOutcome");
      if (r.type !== "PerOutcome") continue;
      expect([r.yes, r.no, r.void]).toEqual(
        [m.dao!.effects.yes, m.dao!.effects.no, m.dao!.effects.void].map((hash) => ({ type: "Script", hash })),
      );
      expect(m.labels.resolver).toBe("DAO poll");
    }
  });

  it("serves a poll in its voting window with ballots cast so far", async () => {
    const m = (await client().getMarket(demoMarketId("dao-voting")))!;
    expect(phaseOf(m.datum, NOW).phase).toBe("Closed");
    const [p, ...rest] = m.dao!.polls!;
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ status: "Voting", phase: "Voting", tally: null, winner: null });
    expect(p!.uncounted).toEqual({ totals: { yes: 200n, no: 100n, void: 0n }, votes: 3 });
    expect(p!.times.votingEnd).toBeGreaterThan(NOW);
    expect(p!.times.tallyEnd).toBeLessThan(m.datum.resolutionTimeout);
  });

  it("serves a counted poll with its leading side", async () => {
    const m = (await client().getMarket(demoMarketId("dao-tally")))!;
    const p = m.dao!.polls![0]!;
    expect(p).toMatchObject({ status: "Tally", phase: "Tally", tally: { yes: 0n, no: 200n, void: 100n } });
    expect(p.winner).toEqual({ outcome: "No", votes: 200n });
    expect(p.thresholds.execute).toBe(150n);
  });

  it("serves a market the poll already proposed, with no poll left open", async () => {
    const m = (await client().getMarket(demoMarketId("dao-proposed")))!;
    expect(m.datum.status).toMatchObject({ type: "Proposed", outcome: "Yes" });
    expect(m.dao!.polls).toEqual([]);
  });

  it("moves each poll's phase with the clock", async () => {
    let now = NOW;
    const c = new MockClient({ now: () => now, latencyMs: 0 });
    const voting = (await c.getMarket(demoMarketId("dao-voting")))!.dao!.polls![0]!;
    now = voting.times.votingEnd;
    expect((await c.getMarket(demoMarketId("dao-voting")))!.dao!.polls![0]!.phase).toBe("VotingClosed");
    now = (await c.getMarket(demoMarketId("dao-tally")))!.dao!.polls![0]!.times.tallyEnd;
    expect((await c.getMarket(demoMarketId("dao-tally")))!.dao!.polls![0]!.phase).toBe("Ended");
  });

  it("describes the demo DAO", async () => {
    const d = (await client().daoInfo())!;
    expect(d.stakeToken.label).toBe("VGOV");
    expect(d.thresholds.execute).toBe(150n);
    expect(d.validators.map((v) => v.key)).toEqual(["settings", "stake", "proposal", "vote"]);
    expect(d.staked).toEqual({ positions: 3, total: 300n });
  });
});

describe("MockClient attestor market (L3)", () => {
  it("marks exactly the attested fixture as attestor-resolved, its resolver naming the group's credential", async () => {
    const ms = await client().listMarkets();
    const attested = ms.filter((m) => m.attestor);
    expect(attested.map((m) => m.datum.marketId)).toEqual([demoMarketId("attested")]);
    const m = attested[0]!;
    expect(m.datum.resolver).toEqual({ type: "Single", credential: { type: "Script", hash: m.attestor!.hash } });
    expect(m.attestor).toMatchObject({ threshold: 3, size: 5, networkTag: "verdict-demo" });
    expect(m.labels.resolver).toBe("attestor group, 3 of 5");
    expect(m.dao).toBeNull();
    expect(phaseOf(m.datum, NOW).phase).toBe("Challenge");
  });

  it("serves the proposal's signature, which checks against the group key", async () => {
    const c = client();
    const m = (await c.getMarket(demoMarketId("attested")))!;
    const ev = await c.attestationOf(m);
    expect(ev).toMatchObject({ outcome: "Yes", reason: null });
    expect(ev.txHash).toBe((await c.evidenceOf(m)).onChain.find((e) => e.action === "propose")!.txHash);
    expect(checkAttestation(m.attestor!, m.datum.marketId, m.datum.status, ev).status).toBe("valid");
  });

  it("has no attestation for other markets", async () => {
    const c = client();
    const m = (await c.getMarket(demoMarketId("final")))!;
    expect(m.attestor).toBeNull();
    expect((await c.attestationOf(m)).signature).toBeNull();
  });
});

describe("MockClient market creation", () => {
  it("opens an attestor-resolved ADA/USD market that is trading, with the question it hashed", async () => {
    const c = client();
    const r = await c.createMarket(ctx, { threshold: "0.4500", tradingMs: 60 * 60_000, resolutionMs: 60 * 60_000 });
    const m = (await c.getMarket(r.marketId))!;
    expect(phaseOf(m.datum, NOW).phase).toBe("Trading");
    expect(m.attestor).not.toBeNull();
    expect(m.datum.creator).toBe(ctx.address);
    expect(m.supply).toEqual({ yes: 0n, no: 0n });
    // The cutoff is the observed minute, and the question names it.
    expect(m.datum.cutoff % 60_000).toBe(0);
    expect(m.datum.cutoff).toBeGreaterThanOrEqual(NOW + 60 * 60_000);
    expect(adaUsdTerms(m.question!)).toEqual({ threshold: "0.4500", observeAt: m.datum.cutoff });
    expect(m.datum.questionHash).toBe(await sha256Hex(questionText(m.question!)));
    expect(m.datum.resolutionTimeout - m.datum.cutoff).toBe(60 * 60_000);
    expect((await c.listMarkets()).some((x) => x.datum.marketId === r.marketId)).toBe(true);
    // Nothing is proposed yet, so there is no attestation to check.
    expect((await c.attestationOf(m)).reason).toMatch(/nothing has been proposed/);
  });

  it("refuses a threshold that is not a positive decimal", async () => {
    const c = client();
    for (const threshold of ["", "abc", "0", "-1", "0.1234567", "1e3"]) {
      await expect(c.createMarket(ctx, { threshold, tradingMs: 60 * 60_000, resolutionMs: 60 * 60_000 })).rejects.toThrow(/threshold/);
    }
  });

  it("describes the group that resolves the markets it opens", async () => {
    const g = (await client().attestorInfo())!;
    expect(g.threshold).toBeLessThanOrEqual(g.size);
  });
});
