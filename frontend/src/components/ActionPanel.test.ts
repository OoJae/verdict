// The position panel as markup (react-dom/server: the tests run in Node
// without a DOM). The wallet, the client and the runner are stood in for.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { USDCX } from "verdict-off-chain";
import { describe, expect, it, vi } from "vitest";

vi.mock("../wallet/useActor", () => ({
  useActor: () => ({ ctx: { address: "addr_test1me", wallet: null }, blocked: null, note: null, isDemoAccount: false }),
}));
vi.mock("../data/ClientContext", () => ({ useClient: () => ({ client: {}, version: 0, invalidate: () => {} }) }));
vi.mock("./useRunner", () => ({ useRunner: () => ({ run: () => {}, busy: false }) }));

import { demoMarkets } from "../data/mock/fixtures";
import { phaseOf } from "../data/phase";
import type { Market } from "../data/types";
import { ActionPanel } from "./ActionPanel";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const DAY = 24 * 3_600_000;
const trading = demoMarkets(NOW).find((m) => phaseOf(m.datum, NOW).phase === "Trading")!;

const render = (m: Market, now: number, collateralBalance: bigint | null = null) =>
  renderToStaticMarkup(
    createElement(ActionPanel, { market: m, info: phaseOf(m.datum, now), position: { marketId: m.datum.marketId, yes: 3n, no: 3n }, collateralBalance }),
  );
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

describe("the position panel", () => {
  it("offers no form once the claim deadline has passed, only the note that claims are closed", () => {
    const html = render(trading, trading.datum.claimDeadline + DAY);
    expect(text(html)).toContain("The claim deadline has passed. Claims are closed; what is left can be swept.");
    expect(html).not.toMatch(/<input|<button|Burn set|Sets to burn/);
  });

  it("disables Mint while the wallet holds less collateral than the mint costs", () => {
    const button = (html: string) => /<button[^>]*>Mint sets<\/button>/.exec(html)?.[0] ?? "";
    // 10 sets of the unit plus the fee cost more than one unit.
    const poor = render(trading, NOW, trading.datum.unit);
    expect(text(poor)).toContain("balance is lower than this");
    expect(button(poor)).toMatch(/disabled=""/);
    const rich = render(trading, NOW, 1000n * trading.datum.unit);
    expect(button(rich)).not.toMatch(/disabled/);
  });

  it("says what USDCx is and that the tUSD faucet does not give it, on a USDCx market", () => {
    const unit = USDCX.preprod!;
    const m: Market = { ...trading, datum: { ...trading.datum, collateral: { policy: unit.slice(0, 56), name: unit.slice(56) } } };
    const t = text(render(m, NOW, 0n));
    expect(t).toMatch(/collateral is USDCx, Circle's USDC on Cardano, not tUSD: the faucet on the Protocol page does not give it/);
    expect(t).toContain("Where Circle issues it");
    expect(t).not.toContain("Get tUSD from the faucet");
  });

  it("states the payout rule in plain words", () => {
    const open = { ...trading, datum: { ...trading.datum, status: { type: "Open" as const } } };
    expect(text(render(open, trading.datum.resolutionTimeout + 1))).toContain("Timed out: every token pays half a unit");
  });
});
