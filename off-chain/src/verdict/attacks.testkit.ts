// Records every rejection the end-to-end suites assert, for the attack lab
// (frontend page "Attacks"). With VERDICT_ATTACK_REPORT=1 (`just
// attack-report`), each suite writes ../reports/attacks/<suite>.json: per
// test, each rejected transaction and the scripts whose evaluation failed.
// Nothing time- or key-dependent is written, so a rerun gives the same file.
// Test-only.

import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { expect } from "vitest";

export type Failure = { tag: string; index: number; label?: string; part: string; logs: string[] };

type Rejection = { test: string; note?: string; failures: Failure[] };

const rejections: Rejection[] = [];

/** Called by the testkit's `reject` for every rejection a test asserts. */
export function recordRejection(failures: Failure[], note?: string): void {
  rejections.push({ test: expect.getState().currentTestName ?? "", note, failures });
}

/** The script a failing redeemer belongs to, from the label of its part. */
const SCRIPTS: [RegExp, string][] = [
  [/^(beacon|market)$/, "outcome"],
  [/^(positions|poolIn|pool|accountant)$/, "pool"],
  [/^order:/, "order"],
  [/^attestor$/, "bls_attestor"],
  [/^(dispute|bond|bondToken)$/, "dispute"],
  [/^when_verdict$/, "when_verdict"],
  [/^effect:/, "resolve_effect"],
  [/^dao:proposal$/, "ContractsLibrary DAO proposal"],
  [/^checkIntent$/, "checkIntent (SDK)"],
  [/^tape$/, "readTape (SDK)"],
  [/^priceCover$/, "price cover (SDK)"],
];

const PURPOSES: Record<string, string> = { SPEND: "spend", MINT: "mint", REWARD: "withdraw", CERT: "publish", VOTE: "vote", PROPOSE: "propose", CHECK: "before signing", READ: "on reading" };

export function scriptOf(f: Failure): string {
  const label = f.label ?? "";
  const script = SCRIPTS.find(([re]) => re.test(label))?.[1] ?? (label || f.part);
  const purpose = PURPOSES[f.tag] ?? f.tag.toLowerCase();
  const detail = label === "accountant" ? " (accountant)" : "";
  return `${script} · ${purpose}${detail}`;
}

export type AttackCase = {
  group: string;
  test: string;
  /** "A9", when the test is named after a must-reject case. */
  id?: string;
  /** Spec rule IDs, such as K2 or BA2. */
  rules: string[];
  rejections: { note?: string; rules: string[]; rejectedBy: string[] }[];
};

const RULE = /\b(?:[A-Z]{1,3}\d+[a-z]?|K\d+x?)\b/g;

function caseOf(test: string, rs: Rejection[]): AttackCase {
  const parts = test.split(" > ");
  const name = parts.at(-1)!;
  const group = parts.slice(0, -1).join(" > ");
  const m = /^(A\d+[a-z]?)(?: \(([^)]*)\))?: (.*)$/.exec(name);
  const fromNotes = rs.flatMap((r) => (r.note ? (r.note.split(":")[0]!.match(RULE) ?? []) : []));
  const fromName = m?.[2]?.match(RULE) ?? name.match(/\(([A-Z]{1,3}\d+[a-z]?)\)/)?.slice(1) ?? [];
  return {
    group,
    test: m ? m[3]! : name,
    ...(m ? { id: m[1]! } : {}),
    rules: [...new Set([...fromName, ...fromNotes])],
    rejections: rs.map((r) => {
      const own = r.note?.includes(":") ? (r.note.split(":")[0]!.match(RULE) ?? []) : [];
      return {
        ...(r.note ? { note: r.note } : {}),
        rules: own.length > 0 ? own : fromName,
        rejectedBy: [...new Set(r.failures.map(scriptOf))].sort(),
      };
    }),
  };
}

/** Write this suite's report (only with VERDICT_ATTACK_REPORT=1). */
export function writeAttackReport(suite: string, source: string): void {
  if (process.env.VERDICT_ATTACK_REPORT !== "1") return;
  const byTest = new Map<string, Rejection[]>();
  for (const r of rejections) byTest.set(r.test, [...(byTest.get(r.test) ?? []), r]);
  const report = {
    suite,
    source,
    cases: [...byTest].map(([test, rs]) => caseOf(test, rs)),
  };
  const dir = fileURLToPath(new URL("../../../reports/attacks/", import.meta.url));
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}${suite}.json`, `${JSON.stringify(report, null, 2)}\n`);
}
