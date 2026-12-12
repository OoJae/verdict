// scripts/gen-readme.mjs on a copy of the repository, with
// deployments/preprod.events.json as each step of the preprod plan leaves
// it: the README's range-events status line and its row in the extensions
// table follow the record, whether or not the optional event-deploy ran.

import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const copy = mkdtempSync(join(tmpdir(), "readme-events-"));
for (const d of ["scripts", "docs", "deployments", "reports"]) cpSync(join(repo, d), join(copy, d), { recursive: true });
cpSync(join(repo, "README.md"), join(copy, "README.md"));

afterAll(() => rmSync(copy, { recursive: true, force: true }));

const tx = (c: string) => c.repeat(64);
const record = (txs: { ref?: string }, events: { tx: string }[]) => ({
  network: "preprod",
  hash: "e7".repeat(28),
  address: "addr_test1wrnu0e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7egtest",
  txs,
  events: events.map((e, i) => ({ eventId: tx(String(i + 1)), kind: "Ranges", labels: ["below 0.12", "0.12 or above"], title: "Where?", markets: [tx("a")], tx: e.tx })),
});

/** The README as gen-readme writes it for `rec` (no events record when null). */
function readme(rec: object | null): { status: string; row: boolean } {
  const p = join(copy, "deployments", "preprod.events.json");
  rmSync(p, { force: true });
  if (rec) writeFileSync(p, JSON.stringify(rec));
  execFileSync(process.execPath, [join(copy, "scripts", "gen-readme.mjs")], { cwd: copy, stdio: "pipe" });
  const text = readFileSync(join(copy, "README.md"), "utf8");
  const status = /<!-- events-status:begin -->\n(.*)\n<!-- events-status:end -->/.exec(text)![1]!;
  return { status, row: text.includes("| `event` (range events: event vaults, beacon and position policy) |") };
}

describe("the README's range-events status", () => {
  it("follows deployments/preprod.events.json, with or without the reference script", () => {
    expect(readme(null)).toEqual({ status: "Built and tested; not yet deployed on preprod.", row: false });
    // Events created without event-deploy: the script is on preprod all the same.
    expect(readme(record({}, [{ tx: tx("b") }]))).toEqual({ status: "Built and tested. On preprod 1 event has been created.", row: true });
    expect(readme(record({ ref: tx("c") }, []))).toEqual({
      status: "Built and tested. On preprod its reference script is published; no event has been created yet.",
      row: true,
    });
    expect(readme(record({ ref: tx("c") }, [{ tx: tx("b") }, { tx: tx("d") }]))).toEqual({
      status: "Built and tested. On preprod 2 events have been created, and its reference script is published.",
      row: true,
    });
    // An event whose transaction is not recorded does not count.
    expect(readme(record({}, [{ tx: "" }]))).toEqual({ status: "Built and tested; not yet deployed on preprod.", row: false });
  });
});
