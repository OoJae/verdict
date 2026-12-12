// A row of the market list as markup (react-dom/server, no DOM).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { demoMarkets } from "../data/mock/fixtures";
import { phaseOf } from "../data/phase";
import { MarketRow } from "./Markets";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);

describe("a market row", () => {
  it("keeps the question's date and amount on one line each", () => {
    const m = demoMarkets(NOW).find((x) => x.question && /\d{4}-\d{2}-\d{2}/.test(x.question.title))!;
    const html = renderToStaticMarkup(createElement(MarketRow, { m, info: phaseOf(m.datum, NOW), now: NOW }));
    expect(html).toMatch(/<span class="nowrap">\d{4}-\d{2}-\d{2}[^<]*<\/span>/);
  });

  it("names its link by the question alone, and describes it by the phase line", () => {
    const m = demoMarkets(NOW).find((x) => x.question)!;
    const html = renderToStaticMarkup(createElement(MarketRow, { m, info: phaseOf(m.datum, NOW), now: NOW }));
    const link = /<a [^>]*aria-labelledby="([^"]+)"[^>]*aria-describedby="([^"]+)"/.exec(html);
    expect(link).not.toBeNull();
    const [, title, status] = link!;
    // The title's dates, pair and amounts sit in nowrap spans; its text is the question alone.
    const named = new RegExp(`<h2 [^>]*id="${title}"[^>]*>(.*?)</h2>`).exec(html);
    expect(named?.[1]?.replace(/<[^>]+>/g, "")).toBe(m.question!.title.replace(/'/g, "&#x27;"));
    expect(html).toContain(`id="${status}"`);
  });
});
