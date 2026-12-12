// The market page's explorer links as markup (react-dom/server, no DOM).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { demoMarkets } from "../data/mock/fixtures";
import type { Market } from "../data/types";

// Demo data gets no explorer links; these are a chain build's.
vi.mock("../env", async (orig) => ({ ...(await orig<typeof import("../env")>()), DATA_MODE: "chain", NETWORK: "preprod" }));

const { MarketIdLine, PoolTable } = await import("./MarketDetail");

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const BEACON = "1a".repeat(32);
const POOL = "2b".repeat(32);
const base = demoMarkets(NOW)[0]!;
const m: Market = {
  ...base,
  beaconRef: { txHash: BEACON, outputIndex: 0 },
  pools: [{ ...base.pools[0]!, ref: { txHash: POOL, outputIndex: 1 } }],
};

describe("explorer links on the market page", () => {
  it("links the market's UTxO beside its id, and labels the id's copy button", () => {
    const html = renderToStaticMarkup(createElement(MarketIdLine, { m }));
    expect(html).toContain(`href="https://preprod.cardanoscan.io/transaction/${BEACON}"`);
    expect(html).toContain('aria-label="Copy market id"');
  });

  it("links each pool UTxO to its transaction", () => {
    const html = renderToStaticMarkup(createElement(PoolTable, { m }));
    expect(html).toContain(`href="https://preprod.cardanoscan.io/transaction/${POOL}"`);
  });

  it("gives no link when the market's UTxO is not known", () => {
    const html = renderToStaticMarkup(createElement(MarketIdLine, { m: { ...m, beaconRef: null } }));
    expect(html).not.toContain("explorer");
  });
});
