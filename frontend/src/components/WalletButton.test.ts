// The connected wallet's menu as markup (react-dom/server: the tests run in
// Node without a DOM).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { useWallet } from "../wallet/WalletContext";
import { ConnectedMenu, NO_COLLATERAL_NOTE } from "./WalletButton";

type Wallet = ReturnType<typeof useWallet>;

const wallet = (over: Partial<Wallet> = {}): Wallet =>
  ({
    status: "connected",
    walletName: "Lace",
    address: "addr_test1vz42aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2s7p3w6y",
    lovelace: 50_000_000n,
    wrongNetwork: false,
    networkId: 0,
    hasCollateral: true,
    warnings: [],
    refresh: async () => {},
    disconnect: () => {},
    ...over,
  }) as Wallet;

const text = (w: Wallet) =>
  renderToStaticMarkup(createElement(ConnectedMenu, { w, onDisconnect: () => {} }))
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");

describe("the wallet menu", () => {
  it("says what the page banner says about a wallet with no collateral set: nothing to change", () => {
    const t = text(wallet({ hasCollateral: false }));
    expect(t).toContain(NO_COLLATERAL_NOTE);
    expect(t).not.toMatch(/Enable collateral|wallet settings/);
    expect(NO_COLLATERAL_NOTE).toMatch(/one of its UTxOs is put up as collateral/);
  });

  it("says nothing about collateral when the wallet has some set", () => {
    expect(text(wallet())).not.toMatch(/collateral/i);
  });
});
