// Practice mode end to end, through the app's client interface: the committed
// preprod snapshot opened in memory, a throwaway wallet funded there, a market
// of its own taken through its whole life with the clock moved by hand (mint,
// trade on the book with a second wallet, propose, dispute, final, redeem,
// sweep), and the snapshot's live markets and order books read as the chain
// serves them.

import { beforeAll, describe, expect, it } from "vitest";

import type { ActionWallet, VerdictClient } from "../client";
import { phaseOf } from "../phase";
import type { Market } from "../types";
import { startPractice } from "./index";
import type { PracticeSession } from "./session";

const ADA = 1_000_000n;

describe("practice mode", () => {
  let s: PracticeSession;
  let client: VerdictClient;
  const phase = (m: Market | null) => (m ? phaseOf(m.datum, s.now()).phase : null);

  beforeAll(async () => {
    s = await startPractice();
    client = s.client;
  }, 120_000);

  it("opens the live deployment in memory with a funded throwaway wallet", async () => {
    expect(client.mode).toBe("practice");
    const b = await client.balancesOf(s.account.ctx);
    expect(b.collateral).toBe(1_000_000_000n);
    expect(b.lovelace).toBeGreaterThan(9_990n * ADA);
    const cfg = await client.readConfig();
    expect(cfg.current.paused).toBe(false);
    // The live markets of the snapshot, with their books.
    const markets = await client.listMarkets();
    expect(markets.length).toBeGreaterThanOrEqual(10);
    const booked = [];
    for (const m of markets.filter((x) => phase(x) === "Trading")) {
      const book = await client.orderBook(m.datum.marketId);
      if (book.yes.asks.length + book.yes.bids.length + book.no.asks.length + book.no.bids.length > 0) booked.push(m);
    }
    expect(booked.length).toBeGreaterThan(0);
    // Nothing happened on any network: the ledger holds the history.
    expect(s.ledger.history()).toHaveLength(1); // the faucet
  }, 120_000);

  it("buys from a live order book of the snapshot", async () => {
    const markets = await client.listMarkets();
    let bought = false;
    for (const m of markets.filter((x) => phase(x) === "Trading" && x.datum.collateral.name === "74555344")) {
      const book = await client.orderBook(m.datum.marketId);
      const ask = book.yes.asks[0];
      if (!ask) continue;
      const q = await client.quoteTrade({ marketId: m.datum.marketId, action: "buy", side: "Yes", qty: 1n });
      expect(q.chosen).not.toBeNull();
      await client.trade(s.account.ctx, { marketId: m.datum.marketId, action: "buy", side: "Yes", qty: 1n });
      const held = (await client.positionsOf(s.account.ctx)).find((p) => p.marketId === m.datum.marketId);
      expect(held?.yes).toBe(1n);
      bought = true;
      break;
    }
    expect(bought).toBe(true);
  }, 120_000);

  it("takes a market through its whole life with the clock moved by hand", async () => {
    const me = s.account;
    const other = await s.newAccount();
    const cfg = (await client.readConfig()).current;

    // Create, with the wallet's own key as resolver.
    const { marketId } = await s.createMarket(me.ctx, { threshold: "0.4500", tradingMs: cfg.minTradingWindow + 60_000, resolutionMs: cfg.minResolutionWindow });
    let m = (await client.getMarket(marketId))!;
    expect(phase(m)).toBe("Trading");
    expect(m.question?.title).toMatch(/ADA/);
    expect(m.dispute).not.toBeNull();

    // Mint, and sell YES on the book to the second wallet.
    await client.mint(me.ctx, { marketId, sets: 5n });
    await client.placeOrder(me.ctx, { marketId, side: "Yes", kind: "ask", qty: 2n, price: 1_200_000n });
    const book = await client.orderBook(marketId, me.ctx.address);
    expect(book.yes.asks).toHaveLength(1);
    await client.trade(other.ctx, { marketId, action: "buy", side: "Yes", qty: 2n });
    expect((await client.positionsOf(other.ctx)).find((p) => p.marketId === marketId)).toMatchObject({ yes: 2n, no: 0n });
    expect((await client.positionsOf(me.ctx)).find((p) => p.marketId === marketId)).toMatchObject({ yes: 3n, no: 5n });

    // Trading closes; the result may be proposed.
    const closes = (await s.moments(marketId)).tradingCloses!;
    await s.jumpTo("tradingCloses", marketId);
    expect(s.now()).toBeGreaterThanOrEqual(closes);
    expect(phase(await client.getMarket(marketId))).toBe("Closed");
    await s.jumpTo("proposal", marketId);
    await s.propose(me.ctx, marketId, "Yes");
    m = (await client.getMarket(marketId))!;
    expect(phase(m)).toBe("Challenge");

    // The second wallet disputes with the bond; the arbiter stays silent.
    const before = (await client.balancesOf(other.ctx)).lovelace;
    await client.disputeResult(other.ctx, { marketId });
    m = (await client.getMarket(marketId))!;
    expect(phase(m)).toBe("Dispute");
    expect(m.dispute?.bond?.lovelace).toBe(50_000_000n);
    expect(before - (await client.balancesOf(other.ctx)).lovelace).toBeGreaterThan(50n * ADA);
    await expect(client.letResultStand(me.ctx, { marketId })).rejects.toThrow();
    await s.jumpTo("final", marketId);
    await client.letResultStand(me.ctx, { marketId });
    m = (await client.getMarket(marketId))!;
    expect(phase(m)).toBe("Final");
    expect(m.datum.status).toMatchObject({ type: "Decided", outcome: "Yes" });
    // The bond went back with the stand.
    expect(before - (await client.balancesOf(other.ctx)).lovelace).toBeLessThan(5n * ADA);

    // Redeem: YES pays a unit each.
    const unit = m.datum.unit;
    const start = (await client.balancesOf(other.ctx)).collateral;
    await client.redeem(other.ctx, { marketId, yes: 2n, no: 0n });
    expect((await client.balancesOf(other.ctx)).collateral - start).toBe(2n * unit);
    await client.redeem(me.ctx, { marketId, yes: 3n, no: 5n });

    // After the claim deadline, what is left is swept.
    await s.jumpTo("claimDeadline", marketId);
    expect(phase(await client.getMarket(marketId))).toBe("Expired");
    await s.sweep(me.ctx, marketId);
    await expect(s.sweep(me.ctx, marketId)).rejects.toThrow(/nothing left/);
    // The clock never goes back.
    await expect(s.jumpTo(s.now() - 60_000)).rejects.toThrow(/forward/);
  }, 120_000);

  it("refuses what the chain refuses: an unsigned transaction never lands", async () => {
    const before = s.ledger.history().length;
    const fresh = await s.newAccount({ tusd: 0n });
    // The wallet that does not sign: its witnesses are left out.
    const w = fresh.wallet;
    const unsigning: ActionWallet = {
      getUtxos: () => w.getUtxos(),
      getCollateral: () => w.getCollateral(),
      getNetworkId: () => w.getNetworkId(),
      getChangeAddress: () => w.getChangeAddress(),
      signTx: async () => "a0",
      submitTx: (t: string) => w.submitTx(t),
    };
    await expect(client.faucet({ address: fresh.wallet.address, wallet: unsigning }, { amount: 1_000_000n })).rejects.toThrow();
    expect(s.ledger.history()).toHaveLength(before);
  }, 120_000);
});
