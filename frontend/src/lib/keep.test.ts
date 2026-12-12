import { renderToStaticMarkup } from "react-dom/server";
import { createElement, Fragment } from "react";
import { describe, expect, it } from "vitest";

import { keepParts, keepTogether } from "./keep";

const kept = (s: string) => keepParts(s).filter((p) => p.keep).map((p) => p.text);

describe("values kept on one line", () => {
  it("keeps a question's date and time, pair and amount whole", () => {
    const q = "Will ADA/USD be at or above 0.1300 USD at 2026-12-31 00:00 UTC?";
    expect(kept(q)).toEqual(["ADA/USD", "0.1300 USD", "2026-12-31 00:00 UTC"]);
    expect(keepParts(q).map((p) => p.text).join("")).toBe(q);
  });

  it("keeps a bare date, a time without a zone and an amount in tUSD", () => {
    expect(kept("Claims until 2026-12-12 17:05")).toEqual(["2026-12-12 17:05"]);
    expect(kept("on 2026-01-02, pays 1.00 tUSD")).toEqual(["2026-01-02", "1.00 tUSD"]);
  });

  it("leaves text without such values alone", () => {
    expect(keepParts("Will it rain in Lagos?")).toEqual([{ text: "Will it rain in Lagos?", keep: false }]);
    expect(keepTogether("Will it rain in Lagos?")).toBe("Will it rain in Lagos?");
  });

  it("wraps each kept value in a nowrap span", () => {
    const html = renderToStaticMarkup(createElement(Fragment, null, keepTogether("ADA/USD at 2026-12-31 00:00 UTC?")));
    expect(html).toBe('<span class="nowrap">ADA/USD</span> at <span class="nowrap">2026-12-31 00:00 UTC</span>?');
  });
});
