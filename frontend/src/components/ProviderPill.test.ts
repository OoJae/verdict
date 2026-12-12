// What the header pill and the question panel say in the demo, where nothing
// is read from the chain, and on markets with open disputes.

import { describe, expect, it } from "vitest";

import { pillText } from "./ProviderPill";
import { challengedNote, hashMatchText } from "./QuestionPanel";

describe("the provider pill", () => {
  it("says demo, with no status dot, when the page shows demo data", () => {
    const t = pillText("mock", "preprod", "Blockfrost", { ok: true, networkMagic: 1, message: "" });
    expect(t.main).toBe("demo");
    expect(`${t.main}${t.detail} ${t.label}`).not.toMatch(/preprod|Blockfrost/);
    expect(t.dot).toBe("");
  });

  it("names the network and the provider when the page reads the chain", () => {
    const t = pillText("chain", "preprod", "Blockfrost", { ok: true, networkMagic: 1, message: "" });
    expect(`${t.main}${t.detail}`).toBe("preprod · Blockfrost");
    expect(t.label).toBe("Chain provider: preprod, Blockfrost, reachable. Settings");
    expect(t.dot).toBe("ok");
  });
});

describe("the question panel's words", () => {
  it("does not call demo data on-chain", () => {
    expect(hashMatchText(true)).toBe("hash matches the market's question hash (demo data)");
    expect(hashMatchText(true)).not.toMatch(/on-chain/);
    expect(hashMatchText(false)).toBe("hash matches the on-chain question hash");
  });

  it("says disputed, not vetoed, on a market with open disputes", () => {
    expect(challengedNote(true)).toBe(" (disputed; the arbiter decides)");
    expect(challengedNote(false)).toBe(" (vetoed by the guardian)");
  });
});
