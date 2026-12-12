// The solvency proof as the app reads it, from the shipped formal/ files.

import { describe, expect, it } from "vitest";
import { parseProof, parseQuery } from "./proof";
import spec from "../../../spec/verdict.md?raw";

const files = import.meta.glob<string>("../../../formal/queries/*.smt2", { eager: true, query: "?raw", import: "default" });
const controlsFile = import.meta.glob<unknown>("../../../formal/controls.json", { eager: true, import: "default" });
const proof = parseProof(files, Object.values(controlsFile)[0]);

/** Ids in a table's label cell: "P4, P7", "U1", or a range such as "I1.0–I1.6". */
function ids(cell: string): string[] {
  return cell.split(",").flatMap((part) => {
    const m = /^([A-Z]+\d*\.?)(\d+)–\1(\d+)$/.exec(part.trim());
    if (!m) return [part.trim()];
    return Array.from({ length: Number(m[3]) - Number(m[2]) + 1 }, (_, i) => `${m[1]}${Number(m[2]) + i}`);
  });
}

describe("solvency proof", () => {
  it("reads every query and every control", () => {
    expect(proof.theorems.map((q) => q.id)).toEqual([
      "I1.0", "I1.1", "I1.2", "I1.3", "I1.4", "I1.5", "I1.6", "I4.1", "I6.1", "I6.2", "I6.3", "I7.1", "I7.2", "I7.3",
      "I12.1", "L1", "P4", "P7", "P8", "P12", "T1", "U1", "U2", "U3",
    ]);
    expect(proof.witnesses.map((q) => q.id)).toEqual(["N1", "N2"]);
    expect(proof.witnesses.flatMap((q) => q.expect).length).toBe(14);
    expect(proof.controls.length).toBe(22);
    expect(proof.controls[0]).toMatchObject({ id: "X1", refutes: ["I1.6"] });
    // The pool output's datum check (AC3, attack A69) is one the solvency step rests on.
    expect(proof.controls.find((c) => c.id === "X20")).toMatchObject({ mirrors: "pool.ak:206, 52", refutes: ["I1.6", "I4.1"] });
    for (const q of [...proof.theorems, ...proof.witnesses]) {
      expect(q.claim.length, q.id).toBeGreaterThan(20);
      expect(q.mirrors.length, q.id).toBeGreaterThan(0);
    }
  });

  it("every control refutes theorems that exist", () => {
    const theorems = new Set(proof.theorems.map((q) => q.id));
    for (const c of proof.controls) {
      expect(c.refutes.length, c.id).toBeGreaterThan(0);
      for (const id of c.refutes) expect(theorems.has(id), `${c.id} refutes ${id}`).toBe(true);
    }
  });

  it("the spec's §9 names exactly the queries and controls in formal/", () => {
    const start = spec.indexOf("## 9. Solvency as a theorem");
    const section = spec.slice(start, spec.indexOf("\n## ", start + 1));
    const cells = [...section.matchAll(/^\| ([A-Z][^|]*?) \| /gm)].map((m) => m[1]!).filter((c) => c !== "Id");
    const named = new Set([...cells.flatMap(ids), ...[...section.matchAll(/\*\*(N\d+)\*\*/g)].map((m) => m[1]!)]);
    const shipped = new Set([...proof.theorems, ...proof.witnesses, ...proof.controls].map((x) => x.id));
    expect([...named].sort()).toEqual([...shipped].sort());
    for (const c of proof.controls) {
      const row = new RegExp(`^\\| ${c.id} \\| [^|]+ \\| ([^|]+) \\|$`, "m").exec(section);
      expect(row?.[1]?.split(",").map((s) => s.trim()), c.id).toEqual(c.refutes);
    }
  });

  it("reads a query's header, and nothing else", () => {
    const q = parseQuery("w.smt2", "; id: N9\n; expect: sat unsat\n; claim: Something can happen.\n; mirrors: spec §1; pool.ak:1\n(check-sat)");
    expect(q).toEqual({ id: "N9", file: "w.smt2", kind: "witness", expect: ["sat", "unsat"], claim: "Something can happen.", mirrors: ["spec §1", "pool.ak:1"] });
    expect(parseQuery("x.smt2", "(check-sat)")).toBeNull();
    expect(parseQuery("x.smt2", "; id: Q\n; expect: maybe\n; claim: c")).toBeNull();
    expect(parseProof({}, { not: "a list" })).toEqual({ theorems: [], witnesses: [], controls: [] });
  });
});
