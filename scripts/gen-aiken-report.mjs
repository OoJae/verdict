// Writes reports/attacks/aiken.json: every validator test in
// on-chain/validators/tests (a valid base transaction accepted, single-field
// mutations rejected), by module, from `aiken check`'s JSON output. Titles
// and results only (no seeds or costs), so a rerun gives the same file.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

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
const modules = result.modules
  .filter((m) => m.name.startsWith("tests/"))
  .map((m) => ({
    module: m.name,
    source: `on-chain/validators/${m.name}.ak`,
    tests: m.tests.map((t) => ({ title: t.title, status: t.status, ...(t.iterations !== undefined ? { kind: "property" } : {}) })),
  }))
  .sort((a, b) => a.module.localeCompare(b.module));
const failed = modules.flatMap((m) => m.tests.filter((t) => t.status !== "pass").map((t) => `${m.module}.${t.title}`));

mkdirSync(root + "reports/attacks", { recursive: true });
writeFileSync(root + "reports/attacks/aiken.json", `${JSON.stringify({ suite: "aiken", source: "on-chain/validators/tests", modules }, null, 2)}\n`);
console.log(`reports/attacks/aiken.json: ${modules.reduce((n, m) => n + m.tests.length, 0)} validator tests in ${modules.length} modules`);
if (failed.length > 0) {
  console.error(`failing: ${failed.join(", ")}`);
  process.exit(1);
}
