// The ADA/USD resolution rule, exactly as a question document states it.

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  adaUsdQuestion,
  adaUsdQuestions,
  adaUsdTerms,
  answer,
  CIP20_LINE_BYTES,
  coinbaseUrl,
  creationLines,
  evidenceLines,
  krakenCovers,
  krakenUrl,
  observe,
  parseEvidence,
  questionInLines,
  CHALLENGES,
  VOID_RULE,
} from "./resolution.js";
import { questionText } from "./question.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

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

  it("writes a second version that names open disputes, and reads the terms of both", () => {
    const t = Date.parse("2026-12-11T11:49:00Z");
    const veto = adaUsdQuestion("0.1248", t);
    const dispute = adaUsdQuestion("0.1248", t, "dispute");
    expect(veto.description).toMatch(/a 2-of-3 guardian may veto a wrong proposal/);
    expect(dispute.description).toMatch(/anyone may dispute a wrong proposal by locking a bond, and the arbiter decides\.$/);
    expect(dispute.description).not.toMatch(/veto/);
    // Only the last sentence differs, so the two hash differently.
    expect({ ...dispute, description: "" }).toEqual({ ...veto, description: "" });
    expect(sha256(questionText(dispute))).not.toBe(sha256(questionText(veto)));
    expect(adaUsdQuestions("0.1248", t)).toEqual([veto, dispute]);
    expect(adaUsdTerms(veto)).toEqual({ threshold: "0.1248", observeAt: t });
    expect(adaUsdTerms(dispute)).toEqual({ threshold: "0.1248", observeAt: t });
    // A mix of the two is neither.
    expect(adaUsdTerms({ ...dispute, description: dispute.description.replace("anyone may", "the guardian may") })).toBeNull();
  });

  it("still reads every ADA/USD question of the preprod markets, in the version each one hashed", () => {
    const listed = JSON.parse(readFileSync(new URL("../../../deployments/preprod.questions.json", import.meta.url), "utf-8")) as unknown[];
    const docs = listed.filter(
      (e): e is { title: string; description: string; sources: string[]; voidRule: string } =>
        typeof e === "object" && e !== null && /^Will ADA\/USD be at or above [0-9.]+ USD at /.test(String((e as { title?: unknown }).title)),
    );
    expect(docs.length).toBeGreaterThan(10);
    let original = 0;
    for (const d of docs) {
      const terms = adaUsdTerms(d);
      expect(terms, d.title).not.toBeNull();
      const text = questionText(d);
      // Markets opened before open disputes hashed the default (original) text; later ones the dispute version.
      const version = CHALLENGES.find((c) => questionText(adaUsdQuestion(terms!.threshold, terms!.observeAt, c)) === text);
      expect(version, d.title).toBeDefined();
      if (version === "veto") original++;
    }
    expect(original).toBeGreaterThan(10);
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
    expect(found).toEqual({ marketId, questionHash, questions: adaUsdQuestions("0.1240", t) });
    // One rebuilt text is exactly what the market hashed, trailing zeros included.
    expect(found.questions.filter((v) => sha256(questionText(v)) === questionHash)).toEqual([q]);
    // A market that hashed the second version is found the same way.
    const v2 = adaUsdQuestion("0.1240", t, "dispute");
    const v2Hash = sha256(questionText(v2));
    const v2Found = questionInLines(creationLines({ marketId, questionHash: v2Hash, terms }))!;
    expect(v2Found.questions.filter((v) => sha256(questionText(v)) === v2Hash)).toEqual([v2]);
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
    expect(questionInLines(evidence)).toEqual({ marketId, questionHash, questions: adaUsdQuestions("0.1240", t) });
    // Anything else, or a time between minutes, names no question.
    expect(questionInLines(["hello"])).toBeNull();
    expect(questionInLines(created.slice(0, 5))).toBeNull();
    const offMinute = creationLines({ marketId, questionHash, terms: { threshold: "0.1240", observeAt: t + 1000 } });
    expect(questionInLines(offMinute)).toBeNull();
  });
});

describe("reading the sources", () => {
  afterEach(() => vi.unstubAllGlobals());

  const at = Date.parse("2026-12-11T11:49:00Z");
  const obsS = at / 1000;
  /** Kraken and Coinbase as fetch sees them: each answers as `reply` says for its host. */
  function sources(reply: (host: "kraken" | "coinbase", init: RequestInit | undefined) => Promise<Response> | Response) {
    const inits: (RequestInit | undefined)[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      inits.push(init);
      return reply(url.includes("kraken") ? "kraken" : "coinbase", init);
    });
    return inits;
  }
  const krakenRows = (rows: unknown[]) => Response.json({ error: [], result: { ADAUSD: rows, last: obsS } });
  const coinbaseRow = Response.json([[obsS - 60, 0.13, 0.13, 0.13, 0.13, 1]]);

  it("gives every request a timeout", async () => {
    const inits = sources((host) => (host === "kraken" ? krakenRows([[obsS - 60, "0.13", "0.13", "0.13", "0.13", "0.13", "1", 1]]) : coinbaseRow.clone()));
    expect(await observe(at)).toEqual({ kraken: 0.13, coinbase: 0.13 });
    expect(inits).toHaveLength(2);
    for (const i of inits) expect(i?.signal).toBeInstanceOf(AbortSignal);
  });

  it("reports a refusal, an HTTP error or a timeout as an error, not as a missing candle", async () => {
    // Kraken rate-limits with HTTP 200 and an error list.
    sources((host) => (host === "kraken" ? Response.json({ error: ["EGeneral:Too many requests"], result: {} }) : new Response("busy", { status: 503 })));
    expect(await observe(at)).toEqual({
      kraken: null,
      coinbase: null,
      errors: { kraken: "EGeneral:Too many requests", coinbase: "HTTP 503" },
    });
    // A source that never answers gives up after the timeout.
    sources((host, init) =>
      host === "kraken"
        ? new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)))
        : coinbaseRow.clone(),
    );
    const slow = await observe(at, { timeoutMs: 50 });
    expect(slow.kraken).toBeNull();
    expect(slow.coinbase).toBe(0.13);
    expect(slow.errors?.kraken).toMatch(/timeout|abort/i);
  });

  it("reads a source that answers without a candle in the window as null, with no error", async () => {
    sources((host) => (host === "kraken" ? krakenRows([[obsS - 3600, "0.13", "0.13", "0.13", "0.13", "0.13", "1", 1]]) : Response.json([])));
    expect(await observe(at)).toEqual({ kraken: null, coinbase: null });
  });

  it("knows when Kraken's 12 hours of 1-minute candles no longer cover an observation", () => {
    expect(krakenCovers(at, at + 11 * 3_600_000)).toBe(true);
    expect(krakenCovers(at, at + 12 * 3_600_000)).toBe(false);
  });
});
