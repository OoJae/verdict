// Writes reports/attacks/aiken.json: every validator test in
// on-chain/validators/tests (a valid base transaction accepted, single-field
// mutations rejected), by module, from `aiken check`'s JSON output. Titles
// and results only (no seeds or costs), so a rerun gives the same file.
//
// What each test expects is read from its source: a test declared `fail`, or
// whose result is a negation (`!run(...)`), expects the transaction to be
// rejected; an `and { ... }` result with a negated item checks one accepted
// and one rejected transaction ("both"); anything else expects acceptance.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const root = new URL("..", import.meta.url).pathname;
const aiken = process.env.AIKEN ?? "aiken";

let out;
try {
  out = execFileSync(aiken, ["check", "-m", "tests/"], { cwd: root + "on-chain", encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 << 20 });
} catch (e) {
  // `aiken check` exits non-zero when a test fails; its JSON is still on stdout.
  out = e.stdout;
  if (!out) throw e;
}
const result = JSON.parse(out);

/** test name -> "accept" | "reject" | "both", from a test module's source. */
function expectations(path) {
  const src = readFileSync(path, "utf8");
  const out = new Map();
  for (const m of src.matchAll(/^test (\w+)\(([^)]*)\)( fail)?[^{]*\{\n([\s\S]*?)^\}/gm)) {
    const [, name, , fail, body] = m;
    if (fail) {
      out.set(name, "reject");
      continue;
    }
    // The result is the last top-level expression (indented two spaces).
    const top = body.split("\n").filter((l) => /^  \S/.test(l) && !/^  \/\//.test(l));
    const last = [...top].reverse().find((l) => !/^  [)\]}]/.test(l)) ?? "";
    const result = body.slice(body.lastIndexOf(last));
    if (last.trim().startsWith("!")) out.set(name, "reject");
    else if (last.trim().startsWith("and {")) out.set(name, /^\s*!/m.test(result) ? "both" : "accept");
    else out.set(name, "accept");
  }
  return out;
}

const missing = (source, title) => {
  throw new Error(`${source}: test ${title} not found in the source`);
};

const modules = result.modules
  .filter((m) => m.name.startsWith("tests/"))
  .map((m) => {
    const source = `on-chain/validators/${m.name}.ak`;
    const expects = expectations(root + source);
    return {
      module: m.name,
      source,
      tests: m.tests.map((t) => ({
        title: t.title,
        status: t.status,
        expects: expects.get(t.title) ?? missing(source, t.title),
        ...(t.iterations !== undefined ? { kind: "property" } : {}),
      })),
    };
  })
  .sort((a, b) => a.module.localeCompare(b.module));
const failed = modules.flatMap((m) => m.tests.filter((t) => t.status !== "pass").map((t) => `${m.module}.${t.title}`));

mkdirSync(root + "reports/attacks", { recursive: true });
writeFileSync(root + "reports/attacks/aiken.json", `${JSON.stringify({ suite: "aiken", source: "on-chain/validators/tests", modules }, null, 2)}\n`);
console.log(`reports/attacks/aiken.json: ${modules.reduce((n, m) => n + m.tests.length, 0)} validator tests in ${modules.length} modules`);
if (failed.length > 0) {
  console.error(`failing: ${failed.join(", ")}`);
  process.exit(1);
}
