// The trade tape on the market page (spec §12): its words, its chart, and the
// card as markup (react-dom/server, no DOM).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { demoMarketId } from "../../data/mock/fixtures";
import { MockClient } from "../../data/mock/MockClient";
import type { Market, TapeRow } from "../../data/types";
import { CHART_H, CHART_W, chartSummary, MIN_SPAN_MS, mergeRows, tapeChart, tapeSide, tapeWhat } from "./tape-view";
import { NO_FILLS_LOADED_NOTE, NO_FILLS_NOTE, TapeView } from "./TradeTape";

const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);
const HOUR = 3_600_000;
const tx = (n: number) => n.toString(16).padStart(64, "0");

const fill = (time: number, side: "Yes" | "No", pct: number, n: number, taker: "buy" | "sell" = "buy"): TapeRow => ({
  kind: "fill",
  time,
  txHash: tx(n),
  side,
  taker,
  qty: 10n,
  price: BigInt(Math.round(pct * 10_000)),
  pct,
  yesPct: side === "Yes" ? pct : 100 - pct,
  collateral: BigInt(Math.round(pct * 100_000)),
  order: { txHash: tx(1000 + n), outputIndex: 0 },
});

async function market(): Promise<Market> {
  const c = new MockClient({ now: () => NOW, latencyMs: 0 });
  return (await c.getMarket(demoMarketId("open")))!;
}

describe("the tape's words", () => {
  it("says what each event was, and its side", () => {
    expect(tapeWhat(fill(NOW, "Yes", 62, 1))).toBe("Bought from an ask");
    expect(tapeWhat(fill(NOW, "No", 38, 1, "sell"))).toBe("Sold into a bid");
    expect(tapeSide(fill(NOW, "No", 38, 1))).toBe("NO");
    expect(tapeWhat({ kind: "propose", time: NOW, txHash: tx(2), outcome: "Yes" })).toBe("Proposed: Yes");
    expect(tapeWhat({ kind: "dispute", time: NOW, txHash: tx(3), outcome: "Yes" })).toBe("Disputed the proposal of Yes");
    expect(tapeWhat({ kind: "final", time: NOW, txHash: null, outcome: "No" })).toBe("Final by time: No");
    expect(tapeWhat({ kind: "timeout", time: NOW, txHash: null })).toBe("No proposal by the timeout: each token pays half");
    expect(tapeSide({ kind: "mint", time: NOW, txHash: tx(4), qty: 3n })).toBe("YES + NO");
    expect(tapeSide({ kind: "redeem", time: NOW, txHash: tx(5), side: "Yes", qty: 3n })).toBe("YES");
    expect(tapeSide({ kind: "propose", time: NOW, txHash: tx(2), outcome: "Yes" })).toBe("");
  });

  it("keeps each row once across pages read at different times, newest first", () => {
    const a = fill(NOW - 3 * HOUR, "Yes", 60, 1);
    const b = fill(NOW - 2 * HOUR, "Yes", 64, 2);
    const c = fill(NOW - HOUR, "No", 30, 3);
    // The first page read again after c arrived overlaps the older page read from the earlier cursor.
    expect(mergeRows([[c, b], [b, a]])).toEqual([c, b, a]);
    // Two fills of one transaction keep the reader's order.
    const c2 = { ...c, order: { txHash: tx(99), outputIndex: 1 } };
    expect(mergeRows([[c, c2]])).toEqual([c, c2]);
  });
});

describe("the price chart", () => {
  it("draws nothing without a fill", () => {
    expect(tapeChart([{ kind: "create", time: NOW - HOUR, txHash: tx(9) }], { now: NOW, cutoff: NOW + HOUR })).toBeNull();
  });

  it("reads one fill as a dot and the price still standing to now", () => {
    const c = tapeChart([fill(NOW - 5 * HOUR, "No", 40, 1)], { now: NOW, cutoff: NOW + 24 * HOUR })!;
    expect(c.fills).toBe(1);
    expect(c.last).toBe(60);
    expect(c.end).toBe(NOW);
    expect(c.dots).toHaveLength(1);
    // Just right of the left edge, at 60% of the height from the bottom.
    expect(c.dots[0].x).toBeGreaterThan(0);
    expect(c.dots[0].x).toBeLessThan(CHART_W * 0.1);
    expect(c.dots[0].y).toBeCloseTo(CHART_H * 0.4, 5);
    expect(c.tail).toBe(`M${c.dots[0].x} ${c.dots[0].y}H${CHART_W}`);
    expect(chartSummary(c)).toBe("Implied YES price: one fill, at 60%.");
  });

  it("steps through the fills oldest first, a NO fill as the YES it implies, and ends at the cutoff once trading closed", () => {
    const cutoff = NOW - HOUR;
    const rows = [fill(NOW - 2 * HOUR, "Yes", 70, 3), fill(NOW - 4 * HOUR, "No", 45, 2), fill(NOW - 6 * HOUR, "Yes", 50, 1)];
    const c = tapeChart(rows, { now: NOW, cutoff })!;
    expect(c.end).toBe(cutoff);
    expect([c.first, c.last, c.low, c.high]).toEqual([50, 70, 50, 70]);
    expect(c.dots.map((d) => d.y)).toEqual([50, 45, 30]);
    expect(c.line).toMatch(/^M[\d.]+ 50H[\d.]+V45H[\d.]+V30$/);
    expect(chartSummary(c)).toBe("Implied YES price over 3 fills: from 50% to 70%, between 50% and 70%.");
  });

  it("gives a fill made a moment ago a span to be read in", () => {
    const c = tapeChart([fill(NOW, "Yes", 55, 1)], { now: NOW, cutoff: NOW + HOUR })!;
    expect(c.end - c.start).toBeGreaterThanOrEqual(MIN_SPAN_MS);
    expect(c.tail).toBe("");
  });
});

describe("the tape card", () => {
  it("says so in one line when nothing has filled, and still lists the market's other events", async () => {
    const m = await market();
    const html = renderToStaticMarkup(
      createElement(TapeView, { m, rows: [{ kind: "create", time: NOW - HOUR, txHash: tx(9) }], now: NOW, more: false, loading: false, error: null }),
    );
    expect(html).toContain(NO_FILLS_NOTE.replace("'", "&#x27;"));
    expect(html).not.toContain("<svg");
    expect(html).toContain("Market created");
    expect(html).not.toContain("Show older");
    // With older events still unread, it does not say nobody traded.
    const partial = renderToStaticMarkup(
      createElement(TapeView, { m, rows: [{ kind: "mint", time: NOW - HOUR, txHash: tx(8), qty: 1n }], now: NOW, more: true, loading: false, error: null, onOlder: () => {} }),
    );
    expect(partial).toContain(NO_FILLS_LOADED_NOTE);
    expect(partial).not.toContain("nobody has traded");
  });

  it("draws the chart over a ledger, newest first, with the price as a percentage and the transaction", async () => {
    const m = await market();
    const rows = [fill(NOW - HOUR, "No", 37.5, 2, "sell"), fill(NOW - 2 * HOUR, "Yes", 62, 1)];
    const html = renderToStaticMarkup(createElement(TapeView, { m, rows, now: NOW, more: true, loading: false, error: null, onOlder: () => {} }));
    expect(html).toContain("<svg");
    expect(html).toContain('aria-label="Implied YES price over 2 fills: from 62% to 62.5%, between 62% and 62.5%."');
    expect(html).toContain("last 62.5% · 2 fills loaded");
    expect(html.indexOf("37.5%")).toBeLessThan(html.indexOf(">62%<"));
    expect(html).toContain("Sold into a bid");
    expect(html).toContain("Show older");
    // Each event's transaction: eight characters, the whole hash in its title.
    expect(html).toContain(`title="${tx(2)}"`);
  });

  it("names finality reached by time without a transaction, and a read that failed", async () => {
    const m = await market();
    const final = renderToStaticMarkup(
      createElement(TapeView, { m, rows: [{ kind: "final", time: NOW - HOUR, txHash: null, outcome: "Yes" }], now: NOW, more: false, loading: false, error: null }),
    );
    expect(final).toContain("Final by time: Yes");
    expect(final).toContain(`<span class="muted">by time</span>`);
    const failed = renderToStaticMarkup(createElement(TapeView, { m, rows: undefined, now: NOW, more: false, loading: false, error: "Koios answered 429" }));
    expect(failed).toContain("The tape could not be read (Koios answered 429).");
  });
});
