// Runs the proof tests of the 2026-12-11 review (reports/review/2026-12-11/*.ak)
// against the current on-chain code, and checks each result against what the
// review recorded:
// - a proof of a finding fixed on-chain must now fail (the transaction it
//   builds is refused);
// - every other proof (documented findings, and controls) must still pass.
//
// The proofs are copied into a temporary copy of on-chain/, so the project's
// own `aiken check` never compiles them. Exits non-zero on any difference.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const aiken = process.env.AIKEN ?? "aiken";
const proofs = join(root, "reports/review/2026-12-11");

/** Proofs of findings fixed on-chain, and the rule that now refuses them. */
const FIXED = {
  review_one_option_poll_resolves_market: "R-1 (RE4)",
  review_poll_voted_before_event_resolves_market: "R-1 (RE4)",
  review_one_option_poll_tallied_before_event: "R-1 (RE4)",
  review_mirror_market_any_outcome: "R-6 (RE2a)",
};

const tmp = mkdtempSync(join(tmpdir(), "verdict-review-"));
let result;
try {
  cpSync(join(root, "on-chain"), join(tmp, "on-chain"), { recursive: true });
  const files = readdirSync(proofs).filter((f) => f.endsWith(".ak"));
  for (const f of files) cpSync(join(proofs, f), join(tmp, "on-chain/validators/tests", f));
  let out;
  try {
    out = execFileSync(aiken, ["check", "-m", "tests/review_"], {
      cwd: join(tmp, "on-chain"),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 << 20,
    });
  } catch (e) {
    // `aiken check` exits non-zero when a test fails; its JSON is still on stdout.
    out = e.stdout;
    if (!out) throw e;
  }
  result = JSON.parse(out);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

const rows = [];
for (const m of result.modules ?? []) {
  for (const t of m.tests ?? []) {
    const want = t.title in FIXED ? "fail" : "pass";
    rows.push({ module: m.name.split("/").pop(), test: t.title, want, got: t.status, why: FIXED[t.title] ?? "" });
  }
}
const missing = Object.keys(FIXED).filter((name) => !rows.some((r) => r.test === name));
const wrong = rows.filter((r) => r.want !== r.got);

for (const r of rows) {
  const mark = r.want === r.got ? "ok " : "!! ";
  const note = r.want === "fail" ? `refused now: ${r.why}` : "behaves as recorded";
  console.log(`${mark} ${r.module}.${r.test}  ${note}${r.want === r.got ? "" : ` (expected ${r.want}, got ${r.got})`}`);
}
const fixed = rows.filter((r) => r.want === "fail").length;
console.log(`\n${rows.length} proofs: ${rows.length - fixed} behave as the review recorded, ${fixed} are refused by the fixes.`);
if (missing.length > 0) console.log(`Missing proofs: ${missing.join(", ")}`);
if (rows.length === 0 || wrong.length > 0 || missing.length > 0) process.exit(1);
