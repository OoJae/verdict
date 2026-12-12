// The attack report as the Attacks page reads it, from the shipped files.

import { describe, expect, it } from "vitest";
import { parseRoute } from "../lib/router";
import { parseAttackReport, readTitle, ruleId } from "./attacks";
import spec from "../../../spec/verdict.md?raw";

const shipped = import.meta.glob<unknown>("../../../reports/attacks/*.json", { eager: true, import: "default" });
// Test names the report does not carry: the kernel properties, and end-to-end cases with no rejection.
const kernelTests = import.meta.glob<string>("../../../on-chain/lib/verdict/*.ak", { eager: true, query: "?raw", import: "default" });
const offChainTests = import.meta.glob<string>("../../../off-chain/src/**/*.test.ts", { eager: true, query: "?raw", import: "default" });

describe("attack report", () => {
  const r = parseAttackReport(shipped);

  it("reads every shipped suite, every rejection names its script", () => {
    expect(r.suites).toEqual(["must-reject", "lifecycle", "dao", "attestor", "dispute", "when_verdict", "derived", "events", "combo", "practice", "curve", "wrapped_ada", "collect", "intent", "tape", "protect"]);
    expect(r.rejections.length).toBeGreaterThanOrEqual(33);
    for (const x of r.rejections) {
      expect(x.attack).toMatch(/^[A-Z0-9]/);
      expect(x.rejectedBy.length).toBeGreaterThan(0);
      // A script and its purpose, (practice mode's phase-1 rows) the ledger rule, or an SDK check that refused before signing or on reading.
      for (const s of x.rejectedBy) expect(s).toMatch(/ · (spend|mint|withdraw|publish|before signing|on reading)|^ledger · [A-Za-z]+$/);
    }
  });

  it("reads practice mode's rows: ledger rules and scripts, on the practice ledger", () => {
    const practice = r.rejections.filter((x) => x.suite === "practice");
    expect(practice.map((x) => x.rules[0]).sort()).toEqual(["PM1", "PM2", "PM3", "PM3", "PM4", "PM4"]);
    // Ledger rules by the names a node gives them.
    expect(practice.find((x) => x.rules.includes("PM1"))!.rejectedBy).toEqual(["ledger · MissingVKeyWitnessesUTXOW"]);
    expect(practice.find((x) => x.rules.includes("PM2"))!.rejectedBy).toEqual(["ledger · BadInputsUTxO"]);
    expect(practice.filter((x) => x.rules.includes("PM3")).map((x) => x.rejectedBy[0]).sort()).toEqual(["ledger · OutsideForecast", "ledger · OutsideValidityIntervalUTxO"]);
    for (const x of practice.filter((y) => y.rules.includes("PM4"))) expect(x).toMatchObject({ rules: ["PM4", "K2"], rejectedBy: ["pool · withdraw (accountant)"] });
  });

  it("keeps each rejection's own rule and case id", () => {
    const a9 = r.rejections.find((x) => x.id === "A9")!;
    expect(a9).toMatchObject({ rules: ["K2"], rejectedBy: ["pool · withdraw (accountant)"], attack: "Minting 10 YES with 9 NO" });
    const ba1 = r.rejections.find((x) => x.rules.includes("BA1"))!;
    expect(ba1).toMatchObject({ suite: "attestor", attack: "One attestation proposes two markets", rejectedBy: ["bls_attestor · withdraw"] });
    const stand = r.rejections.find((x) => x.rules.includes("DG3"))!;
    expect(stand).toMatchObject({ suite: "dispute", rejectedBy: ["dispute · withdraw"] });
    const overpaid = r.rejections.filter((x) => x.id === "A70");
    expect(overpaid.length).toBe(4);
    expect(overpaid.every((x) => x.suite === "events" && x.rejectedBy.join() === "event · spend")).toBe(true);
    const drain = r.rejections.find((x) => x.id === "A95")!;
    expect(drain).toMatchObject({ suite: "curve", rules: ["CV5"], rejectedBy: ["curve · spend"] });
    const unbacked = r.rejections.find((x) => x.id === "A101")!;
    expect(unbacked).toMatchObject({ suite: "wrapped_ada", rules: ["WA2"], rejectedBy: ["wrapped_ada · mint"] });
    const early = r.rejections.find((x) => x.id === "A107")!;
    expect(early).toMatchObject({ suite: "collect", rules: ["K9"], rejectedBy: ["pool · withdraw (accountant)"] });
    const sweeps = r.rejections.filter((x) => x.id === "A15");
    expect(sweeps.length).toBe(4);
    expect(new Set(sweeps.map((x) => x.attack)).size).toBe(4);
  });

  it("lists every validator's tests from aiken check, all passing", () => {
    expect(r.modules.map((m) => m.validator).sort()).toEqual(["bls_attestor", "combo", "curve", "derived", "dispute", "event", "order", "outcome", "pool", "resolve_effect", "settings", "when_verdict", "wrapped_ada"]);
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

  describe("the spec defines every id the tests and the report cite", () => {
    const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Defined: in bold where the spec states it, or as the label cell that opens a table row.
    const defined = (id: string) => new RegExp(`\\*\\*${esc(id)}(\\*\\*|[ .:,])|^\\| ${esc(id)} `, "m").test(spec);
    // A Rule cell lists ids and ranges such as CF2–CF11.
    const ids = (cell: string) =>
      cell.split(",").flatMap((part) => {
        const m = /^([A-Z]+)(\d+)–\1(\d+)$/.exec(part.trim());
        if (!m) return [part.trim()];
        return Array.from({ length: Number(m[3]) - Number(m[2]) + 1 }, (_, i) => `${m[1]}${Number(m[2]) + i}`);
      });

    it("every rejection names a rule, and every case id and rule is defined", () => {
      const cited = new Set<string>();
      for (const x of r.rejections) {
        expect(x.rules.length, x.attack).toBeGreaterThan(0);
        if (x.id) cited.add(x.id);
        for (const rule of x.rules) cited.add(rule);
      }
      for (const m of r.modules) for (const t of m.tests) if (t.rule) cited.add(t.rule);
      for (const src of Object.values(kernelTests)) for (const m of src.matchAll(/^test ([a-z]{1,3}\d+[a-z]?)_/gm)) cited.add(ruleId(m[1]!));
      for (const src of Object.values(offChainTests)) for (const m of src.matchAll(/\bit\("(A\d+[a-z]?)\b/g)) cited.add(m[1]!);
      // Each source was read: a report rule, a validator test, a kernel property, an end-to-end name.
      for (const id of ["K15", "A16", "P13", "A31b"]) expect(cited).toContain(id);
      expect(cited.size).toBeGreaterThanOrEqual(120);
      expect([...cited].filter((id) => !defined(id)).sort()).toEqual([]);
    });

    it("every rule Appendix A cites is defined", () => {
      const appendix = spec.slice(spec.indexOf("## Appendix A"));
      const rows = [...appendix.matchAll(/^\| ([AP]\d+[a-z]?) \| .* \| ([^|]+) \|$/gm)];
      expect(rows.length).toBeGreaterThanOrEqual(50);
      const rules = rows.flatMap((m) => ids(m[2]!));
      expect(rules.filter((id) => !defined(id))).toEqual([]);
    });
  });

  it("routes #/attacks", () => {
    expect(parseRoute("#/attacks")).toEqual({ page: "attacks" });
  });
});
