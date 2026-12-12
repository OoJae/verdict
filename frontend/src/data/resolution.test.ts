import { message } from "@meshsdk/core";
import { evidenceLines } from "verdict-off-chain";
import { describe, expect, it } from "vitest";
import {
  checkResolution,
  cip20Lines,
  evidenceFromLines,
  krakenCovers,
  pickEvidence,
} from "./resolution";
import { disputeHistory, parseStage, resolutionTxs, stageEvidence } from "./stage";
import type { Evidence, Observation, Status } from "./types";

const MIN = 60_000;
const HOUR = 60 * MIN;
const OBS = Date.UTC(2026, 11, 11, 11, 49);
const MARKET = "a42638fd48ddd0a035b1b39572f8dd291cd8c46742104dc7ef00dfd6b5864034";
const QHASH = "81d921e8d15778ec725595c7fc1818ab08e097af0472af3f4e3cd7f4b3848410";
const TX = "dd385f10168457f0a4bff5682f5b3f13fabdb37f9c16abcab7ac06e81d480a41";

const lines = (outcome: "Yes" | "No" | "Void", observation: Observation, action = "propose") =>
  evidenceLines({
    action,
    outcome,
    marketId: MARKET,
    questionHash: QHASH,
    observation,
    terms: { threshold: "0.1248", observeAt: OBS },
  });

/** The `msg` lines Mesh's CIP-20 `message` part actually writes. */
function onChainLines(texts: string[]): string[] {
  const part = message({ text: texts }) as unknown as {
    value: { value: [unknown, { value: { value: string }[] }][] };
  };
  return part.value.value[0]![1].value.map((x) => x.value);
}

const evidence = (observation: Observation, outcome: "Yes" | "No" | "Void" = "Yes"): Evidence => ({
  action: "propose",
  outcome,
  marketId: MARKET,
  observation,
  source: "metadata",
  txHash: TX,
  threshold: "0.1248",
  observeAt: OBS,
});

const proposed = (outcome: "Yes" | "No" | "Void"): Status => ({ type: "Proposed", outcome, finalizeAfter: OBS + 30 * MIN });

describe("CIP-20 evidence", () => {
  it("is written by Mesh's message part unchanged: every line fits 64 bytes", () => {
    const texts = lines("Yes", { kraken: 0.125488, coinbase: 0.12546 });
    expect(onChainLines(texts)).toEqual(texts);
  });

  it("reads the evidence a proposal carries, as written and as read back from chain", () => {
    const texts = lines("Yes", { kraken: 0.125488, coinbase: 0.12546 });
    for (const l of [texts, onChainLines(texts)]) {
      expect(evidenceFromLines(l, TX)).toEqual({
        action: "propose",
        outcome: "Yes",
        marketId: MARKET,
        observation: { kraken: 0.125488, coinbase: 0.12546 },
        source: "metadata",
        txHash: TX,
        threshold: "0.1248",
        observeAt: OBS,
      });
    }
    const none = evidenceFromLines(lines("Void", { kraken: null, coinbase: 0.12546 }), null)!;
    expect(none.observation).toEqual({ kraken: null, coinbase: 0.12546 });
    expect(evidenceFromLines(["hello", "world"], TX)).toBeNull();
  });

  it("finds label 674 in the shapes providers serve", () => {
    const msg = ["verdict propose Yes"];
    expect(cip20Lines({ "674": { msg } })).toEqual(msg); // Koios tx_metadata `metadata`
    expect(cip20Lines([{ label: "674", json_metadata: { msg } }])).toEqual(msg); // Blockfrost
    expect(cip20Lines([{ label: "674", json_metadata: JSON.stringify({ msg }) }])).toEqual(msg);
    expect(cip20Lines({ "674": { msg: "one line" } })).toEqual(["one line"]);
    expect(cip20Lines({ "721": {} })).toBeNull();
    expect(cip20Lines(null)).toBeNull();
    expect(cip20Lines([])).toBeNull();
  });

  it("prefers the proposal's evidence, then other on-chain evidence, then the stage record", () => {
    const p = evidence({ kraken: 1, coinbase: 1 });
    const v = { ...p, action: "veto" };
    const s = { ...p, action: "stage", source: "stage" as const };
    expect(pickEvidence({ onChain: [v, p], stage: s })).toBe(p);
    expect(pickEvidence({ onChain: [v], stage: s })).toBe(v);
    expect(pickEvidence({ onChain: [], stage: s })).toBe(s);
    expect(pickEvidence({ onChain: [], stage: null })).toBeNull();
  });
});

describe("checkResolution", () => {
  const recent = OBS + 10 * MIN;
  const old = OBS + 13 * HOUR;
  const closes = { kraken: 0.125488, coinbase: 0.12546 };

  it("knows how far back Kraken serves 1-minute candles", () => {
    expect(krakenCovers(OBS, OBS + 11 * HOUR)).toBe(true);
    expect(krakenCovers(OBS, OBS + 12 * HOUR)).toBe(false);
  });

  it("matches when both closes give the proposed outcome", () => {
    const c = checkResolution({ threshold: "0.1248", observeAt: OBS, now: recent, fresh: closes, status: proposed("Yes"), evidence: evidence(closes) });
    expect(c.verdict).toBe("matches");
    expect(c.computed).toBe("Yes");
    expect(c.headline).toBe("Matches: the sources give Yes, and the resolver proposed Yes.");
    expect(c.sources.map((s) => s.status)).toEqual(["match", "match"]);
    expect(c.mean).toBeCloseTo(0.125474, 9);
  });

  it("differs when the sources give another outcome than the chain states", () => {
    const disputed: Status = { type: "Disputed", proposed: "Yes", decideBy: OBS + HOUR };
    const c = checkResolution({ threshold: "0.1258", observeAt: OBS, now: recent, fresh: closes, status: disputed, evidence: null });
    expect(c.verdict).toBe("differs");
    expect(c.headline).toBe("Differs: the sources give No, but the resolver proposed Yes.");
    expect(c.sources.map((s) => s.status)).toEqual(["unstated", "unstated"]);
    expect(c.notes[0]).toMatch(/guardian vetoed the proposal; it may still decide/);
  });

  it("compares with a guardian's decision over the proposal", () => {
    const c = checkResolution({ threshold: "0.1262", observeAt: OBS, now: recent, fresh: closes, status: { type: "Decided", outcome: "No" }, evidence: null });
    expect(c.verdict).toBe("matches");
    expect(c.headline).toBe("Matches: the sources give No, and the guardian decided No.");
  });

  it("flags stated closes that differ from the sources, even when the outcome matches", () => {
    const c = checkResolution({
      threshold: "0.1248",
      observeAt: OBS,
      now: recent,
      fresh: closes,
      status: proposed("Yes"),
      evidence: evidence({ kraken: 0.1301, coinbase: 0.12546 }),
    });
    expect(c.verdict).toBe("matches");
    expect(c.sources[0]!.status).toBe("differs");
    expect(c.notes).toContain("The evidence states Kraken 0.1301, but Kraken now gives 0.125488.");
  });

  it("never calls an expired Kraken history a contradiction: compares what can still be checked", () => {
    const fresh = { kraken: null, coinbase: 0.12546 };
    const c = checkResolution({ threshold: "0.1248", observeAt: OBS, now: old, fresh, status: proposed("Yes"), evidence: evidence(closes) });
    expect(c.verdict).toBe("partial");
    expect(c.computed).toBeNull(); // not "Void", although answer() would say Void for a missing close
    expect(c.headline).toBe("Can't fully re-check: Kraken history expired; Coinbase close matches the stated evidence.");
    expect(c.sources.map((s) => s.status)).toEqual(["expired", "match"]);
    expect(c.notes[0]).toMatch(/about the last 12 hours.*not a contradiction/);
    expect(c.notes).toContain(
      "With the stated Kraken close (0.125488) and the Coinbase close fetched now, the rule gives Yes, the outcome the resolver proposed.",
    );
  });

  it("with Kraken expired, says when the Coinbase close differs or there is nothing to compare it with", () => {
    const fresh = { kraken: null, coinbase: 0.12546 };
    const differs = checkResolution({
      threshold: "0.1248",
      observeAt: OBS,
      now: old,
      fresh,
      status: proposed("No"),
      evidence: evidence({ kraken: 0.1231, coinbase: 0.1232 }, "No"),
    });
    expect(differs.verdict).toBe("partial");
    expect(differs.headline).toBe("Can't fully re-check: Kraken history expired; Coinbase close differs from the stated evidence.");
    expect(differs.notes.some((n) => /rule gives Void, not the No the resolver proposed/.test(n))).toBe(true);

    const none = checkResolution({ threshold: "0.1248", observeAt: OBS, now: old, fresh, status: proposed("Yes"), evidence: null });
    expect(none.headline).toBe(
      "Can't fully re-check: Kraken history expired; there is no stated evidence to compare the Coinbase close with.",
    );
  });

  it("reports a recent missing close as missing, not expired", () => {
    const c = checkResolution({
      threshold: "0.1248",
      observeAt: OBS,
      now: recent,
      fresh: { kraken: null, coinbase: 0.12546 },
      status: proposed("Yes"),
      evidence: evidence(closes),
    });
    expect(c.verdict).toBe("partial");
    expect(c.headline).toBe("Can't fully re-check: Kraken returned no close for that minute; Coinbase close matches the stated evidence.");
    expect(c.sources[0]!.status).toBe("missing");
  });

  it("accepts a missing close the evidence also states as missing (the void rule applies)", () => {
    const c = checkResolution({
      threshold: "0.1248",
      observeAt: OBS,
      now: recent,
      fresh: { kraken: null, coinbase: 0.12546 },
      status: proposed("Void"),
      evidence: evidence({ kraken: null, coinbase: 0.12546 }, "Void"),
    });
    expect(c.verdict).toBe("matches");
    expect(c.computed).toBe("Void");
  });

  it("cannot re-check when neither source answers", () => {
    const c = checkResolution({ threshold: "0.1248", observeAt: OBS, now: old, fresh: { kraken: null, coinbase: null }, status: proposed("Yes"), evidence: null });
    expect(c.verdict).toBe("unavailable");
    expect(c.headline).toBe("Can't re-check: Kraken history expired and Coinbase returned no close.");
  });

  it("gives the answer when nothing was proposed", () => {
    const c = checkResolution({ threshold: "0.1300", observeAt: OBS, now: recent, fresh: closes, status: { type: "Open" }, evidence: null });
    expect(c.verdict).toBe("unproposed");
    expect(c.headline).toBe("The sources give No. Nothing has been proposed.");
  });

  it("explains a vetoed market that voided", () => {
    const disputed: Status = { type: "Disputed", proposed: "Yes", decideBy: OBS + HOUR };
    const c = checkResolution({ threshold: "0.1258", observeAt: OBS, now: OBS + 2 * HOUR, fresh: closes, status: disputed, evidence: null });
    expect(c.notes[0]).toMatch(/did not decide before decide_by, so the market resolved Void/);
  });

  it("says disputed and the arbiter, not vetoed and the guardian, on a market with open disputes", () => {
    const disputed: Status = { type: "Disputed", proposed: "Yes", decideBy: OBS + HOUR };
    const base = { threshold: "0.1258", observeAt: OBS, fresh: closes, evidence: null, disputes: true };
    const waiting = checkResolution({ ...base, now: recent, status: disputed });
    expect(waiting.notes[0]).toBe("The proposal was disputed; the arbiter may still decide the outcome before its deadline.");
    const late = checkResolution({ ...base, now: OBS + 2 * HOUR, status: disputed });
    expect(late.notes[0]).toBe("The proposal was disputed and the arbiter did not decide in time, so the market resolved Void: every token pays half a unit.");
    const decided = checkResolution({ ...base, now: recent, status: { type: "Decided", outcome: "No" } as Status });
    expect(decided.headline).toBe("Matches: the sources give No, and the arbiter decided No.");
    for (const c of [waiting, late, decided]) expect(`${c.headline} ${c.notes.join(" ")}`).not.toMatch(/guardian|veto/);
  });
});

describe("stage record", () => {
  it("reads what is there and tolerates a record still being written", () => {
    const raw = {
      network: "preprod",
      markets: [
        {
          label: "M-VOID",
          target: "void",
          txs: { create: "c1", propose: TX, veto: "(not recorded by this run)" },
          threshold: "0.1258",
          marketId: MARKET,
          questionHash: QHASH,
          timeline: { observeAt: "2026-12-11T11:49:00.000Z" },
          observation: { kraken: 0.125488, coinbase: 0.12546, outcome: "No" },
          proposed: "Yes",
        },
        { label: "M-OPEN", marketId: "f".repeat(64), txs: {} }, // just created: no observation yet
        { label: "broken", marketId: "not-hex" },
        "garbage",
      ],
    };
    const ms = parseStage(raw);
    expect(ms.map((m) => m.label)).toEqual(["M-VOID", "M-OPEN"]);
    const v = ms[0]!;
    expect(v.observeAt).toBe(OBS);
    expect(v.proposed).toBe("Yes");
    expect(v.decided).toBeNull();
    expect(resolutionTxs(v)).toEqual([TX]); // the unrecorded veto is not a hash
    expect(stageEvidence(v)).toMatchObject({ action: "stage", source: "stage", outcome: "No", observation: { kraken: 0.125488, coinbase: 0.12546 } });
    expect(stageEvidence(ms[1]!)).toBeNull();
    expect(parseStage(undefined)).toEqual([]);
    expect(parseStage({ markets: "x" })).toEqual([]);
  });

  it("reads a staged dispute's steps and bond from the dispute-demo record", () => {
    const tx = (c: string) => c.repeat(64);
    const [d1] = parseStage({
      markets: [
        {
          label: "D1 overturned",
          marketId: MARKET,
          proposed: "No",
          decided: "Yes",
          bond: "returned",
          txs: { create: tx("1"), propose: tx("2"), dispute: tx("3"), decide: tx("4"), settle: tx("5") },
        },
      ],
    });
    expect(d1!.bond).toBe("returned");
    expect(disputeHistory(d1!)).toEqual([
      { step: "Proposed No", tx: tx("2") },
      { step: "Disputed with a bond", tx: tx("3") },
      { step: "The arbiter decided Yes", tx: tx("4") },
      { step: "Bond settled", tx: tx("5") },
    ]);
    // A staged market with no dispute transaction has no dispute history.
    const [plain] = parseStage({ markets: [{ marketId: MARKET, txs: { propose: tx("2") } }] });
    expect(disputeHistory(plain!)).toEqual([]);
    expect(plain!.bond).toBeNull();
  });

  it("says ADA, as the rest of the app does, where the record says tADA", () => {
    const [d2] = parseStage({
      markets: [{ marketId: MARKET, bond: "forfeited: 48 tADA donated to the Cardano treasury, 2 tADA tip to the settler", txs: {} }],
    });
    expect(d2!.bond).toBe("forfeited: 48 ADA donated to the Cardano treasury, 2 ADA tip to the settler");
  });
});
