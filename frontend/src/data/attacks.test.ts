// The attack report as the Attacks page reads it, from the shipped files.

import { describe, expect, it } from "vitest";
import { parseRoute } from "../lib/router";
import { parseAttackReport, readTitle, ruleId } from "./attacks";

const shipped = import.meta.glob<unknown>("../../../reports/attacks/*.json", { eager: true, import: "default" });

describe("attack report", () => {
  const r = parseAttackReport(shipped);

  it("reads every shipped suite, every rejection names its script", () => {
    expect(r.suites).toEqual(["must-reject", "lifecycle", "dao", "attestor", "dispute", "when_verdict"]);
    expect(r.rejections.length).toBeGreaterThanOrEqual(33);
    for (const x of r.rejections) {
      expect(x.attack).toMatch(/^[A-Z0-9]/);
      expect(x.rejectedBy.length).toBeGreaterThan(0);
      for (const s of x.rejectedBy) expect(s).toMatch(/ · (spend|mint|withdraw|publish)/);
    }
  });

  it("keeps each rejection's own rule and case id", () => {
    const a9 = r.rejections.find((x) => x.id === "A9")!;
    expect(a9).toMatchObject({ rules: ["K2"], rejectedBy: ["pool · withdraw (accountant)"], attack: "Minting 10 YES with 9 NO" });
    const ba1 = r.rejections.find((x) => x.rules.includes("BA1"))!;
    expect(ba1).toMatchObject({ suite: "attestor", attack: "One attestation proposes two markets", rejectedBy: ["bls_attestor · withdraw"] });
    const stand = r.rejections.find((x) => x.rules.includes("DG3"))!;
    expect(stand).toMatchObject({ suite: "dispute", rejectedBy: ["dispute · withdraw"] });
    const sweeps = r.rejections.filter((x) => x.id === "A15");
    expect(sweeps.length).toBe(4);
    expect(new Set(sweeps.map((x) => x.attack)).size).toBe(4);
  });

  it("lists every validator's tests from aiken check, all passing", () => {
    expect(r.modules.map((m) => m.validator).sort()).toEqual(["bls_attestor", "dispute", "order", "outcome", "pool", "resolve_effect", "settings", "when_verdict"]);
    const total = r.modules.reduce((n, m) => n + m.tests.length, 0);
    expect(total).toBeGreaterThanOrEqual(261);
    for (const m of r.modules) {
      expect(m.passed).toBe(m.tests.length);
      expect(m.accepts + m.rejects + m.both).toBe(m.tests.length);
      expect(m.rejects).toBeGreaterThan(m.accepts);
    }
    const order = r.modules.find((m) => m.validator === "order")!;
    expect(order.tests.some((t) => t.property)).toBe(true);
    expect([order.rejects, order.accepts, order.both]).toEqual([26, 15, 1]);
    // A rejection named without "rejected" is still read as one (from the source, not the title).
    expect(order.tests.find((t) => t.title === "fill_missing_continuation")!.expects).toBe("reject");
    expect(order.tests.find((t) => t.title === "a31_two_fills_one_continuation")!.expects).toBe("both");
  });

  it("reads test titles and rule ids", () => {
    expect(readTitle("ba2_two_of_five_partials_rejected")).toEqual({ rule: "BA2", text: "Two of five partials rejected" });
    expect(readTitle("k1_mint_fresh_pool")).toEqual({ rule: "K1", text: "Mint fresh pool" });
    expect(readTitle("create_market")).toEqual({ text: "Create market" });
    expect(ruleId("re2b")).toBe("RE2b");
    expect(ruleId("a31c")).toBe("A31c");
  });

  it("ignores files of another shape and an empty build", () => {
    expect(parseAttackReport({ a: { nope: 1 }, b: null })).toEqual({ rejections: [], modules: [], suites: [] });
  });

  it("routes #/attacks", () => {
    expect(parseRoute("#/attacks")).toEqual({ page: "attacks" });
  });
});
