// The Portfolio's empty state as markup (react-dom/server, no DOM).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { parseRoute } from "../lib/router";
import { NoPositions } from "./Portfolio";

describe("the Portfolio with no positions", () => {
  it("links to the trading markets from inside a paragraph, where links are underlined", () => {
    const html = renderToStaticMarkup(createElement(NoPositions));
    const link = /<p[^>]*>[^<]*<a href="([^"]+)">trading market<\/a>/.exec(html);
    expect(link).not.toBeNull();
    expect(parseRoute(link![1])).toEqual({ page: "markets", phase: "Trading" });
  });
});
