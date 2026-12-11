import { describe, expect, it } from "vitest";
import { questionText } from "verdict-off-chain";

import { questionIndex, sha256Hex } from "./questions";

const DOC = {
  title: "Will ADA/USD be at or above 0.1300 USD at 2026-12-31 00:00 UTC?",
  description: "Price: mean of the two sources' closes of the last 1-minute candle opening before the time.",
  sources: ["Kraken ADAUSD 1-minute OHLC", "Coinbase Exchange ADA-USD 1-minute candles"],
  voidRule: "Void if either source has no candle in the 10 minutes before the time, or the closes differ by more than 0.5%.",
};

describe("questionIndex", () => {
  it("indexes a plain question by the hash of its text", async () => {
    const idx = await questionIndex(["Will it rain?"]);
    expect(idx.get(await sha256Hex("Will it rain?"))?.title).toBe("Will it rain?");
  });

  it("indexes a document by the hash of its canonical JSON, not of its title", async () => {
    const idx = await questionIndex([DOC]);
    const byDoc = idx.get(await sha256Hex(questionText(DOC)));
    expect(byDoc).toEqual(DOC);
    expect(idx.get(await sha256Hex(DOC.title))).toBeUndefined();
  });

  it("does not match a document whose terms were changed after the market opened", async () => {
    const committed = await sha256Hex(questionText(DOC));
    const reworded = { ...DOC, voidRule: "Never void." };
    const idx = await questionIndex([reworded]);
    expect(idx.get(committed)).toBeUndefined();
  });

  it("keys the canonical JSON in a fixed order", () => {
    const shuffled = { voidRule: DOC.voidRule, sources: DOC.sources, title: DOC.title, description: DOC.description };
    expect(questionText(shuffled)).toBe(questionText(DOC));
    expect(questionText(DOC).startsWith('{"title":')).toBe(true);
  });

  it("skips malformed entries", async () => {
    const idx = await questionIndex([42, null, { description: "no title" }, "ok"]);
    expect([...idx.values()].map((d) => d.title)).toEqual(["ok"]);
  });
});
