// Practice mode end to end, through the app's client interface: the committed
// preprod snapshot opened in memory, a throwaway wallet funded there, a market
// of its own taken through its whole life with the clock moved by hand (mint,
// trade on the book with a second wallet, propose, dispute, final, redeem,
// sweep), and the snapshot's live markets and order books read as the chain
// serves them. A connected wallet is never asked to sign or send anything in
// practice mode, and nothing a practice transaction carries leaves the tab.
// The practice keeper is off here, so every step is taken by hand; its own
// tests are in ./keeper.test.ts.

import { TxBuilder } from "@meshsdk/core";
import { compose, faucetParts, PracticeRejection, PracticeWallet, refsFromRecord, scriptsFromRecord } from "verdict-off-chain";
import { beforeAll, describe, expect, it } from "vitest";

import { PRACTICE_WALLET_ONLY } from "../chain/ChainClient";
import { type ActionWallet, type VerdictClient, VerdictError } from "../client";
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
    s = await startPractice({ keeper: { enabled: false } });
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
    // Its resolver is the wallet's own key: a practice market, not one an unknown key resolves.
    expect(m.practiceResolver).toBe(true);
    expect(m.warnings).toEqual([]);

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

  it("does not open a snapshot whose reference script is another script (PM6)", async () => {
    const { practiceSnapshot, practiceRecords } = await import("./records");
    const snap = JSON.parse(JSON.stringify(practiceSnapshot)) as { utxos: { input: { txHash: string; outputIndex: number }; output: { scriptRef?: string } }[] };
    const refs = practiceRecords.deployment.refs;
    const at = (r: { txHash: string; outputIndex: number }) => snap.utxos.find((u) => u.input.txHash === r.txHash && u.input.outputIndex === r.outputIndex)!;
    // The pool's reference UTxO holding the order book's script.
    at(refs.pool!).output.scriptRef = at(refs.order!).output.scriptRef;
    const opened = startPractice({ snapshot: snap }).then(
      () => null,
      (e: unknown) => e,
    );
    const e = await opened;
    expect(e).toBeInstanceOf(VerdictError);
    expect((e as Error).message).toMatch(/the pool reference script holds another script/);
  }, 120_000);

  it("does not send what the wallet did not sign", async () => {
    const before = s.ledger.history().length;
    const fresh = await s.newAccount({ tusd: 0n });
    // A practice wallet whose signature is left out.
    const unsigning = Object.assign(Object.create(Object.getPrototypeOf(fresh.wallet) as object) as PracticeWallet, fresh.wallet, {
      signTx: async () => "a0",
    });
    await expect(client.faucet({ address: fresh.wallet.address, wallet: unsigning }, { amount: 1_000_000n })).rejects.toThrow(/did not sign for every key/);
    expect(s.ledger.history()).toHaveLength(before);
  }, 120_000);

  it("refuses what the chain refuses (PM1): an unsigned transaction submitted to the ledger never lands", async () => {
    const fresh = await s.newAccount({ tusd: 0n });
    const scripts = scriptsFromRecord(s.deployment);
    const clock = new TxBuilder({ network: "preprod", provider: s.ledger, evaluator: s.ledger });
    const ctx = { scripts, clock, refs: await refsFromRecord(s.ledger, s.deployment) };
    const built = await clock.build(compose(faucetParts(ctx, { amount: 1_000_000n })), { payer: { changeAddress: fresh.wallet.address, utxos: await fresh.wallet.getUtxos() } });
    const before = s.ledger.history().length;
    const refused = await s.ledger.submitTx(built.tx).then(
      () => null,
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(PracticeRejection);
    expect(refused).toMatchObject({ rule: "MissingVKeyWitnessesUTXOW", phase: 1 });
    expect(s.check(built.tx)).toMatchObject({ accepted: false, rule: "MissingVKeyWitnessesUTXOW" });
    expect(s.ledger.history()).toHaveLength(before);
  }, 120_000);

  describe("a connected wallet in practice mode", () => {
    /** Plays the connected browser wallet: its own key, funded on the practice ledger, but not a practice wallet. */
    async function browserWallet() {
      const inner = await PracticeWallet.create(s.ledger);
      s.ledger.fund(inner.address, 50_000_000_000n);
      const calls: string[] = [];
      const wallet: ActionWallet = {
        getUtxos: async () => (calls.push("getUtxos"), inner.getUtxos()),
        getCollateral: async () => (calls.push("getCollateral"), []),
        getNetworkId: async () => (calls.push("getNetworkId"), 0),
        getChangeAddress: async () => (calls.push("getChangeAddress"), inner.address),
        signTx: async (tx: string, p?: boolean, f?: boolean) => (calls.push("signTx"), inner.signTx(tx, p, f)),
        submitTx: async () => (calls.push("submitTx"), "00".repeat(32)),
      } as unknown as ActionWallet;
      return { ctx: { address: inner.address, wallet }, calls };
    }

    it("is never asked for anything: practice signs with its own wallet", async () => {
      const before = s.ledger.history().length;
      const { ctx, calls } = await browserWallet();
      await expect(client.faucet(ctx, { amount: 1_000_000n })).rejects.toThrow(PRACTICE_WALLET_ONLY);
      await expect(client.mint(ctx, { marketId: "00".repeat(32), sets: 1n })).rejects.toThrow(PRACTICE_WALLET_ONLY);
      await expect(s.propose(ctx, "00".repeat(32), "Yes")).rejects.toThrow(PRACTICE_WALLET_ONLY);
      expect(calls).toEqual([]);
      expect(s.ledger.history()).toHaveLength(before);
    }, 120_000);

    it("is not where a transaction goes when the practice ledger fails: nothing leaves the tab", async () => {
      const me = s.account;
      const sent: string[] = [];
      const wallet = Object.assign(Object.create(Object.getPrototypeOf(me.wallet) as object) as PracticeWallet, me.wallet, {
        submitTx: async () => (sent.push("wallet.submitTx"), "00".repeat(32)),
      });
      const ledger = s.ledger as unknown as { submitTx: (tx: string) => Promise<string> };
      const before = s.ledger.history().length;
      try {
        ledger.submitTx = async () => {
          throw new Error("an exception inside the ledger");
        };
        await expect(client.faucet({ address: me.ctx.address, wallet }, { amount: 1_000_000n })).rejects.toThrow(
          "The practice ledger could not apply the transaction: an exception inside the ledger",
        );
        ledger.submitTx = async () => {
          throw new PracticeRejection("BadInputsUTxO", "an input is already spent", 1);
        };
        await expect(client.faucet({ address: me.ctx.address, wallet }, { amount: 1_000_000n })).rejects.toThrow(
          "The practice ledger refused the transaction: BadInputsUTxO: an input is already spent",
        );
      } finally {
        delete (ledger as { submitTx?: unknown }).submitTx;
      }
      expect(sent).toEqual([]);
      expect(s.ledger.history()).toHaveLength(before);
      // The ledger is itself again.
      await client.faucet(me.ctx, { amount: 1_000_000n });
      expect(s.ledger.history()).toHaveLength(before + 1);
    }, 120_000);
  });
});
