// The Create page's note on what happens after the cutoff, as markup
// (react-dom/server: the tests run in Node without a DOM).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { Guardian } from "../data/guardian";
import { ChallengeNote } from "./Create";

const text = (guardian: Guardian) =>
  renderToStaticMarkup(createElement(ChallengeNote, { guardian }))
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");

describe("the Create page's terms note", () => {
  it("names open disputes and the bond under the dispute guardian, and no veto", () => {
    const t = text({ kind: "dispute", bond: 50_000_000n, arbiterLabel: "2-of-3 guardian multisig" });
    expect(t).toMatch(/unless someone disputes it by locking 50\.00 ADA; the arbiter \(2-of-3 guardian multisig\) then decides/);
    expect(t).not.toMatch(/veto/);
  });

  it("names the veto under the guardian multisig", () => {
    expect(text({ kind: "multisig", label: "2-of-3 guardian multisig" })).toMatch(/unless the guardian \(2-of-3 guardian multisig\) vetoes it/);
  });

  it("says a market with no proposal times out with no result, not that it resolves Void", () => {
    const t = text({ kind: "multisig", label: "2-of-3 guardian multisig" });
    expect(t).toMatch(/the market times out and every YES and every NO pays half a unit/);
    expect(t).toMatch(/has no result, so a contract that waits on its result, such as a when_verdict grant, never pays out/);
    expect(t).not.toMatch(/to Void|just market-retire/);
  });
});
