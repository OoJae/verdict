// Who acts: practice mode's wallet whenever practice is on (a connected
// wallet is never handed to an action then), else the connected wallet, the
// demo account, or nobody.

import { describe, expect, it } from "vitest";

import type { ActionWallet } from "../data/client";
import type { PracticeAccount } from "../data/practice";
import { actorFor, DEMO_ADDRESS, PRACTICE_NOTE, type WalletView } from "./actor";

const browser = { signTx: async () => "" } as unknown as ActionWallet;
const connected: WalletView = { status: "connected", address: "addr_test1connected", wallet: browser, wrongNetwork: false };
const none: WalletView = { status: "disconnected", address: null, wallet: null, wrongNetwork: false };
const practiceWallet = { signTx: async () => "" } as unknown as ActionWallet;
const practice = { wallet: practiceWallet, ctx: { address: "addr_test1practice", wallet: practiceWallet } } as unknown as PracticeAccount;

describe("who acts", () => {
  it("is the practice wallet while practice is on, with or without a connected wallet", () => {
    for (const w of [connected, none, { ...connected, wrongNetwork: true }]) {
      for (const mode of ["chain", "mock"]) {
        const a = actorFor(w, practice, mode, "preprod");
        expect(a.ctx).toBe(practice.ctx);
        expect(a.ctx?.wallet).not.toBe(browser);
        expect(a).toMatchObject({ blocked: null, note: PRACTICE_NOTE, isDemoAccount: false });
      }
    }
  });

  it("is the connected wallet, the demo account, or nobody when practice is off", () => {
    expect(actorFor(connected, null, "chain", "preprod")).toMatchObject({ ctx: { address: "addr_test1connected", wallet: browser }, blocked: null, note: null });
    expect(actorFor({ ...connected, wrongNetwork: true }, null, "chain", "preprod")).toMatchObject({ ctx: null, blocked: "Switch your wallet to preprod." });
    expect(actorFor(none, null, "mock", "preprod")).toMatchObject({ ctx: { address: DEMO_ADDRESS, wallet: null }, isDemoAccount: true });
    expect(actorFor(none, null, "chain", "preprod")).toMatchObject({ ctx: null, blocked: "Connect a wallet to continue." });
  });
});
