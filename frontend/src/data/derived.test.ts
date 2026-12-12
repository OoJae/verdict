// Derived markets in the browser: the formula from the creation's message,
// checked against the market's resolver, and each leg's state.

import { comboFormula, formulaLines, givenFormula, rangeFormula } from "verdict-off-chain";
import { describe, expect, it } from "vitest";
import { derivedLabel, derivedView, formulaHash, formulaOf, type LegMarket, legResultAt, legsOf, parseDerivedRecord } from "./derived";
import type { Resolver } from "./types";

const h28 = (c: string) => c.repeat(56);
const h32 = (c: string) => c.repeat(64);
const POLICY = h28("5");
const [A, B, C] = [h32("a"), h32("b"), h32("c")];
const MARKET = h32("d");

const script = (hash: string): Resolver => ({ type: "Single", credential: { type: "Script", hash } });
const open = (timeout = 10_000): LegMarket => ({ status: { type: "Open" }, resolutionTimeout: timeout });
const proposed = (outcome: "Yes" | "No" | "Void", finalizeAfter: number): LegMarket => ({ status: { type: "Proposed", outcome, finalizeAfter }, resolutionTimeout: 10_000 });
const decided = (outcome: "Yes" | "No" | "Void"): LegMarket => ({ status: { type: "Decided", outcome }, resolutionTimeout: 10_000 });

describe("derived markets", () => {
  it("keeps the formula a creation states only when it hashes to the market's resolver", () => {
    const f = rangeFormula(A, B);
    const hash = formulaHash(f, POLICY);
    expect(hash).toMatch(/^[0-9a-f]{56}$/);
    const lines = formulaLines(MARKET, f);
    expect(formulaOf(lines, MARKET, script(hash), POLICY)).toEqual(f);
    // Another formula's instance, another market, a key resolver, another deployment, no message.
    expect(formulaOf(lines, MARKET, script(formulaHash(givenFormula(A, B), POLICY)), POLICY)).toBeNull();
    expect(formulaOf(lines, h32("e"), script(hash), POLICY)).toBeNull();
    expect(formulaOf(lines, MARKET, { type: "Single", credential: { type: "VerificationKey", hash } }, POLICY)).toBeNull();
    expect(formulaOf(lines, MARKET, script(hash), h28("6"))).toBeNull();
    expect(formulaOf(null, MARKET, script(hash), POLICY)).toBeNull();
    expect(formulaOf(["verdict create", "market", MARKET], MARKET, script(hash), POLICY)).toBeNull();
  });

  it("reads a leg's result as the chain does", () => {
    expect(legResultAt(open(1_000), 1_000)).toBeNull();
    expect(legResultAt(open(1_000), 1_001)).toBe("Void");
    expect(legResultAt(proposed("Yes", 500), 499)).toBeNull();
    expect(legResultAt(proposed("Yes", 500), 500)).toBe("Yes");
    expect(legResultAt({ status: { type: "Disputed", proposed: "Yes", decideBy: 700 }, resolutionTimeout: 10_000 }, 700)).toBe("Void");
    expect(legResultAt(decided("No"), 0)).toBe("No");
  });

  it("shows each leg's state and the outcome a combo gives", () => {
    const f = comboFormula([{ marketId: A, side: "Yes" }, { marketId: B, side: "No" }, { marketId: C, side: "Yes" }]);
    const now = 5_000;
    const pending = derivedView(f, new Map([[A, decided("Yes")], [B, proposed("No", 9_000)], [C, open()]]), now);
    expect(pending.kind).toBe("combo");
    expect(pending.outcome).toBeNull();
    expect(pending.legs.map((l) => [l.state, l.result])).toEqual([["final", "Yes"], ["pending", null], ["pending", null]]);
    // One leg on the other side decides it, whatever the others become.
    const no = derivedView(f, new Map([[A, decided("No")], [B, open()]]), now);
    expect(no.outcome).toBe("No");
    expect(no.legs[2]).toMatchObject({ state: "missing", result: null });
    const yes = derivedView(f, new Map([[A, decided("Yes")], [B, proposed("No", 1_000)], [C, decided("Yes")]]), now);
    expect(yes.outcome).toBe("Yes");
    const timedOut = derivedView(f, new Map([[A, decided("Yes")], [B, decided("No")], [C, open(1_000)]]), now);
    expect(timedOut.legs[2]).toMatchObject({ state: "timed out", result: "Void" });
    expect(timedOut.outcome).toBe("Void");
  });

  it("shows a conditional: Void when the condition fails, else its market's outcome", () => {
    const f = givenFormula(A, B);
    const v = derivedView(f, new Map([[A, decided("Yes")], [B, open()]]), 0);
    expect(v.kind).toBe("conditional");
    expect(v.legs.map((l) => [l.role, l.side])).toEqual([["condition", "Yes"], ["market", null]]);
    expect(v.outcome).toBeNull();
    expect(derivedView(f, new Map([[A, decided("Yes")], [B, decided("No")]]), 0).outcome).toBe("No");
    expect(derivedView(f, new Map([[A, decided("No")]]), 0).outcome).toBe("Void");
  });

  it("reads the derived record leniently: only well-formed formulas, each to be checked against its market's resolver", () => {
    const combo = comboFormula([{ marketId: A, side: "Yes" }, { marketId: B, side: "No" }]);
    const given = givenFormula(A, B, "No");
    const entry = (marketId: string, formula: unknown) => ({ marketId, formula, hash: "ignored", txs: { create: h32("1") } });
    const raw = {
      network: "preprod",
      markets: [
        entry(MARKET, combo),
        entry(h32("e"), given),
        entry(h32("f"), { kind: "allOf", legs: [] }), // DV4: an empty combo
        entry(h32("f"), { kind: "allOf", legs: [{ marketId: A, side: "Void" }] }),
        entry(h32("f"), { kind: "given", condition: { marketId: A, side: "Yes" }, market: A }), // named twice
        entry("not hex", combo),
        { marketId: h32("f") },
        "junk",
      ],
    };
    expect(parseDerivedRecord(raw)).toEqual([
      { marketId: MARKET, formula: combo },
      { marketId: h32("e"), formula: given },
    ]);
    expect(parseDerivedRecord(null)).toEqual([]);
    expect(parseDerivedRecord({ markets: "x" })).toEqual([]);
  });

  it("labels the resolver and lists the legs found, in the formula's order", () => {
    expect(derivedLabel(comboFormula([{ marketId: A, side: "Yes" }]))).toBe("other markets: a combo of 1 leg");
    expect(derivedLabel(rangeFormula(A, B))).toBe("other markets: a combo of 2 legs");
    expect(derivedLabel(givenFormula(A, B))).toBe("other markets: a conditional");
    const m = (marketId: string, cutoff: number) => ({ marketId, cutoff, resolutionTimeout: cutoff + 1, status: { type: "Open" as const }, questionHash: h32("9") });
    const legs = legsOf(givenFormula(B, A), [m(A, 10), m(C, 30), m(B, 20)], (h) => (h === h32("9") ? "Q?" : null));
    expect(legs).toEqual([
      { marketId: B, cutoff: 20, resolutionTimeout: 21, status: { type: "Open" }, title: "Q?" },
      { marketId: A, cutoff: 10, resolutionTimeout: 11, status: { type: "Open" }, title: "Q?" },
    ]);
    // A leg not among the markets is left out.
    expect(legsOf(comboFormula([{ marketId: A, side: "Yes" }, { marketId: h32("e"), side: "Yes" }]), [m(A, 10)], () => null).map((l) => l.marketId)).toEqual([A]);
  });
});
