// A page's opening read in flight, slow, or failed, as markup (react-dom/server: the
// tests run in Node without a DOM).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { LoadState, SLOW_NOTE } from "./LoadState";

const text = (q: { error: string | null; slow: boolean }, inline = false) =>
  renderToStaticMarkup(createElement(LoadState, { q: { ...q, retry: () => {} }, label: "Loading market…", inline }))
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

describe("a page's opening read", () => {
  it("says what it reads, and that the provider is slow once it has waited", () => {
    expect(text({ error: null, slow: false })).toBe("Loading market…");
    expect(text({ error: null, slow: true })).toBe(`Loading market… ${SLOW_NOTE}`);
    expect(text({ error: null, slow: true }, true)).toBe(`Loading market… ${SLOW_NOTE}`);
  });

  it("shows a failed read's error with a button that reads again", () => {
    const failed = { error: "Could not read the chain: The chain provider did not answer within 30 s.", slow: false };
    expect(text(failed)).toBe(`${failed.error} Try again`);
    expect(text(failed, true)).toBe(`${failed.error} Try again`);
    expect(renderToStaticMarkup(createElement(LoadState, { q: { ...failed, retry: () => {} }, label: "x" }))).toMatch(
      /<button type="button"[^>]*>Try again<\/button>/,
    );
  });
});
