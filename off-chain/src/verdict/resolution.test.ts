// The ADA/USD resolution rule, exactly as a question document states it.

import { describe, expect, it } from "vitest";

import {
  adaUsdQuestion,
  adaUsdTerms,
  answer,
  CIP20_LINE_BYTES,
  coinbaseUrl,
  creationLines,
  evidenceLines,
  krakenUrl,
  parseEvidence,
  questionInLines,
  VOID_RULE,
} from "./resolution.js";
import { questionText } from "./question.js";
import { createHash } from "node:crypto";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

describe("ADA/USD answer", () => {
  it("compares the mean of both closes with the threshold, inclusive", () => {
    expect(answer({ kraken: 0.1248, coinbase: 0.1248 }, "0.1248")).toBe("Yes");
    expect(answer({ kraken: 0.1247, coinbase: 0.1249 }, "0.1248")).toBe("Yes");
    expect(answer({ kraken: 0.1247, coinbase: 0.12489999 }, "0.1248")).toBe("No");
    expect(answer({ kraken: 0.13, coinbase: 0.1301 }, "0.1250")).toBe("Yes");
    expect(answer({ kraken: 0.12, coinbase: 0.1201 }, "0.1250")).toBe("No");
  });

  it("is Void when a close is missing or the closes differ by more than 0.5% of the lower", () => {
    expect(answer({ kraken: null, coinbase: 0.13 }, "0.1")).toBe("Void");
    expect(answer({ kraken: 0.13, coinbase: null }, "0.1")).toBe("Void");
    expect(answer({ kraken: 0, coinbase: 0.13 }, "0.1")).toBe("Void");
    // Exactly 0.5% apart is not Void; a hair more is.
    expect(answer({ kraken: 1, coinbase: 1.005 }, "1")).toBe("Yes");
    expect(answer({ kraken: 1.005, coinbase: 1 }, "1")).toBe("Yes");
    expect(answer({ kraken: 1, coinbase: 1.0050001 }, "1")).toBe("Void");
  });

  it("asks each source for the ten minutes before the observation", () => {
    const obsS = Date.parse("2026-12-11T11:49:00Z") / 1000;
    expect(krakenUrl(obsS)).toBe(`https://api.kraken.com/0/public/OHLC?pair=ADAUSD&interval=1&since=${obsS - 660}`);
    expect(coinbaseUrl(obsS)).toBe(
      "https://api.exchange.coinbase.com/products/ADA-USD/candles?granularity=60&start=2026-12-11T11:38:00.000Z&end=2026-12-11T11:49:00.000Z",
    );
  });
});

describe("question terms and evidence", () => {
  it("reads terms only from the exact document adaUsdQuestion writes, with at most 12 decimals", () => {
    const t = Date.parse("2026-12-11T11:49:00Z");
    const q = adaUsdQuestion("0.1248", t);
    // Same title and void rule, other rules: not the ADA/USD question.
    expect(adaUsdTerms({ ...q, description: q.description.replace("at or above", "below") })).toBeNull();
    expect(adaUsdTerms({ ...q, sources: [q.sources[1]!] })).toBeNull();
    expect(adaUsdTerms({ ...q, sources: [...q.sources, "my own feed"] })).toBeNull();
    // `answer` compares in 10^-12 units, so a finer threshold would be truncated.
    expect(adaUsdTerms(adaUsdQuestion("0.124800000001", t))).toEqual({ threshold: "0.124800000001", observeAt: t });
    expect(adaUsdTerms(adaUsdQuestion("0.1248000000001", t))).toBeNull();
  });

  it("round-trips a question's terms and a proposal's evidence", () => {
    const t = Date.parse("2026-12-11T11:49:00Z");
    const q = adaUsdQuestion("0.1248", t);
    expect(q.voidRule).toBe(VOID_RULE);
    const terms = adaUsdTerms(q)!;
    expect(terms).toEqual({ threshold: "0.1248", observeAt: t });
    const lines = evidenceLines({
      action: "propose",
      outcome: "Yes",
      marketId: "a4".repeat(32),
      questionHash: "81".repeat(32),
      observation: { kraken: 0.12491, coinbase: null },
      terms,
    });
    expect(parseEvidence(lines)).toEqual({
      action: "propose",
      outcome: "Yes",
      marketId: "a4".repeat(32),
      questionHash: "81".repeat(32),
      observation: { kraken: 0.12491, coinbase: null },
      threshold: "0.1248",
      observeAt: t,
    });
    expect(parseEvidence(["hello"])).toBeNull();
    // Every line fits a CIP-20 message line, so no wallet or builder splits it.
    for (const l of lines) expect(new TextEncoder().encode(l).length).toBeLessThanOrEqual(CIP20_LINE_BYTES);
    const worst = evidenceLines({
      action: "decide",
      outcome: "Void",
      marketId: "f".repeat(64),
      questionHash: "e".repeat(64),
      observation: { kraken: 0.123456789012345, coinbase: 123456.123456789 },
      terms: { threshold: "123456.123456", observeAt: Date.parse("2099-12-31T23:59:00Z") },
    });
    for (const l of worst) expect(new TextEncoder().encode(l).length).toBeLessThanOrEqual(CIP20_LINE_BYTES);
  });

  it("rebuilds a market's question from its creation message or its evidence", () => {
    const t = Date.parse("2026-12-11T18:30:00Z");
    const q = adaUsdQuestion("0.1240", t);
    const questionHash = sha256(questionText(q));
    const marketId = "c3".repeat(32);
    const terms = { threshold: "0.1240", observeAt: t };
    const created = creationLines({ marketId, questionHash, terms });
    for (const l of created) expect(new TextEncoder().encode(l).length).toBeLessThanOrEqual(CIP20_LINE_BYTES);
    const found = questionInLines(created)!;
    expect(found).toEqual({ marketId, questionHash, question: q });
    // The rebuilt text is exactly what the market hashed, trailing zeros included.
    expect(sha256(questionText(found.question))).toBe(questionHash);
    // A creation message is not resolution evidence.
    expect(parseEvidence(created)).toBeNull();
    // Proposal evidence names the same terms.
    const evidence = evidenceLines({
      action: "propose",
      outcome: "No",
      marketId,
      questionHash,
      observation: { kraken: 0.1231, coinbase: 0.1232 },
      terms,
    });
    expect(questionInLines(evidence)).toEqual({ marketId, questionHash, question: q });
    // Anything else, or a time between minutes, names no question.
    expect(questionInLines(["hello"])).toBeNull();
    expect(questionInLines(created.slice(0, 5))).toBeNull();
    const offMinute = creationLines({ marketId, questionHash, terms: { threshold: "0.1240", observeAt: t + 1000 } });
    expect(questionInLines(offMinute)).toBeNull();
  });
});
