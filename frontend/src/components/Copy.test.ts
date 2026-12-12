// The copy button as markup (react-dom/server, no DOM).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Copy } from "./Copy";

describe("the copy button", () => {
  it("names what it copies, and has a live region that says when it copied", () => {
    const html = renderToStaticMarkup(createElement(Copy, { value: "ab".repeat(32), display: "abab…abab", label: "market id" }));
    expect(html).toContain('aria-label="Copy market id"');
    expect(html).toMatch(/<span class="sr-only" aria-live="polite">/);
  });

  it("names the value as shown when it has no label, never a bare Copy", () => {
    const html = renderToStaticMarkup(createElement(Copy, { value: "addr_test1xyz", display: "addr_t…xyz" }));
    expect(html).toContain('aria-label="Copy addr_t…xyz"');
    expect(html).not.toContain('aria-label="Copy"');
  });

  it("links the value when given a link", () => {
    const html = renderToStaticMarkup(createElement(Copy, { value: "cd".repeat(32), display: "cdcd", label: "transaction", href: "https://x/tx" }));
    expect(html).toMatch(/<a class="mono" href="https:\/\/x\/tx" target="_blank" rel="noreferrer"[^>]*>cdcd<\/a>/);
  });
});
