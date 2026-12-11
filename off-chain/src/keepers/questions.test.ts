// A keeper finds the question of a market created elsewhere from the
// market transaction's CIP-20 message, and only when the market committed to it.

import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { adaUsdQuestion, creationLines, type MarketUtxo, type QuestionDoc, questionText } from "../verdict/index.js";
import { withChainQuestions } from "./questions.js";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const t = Date.parse("2026-12-11T18:30:00Z");
const q = adaUsdQuestion("0.1240", t);
const hash = sha256(questionText(q));

function market(marketId: string, questionHash: string, txHash: string): MarketUtxo {
  return {
    utxo: { input: { txHash, outputIndex: 0 }, output: { address: "", amount: [] } },
    datum: { marketId, questionHash } as MarketUtxo["datum"],
  };
}

describe("questions from the chain", () => {
  it("adds a question that the market's transaction names and its hash confirms", async () => {
    const id = "aa".repeat(32);
    const msgs: Record<string, string[]> = {
      ["01".repeat(32)]: creationLines({ marketId: id, questionHash: hash, terms: { threshold: "0.1240", observeAt: t } }),
    };
    const out = await withChainQuestions([market(id, hash, "01".repeat(32))], new Map(), async (h) => msgs[h] ?? null);
    expect(out.get(hash)).toEqual(q);
  });

  it("ignores a message about another market, or whose terms the market did not commit to", async () => {
    const id = "aa".repeat(32);
    const other = creationLines({ marketId: "bb".repeat(32), questionHash: hash, terms: { threshold: "0.1240", observeAt: t } });
    // The same terms written differently (0.124) are another question text, so another hash.
    const reworded = creationLines({ marketId: id, questionHash: hash, terms: { threshold: "0.124", observeAt: t } });
    for (const lines of [other, reworded]) {
      const out = await withChainQuestions([market(id, hash, "02".repeat(32))], new Map(), async () => lines);
      expect(out.size).toBe(0);
    }
  });

  it("keeps the listed questions and does not read the chain for them", async () => {
    const listed = new Map<string, QuestionDoc>([[hash, q]]);
    let reads = 0;
    const out = await withChainQuestions([market("aa".repeat(32), hash, "03".repeat(32))], listed, async () => {
      reads++;
      return null;
    });
    expect(out.get(hash)).toEqual(q);
    expect(reads).toBe(0);
  });
});
