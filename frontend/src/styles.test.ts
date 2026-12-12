// The phone header's rules. The layout itself was measured in a browser at
// 320, 360, 375 and 414 px; this keeps the rules that make it fit from going
// missing, since the tests run without a browser.

import { describe, expect, it } from "vitest";

import css from "./styles.css?raw";

/** The body of every `@media (max-width: 600px)` block, joined. */
function phoneRules(): string {
  const out: string[] = [];
  const re = /@media \(max-width: 600px\) \{/g;
  for (let m = re.exec(css); m; m = re.exec(css)) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    for (; i < css.length && depth > 0; i++) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}") depth--;
    }
    out.push(css.slice(start, i - 1));
  }
  return out.join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
}

describe("the phone header", () => {
  it("keeps Connect wallet at full width and moves Try the demo to the Markets page head", () => {
    const phone = phoneRules();
    expect(phone).toMatch(/\.header-right > \.wallet:not\(\.connected\) \{\s*flex-shrink: 0;\s*\}/);
    expect(phone).toMatch(/\.header-right \.demo-link-header \{\s*display: none;\s*\}/);
    expect(phone).toMatch(/\.demo-link-page \{\s*display: inline-flex;\s*\}/);
    // Above 600 px the page head does not repeat the header's link.
    expect(css.replace(/\/\*[\s\S]*?\*\//g, "")).toMatch(/^\.demo-link-page \{\s*display: none;\s*\}/m);
  });
});
