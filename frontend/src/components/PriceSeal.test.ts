// The market page's price seal as markup (react-dom/server, no DOM).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { seamPaths } from "../../brand/seam";
import { PriceSeal, sealPrices } from "./PriceSeal";
import { NO_PRICE_TITLE } from "./SeamBar";

const TUSD = { policy: "ab".repeat(28), name: "74555344" };
const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();

describe("the price seal", () => {
  it("splits the seal at the price with the shared seam, and states both prices and their sum", () => {
    const html = renderToStaticMarkup(createElement(PriceSeal, { yes: 0.35, unit: 1_000_000n, collateral: TUSD }));
    const { yes, no } = seamPaths(0.35, 32, 32, 28);
    expect(html).toContain(`class="price-yes" d="${yes}"`);
    expect(html).toContain(`class="price-no" d="${no}"`);
    expect(text(html)).toBe("YES 0.35 · NO 0.65 together 1.00 tUSD");
  });

  it("prices a larger unit in its own terms, the two sides adding up to it", () => {
    expect(sealPrices(0.35, 2_000_000n)).toEqual({ yes: "0.70", no: "1.30", unit: "2.00" });
    expect(sealPrices(0.355, 1_000_000n)).toEqual({ yes: "0.36", no: "0.64", unit: "1.00" });
  });

  it("shows the whole disc and a dash, with the reason in its title, without a price", () => {
    const html = renderToStaticMarkup(createElement(PriceSeal, { yes: null, unit: 1_000_000n, collateral: TUSD }));
    expect(html).toContain(`title="${NO_PRICE_TITLE}"`);
    expect(html).toContain("<circle");
    expect(html).not.toContain("price-yes");
    expect(text(html)).toBe("—");
  });
});
