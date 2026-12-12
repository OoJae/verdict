import { describe, expect, it } from "vitest";
import { demoMarketId, demoMarkets } from "../data/mock/fixtures";
import { phaseOf } from "../data/phase";
import { claimableText, holdingsOf, summaryOf } from "./portfolio";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const markets = demoMarkets(NOW);
const open = demoMarketId("open");
const final = markets.find((m) => phaseOf(m.datum, NOW).phase === "Final")!.datum.marketId;

describe("portfolio summary", () => {
  it("is unknown, not zero, when the positions or the markets could not be read", () => {
    const positions = [{ marketId: open, yes: 3n, no: 3n }];
    expect(holdingsOf(undefined, markets, NOW)).toBeNull();
    expect(holdingsOf(positions, undefined, NOW)).toBeNull();
    expect(summaryOf(null, { positions: true, markets: true })).toMatchObject({ claimable: "unknown", held: "unknown", known: false });
    // Still loading: a dash, not a figure.
    expect(summaryOf(null, { positions: false, markets: false })).toEqual({ claimable: "—", held: "—", known: false, why: null });
  });

  it("says which read failed", () => {
    const why = (positions: boolean, markets: boolean) => summaryOf(null, { positions, markets }).why;
    expect(why(true, false)).toBe("The positions could not be read");
    expect(why(false, true)).toBe("The market list could not be read");
    expect(why(true, true)).toBe("Neither the positions nor the market list could be read");
    expect(summaryOf(null, { positions: false, markets: true })).toMatchObject({ claimable: "unknown", held: "unknown" });
  });

  it("is zero only when both reads say the wallet holds nothing", () => {
    expect(summaryOf(holdingsOf([], markets, NOW), { positions: false, markets: false })).toEqual({
      claimable: "0.00 tUSD",
      held: "0",
      known: true,
      why: null,
    });
    // Positions in markets the list does not hold are left out.
    expect(holdingsOf([{ marketId: "ff".repeat(32), yes: 1n, no: 0n }], markets, NOW)).toEqual([]);
  });

  it("counts the markets held and sums what is claimable now, the most claimable at the top", () => {
    const rows = holdingsOf(
      [
        { marketId: open, yes: 3n, no: 2n },
        { marketId: final, yes: 0n, no: 0n },
      ],
      markets,
      NOW,
    )!;
    expect(rows.map((r) => r.m.datum.marketId)).toEqual([open, final]);
    // Two complete sets in the trading market are worth a unit each.
    expect(claimableText(rows)).toBe("2.00 tUSD");
    expect(summaryOf(rows, { positions: true, markets: true })).toMatchObject({ held: "2", known: true, why: null });
  });
});
