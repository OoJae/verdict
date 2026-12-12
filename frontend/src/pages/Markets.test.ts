// A row of the market list as markup (react-dom/server, no DOM).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { demoMarkets } from "../data/mock/fixtures";
import { phaseOf } from "../data/phase";
import { MarketRow } from "./Markets";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);

describe("a market row", () => {
  it("names its link by the question alone, and describes it by the phase line", () => {
    const m = demoMarkets(NOW).find((x) => x.question)!;
    const html = renderToStaticMarkup(createElement(MarketRow, { m, info: phaseOf(m.datum, NOW), now: NOW }));
    const link = /<a [^>]*aria-labelledby="([^"]+)"[^>]*aria-describedby="([^"]+)"/.exec(html);
    expect(link).not.toBeNull();
    const [, title, status] = link!;
    const named = new RegExp(`<h2 [^>]*id="${title}"[^>]*>([^<]+)</h2>`).exec(html);
    expect(named?.[1]).toBe(m.question!.title.replace(/'/g, "&#x27;"));
    expect(html).toContain(`id="${status}"`);
  });
});
