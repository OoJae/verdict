// help, --help and -h at the entry point, with no keys and no network: the
// list of commands, one command in full, and a pointer to help for a name it
// does not know. cli.ts runs main() when imported, so argv is set before each
// import, and the module is loaded fresh each time.

import { afterEach, expect, it, vi } from "vitest";

// Counted across fresh loads of the module: help must not reach for keys or a provider.
const runtimes = vi.hoisted(() => ({ asked: 0 }));
vi.mock("./deploy-node.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./deploy-node.js")>();
  return {
    ...actual,
    runtimeFromEnv: async () => {
      runtimes.asked++;
      throw new Error("no runtime in this test");
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

// Each run loads the whole CLI afresh; three of them take longer than vitest's
// default 5 s on a busy machine.
const LOADS_CLI = 60_000;

/** What `npx tsx src/cli.ts ...argv` prints, and its exit code if it exits. */
async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const saved = process.argv;
  process.argv = [saved[0]!, "cli.ts", ...argv];
  try {
    vi.resetModules();
    await import("./cli.js");
    await vi.waitFor(() => expect(out.length + err.length).toBeGreaterThan(0));
  } finally {
    process.argv = saved;
  }
  return { out: out.join("\n"), err: err.join("\n"), exit: exit.mock.calls[0]?.[0] };
}

it("help, --help and -h list every command", async () => {
  for (const flag of ["help", "--help", "-h"]) {
    const { out, exit } = await cli(flag);
    expect(out).toMatch(/^Usage: npx tsx src\/cli\.ts <command> \[arguments\] \[options\], or just <command> \.\.\. from off-chain\/\n/);
    expect(out).toContain("\n  market-create \"<question>\"");
    expect(out).toContain("\n  dispute-deploy");
    expect(exit).toBeUndefined();
  }
  expect(runtimes.asked).toBe(0);
}, LOADS_CLI);

it("help <command> shows that command, and an unknown name points to help", async () => {
  const { out } = await cli("help", "buy");
  expect(out).toMatch(/^usage: buy <marketId> yes\|no <qty> \[--max-price p\] \[--as role\]\n/);
  expect(out).toContain("Acts as alice unless --as names another role.");
  const typo = await cli("byu");
  expect(typo.err).toBe('Unknown command "byu". Run help for the list of commands.');
  expect(typo.exit).toBe(1);
  expect(runtimes.asked).toBe(0);
}, LOADS_CLI);
