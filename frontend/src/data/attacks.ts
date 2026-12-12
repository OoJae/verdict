// The attack report (reports/attacks/*.json, written by `just attack-report`
// and checked by CI): every transaction the end-to-end suites expect to fail,
// with the rule it breaks and the script that rejected it, and every
// validator test from `aiken check`. Bundled at build time; pure parsing here.

export const REPO_URL = "https://github.com/OoJae/verdict";

export const sourceUrl = (path: string) => `${REPO_URL}/blob/main/${path}`;

export type Rejection = {
  suite: string;
  source: string;
  /** "A9", for a case of the must-reject table. */
  id?: string;
  rules: string[];
  attack: string;
  rejectedBy: string[];
};

/** What a test expects of its transaction: accepted, rejected, or one of each. */
export type Expects = "accept" | "reject" | "both";

export type ValidatorTest = { title: string; rule?: string; text: string; expects: Expects; property: boolean; passed: boolean };

export type ValidatorModule = { validator: string; source: string; tests: ValidatorTest[]; accepts: number; rejects: number; both: number; passed: number };

export type AttackReport = { rejections: Rejection[]; modules: ValidatorModule[]; suites: string[] };

type E2eCase = { test: string; id?: string; rules: string[]; rejections: { note?: string; rules: string[]; rejectedBy: string[] }[] };
type E2eFile = { suite: string; source: string; cases: E2eCase[] };
type AikenFile = {
  suite: "aiken";
  modules: { module: string; source: string; tests: { title: string; status: string; expects: Expects; kind?: string }[] }[];
};

const SUITE_ORDER = ["must-reject", "lifecycle", "dao", "attestor", "dispute", "when_verdict", "derived", "events", "combo", "practice", "curve", "wrapped_ada", "collect", "intent", "tape", "protect"];

/** "Minting 10 YES…" from "minting 10 YES…"; the note's "RULE: " prefix dropped. */
function attackText(c: E2eCase, note?: string): string {
  const text = note ? note.replace(/^[A-Za-z0-9, ]+:\s*/, "") : c.test.replace(/ is rejected$| are rejected$/, "");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** "BA2" from "ba2", "RE2b" from "re2b", "A31c" from "a31c". */
export function ruleId(prefix: string): string {
  const m = /^([a-z]+)(\d+)([a-z]?)$/.exec(prefix);
  return m ? `${m[1]!.toUpperCase()}${m[2]}${m[3]}` : prefix.toUpperCase();
}

/** A validator test's title, read: its rule (if it starts with one) and its text. */
export function readTitle(title: string): Pick<ValidatorTest, "rule" | "text"> {
  const m = /^([a-z]{1,3}\d+[a-z]?)_(.*)$/.exec(title);
  const words = (m ? m[2]! : title).replace(/_/g, " ");
  return { ...(m ? { rule: ruleId(m[1]!) } : {}), text: words.charAt(0).toUpperCase() + words.slice(1) };
}

function isE2e(f: unknown): f is E2eFile {
  return typeof f === "object" && f !== null && Array.isArray((f as E2eFile).cases) && typeof (f as E2eFile).suite === "string";
}

function isAiken(f: unknown): f is AikenFile {
  return typeof f === "object" && f !== null && (f as AikenFile).suite === "aiken" && Array.isArray((f as AikenFile).modules);
}

/** Parse the bundled report files (path → JSON). Files of another shape are skipped. */
export function parseAttackReport(files: Record<string, unknown>): AttackReport {
  const e2e = Object.values(files).filter(isE2e);
  const rank = (suite: string) => (SUITE_ORDER.includes(suite) ? SUITE_ORDER.indexOf(suite) : SUITE_ORDER.length);
  e2e.sort((a, b) => rank(a.suite) - rank(b.suite) || a.suite.localeCompare(b.suite));
  const rejections = e2e.flatMap((f) =>
    f.cases.flatMap((c) =>
      c.rejections.map((r) => ({
        suite: f.suite,
        source: f.source,
        ...(c.id ? { id: c.id } : {}),
        rules: r.rules,
        attack: attackText(c, r.note),
        rejectedBy: r.rejectedBy,
      })),
    ),
  );
  const modules = Object.values(files)
    .filter(isAiken)
    .flatMap((f) => f.modules)
    .map((m) => {
      const tests = m.tests.map((t) => ({
        title: t.title,
        ...readTitle(t.title),
        expects: t.expects,
        property: t.kind === "property",
        passed: t.status === "pass",
      }));
      return {
        validator: m.module.replace(/^tests\//, "").replace(/_test$/, ""),
        source: m.source,
        tests,
        accepts: tests.filter((t) => t.expects === "accept").length,
        rejects: tests.filter((t) => t.expects === "reject").length,
        both: tests.filter((t) => t.expects === "both").length,
        passed: tests.filter((t) => t.passed).length,
      };
    });
  return { rejections, modules, suites: e2e.map((f) => f.suite) };
}

/**
 * The report's row for a test of a suite (as the live attack checks name it:
 * suite, test title, and the note of one of its rejections), or undefined.
 */
export function findRejection(report: AttackReport, ref: { suite: string; test: string; note?: string }): Rejection | undefined {
  const text = attackText({ test: ref.test, rules: [], rejections: [] }, ref.note);
  return report.rejections.find((r) => r.suite === ref.suite && r.attack === text);
}
