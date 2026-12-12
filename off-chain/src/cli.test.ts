// The entry point's status with no blueprint bundled: it says how to build
// one. cli.ts runs main() when imported, so argv is set before the import.

import { expect, it, vi } from "vitest";

vi.mock("./blueprint.generated.js", () => ({ bundledBlueprint: null }));

it("with no blueprint bundled, status says to build the on-chain component", async () => {
  const out: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const argv = process.argv;
  process.argv = [argv[0]!, "cli.ts", "status"];
  try {
    await import("./cli.js");
    await vi.waitFor(() => expect(out).toHaveLength(2));
    expect(out).toEqual(["No blueprint bundled.", "Build the on-chain component before this:  just -f ../on-chain/Justfile build"]);
    expect(exit).not.toHaveBeenCalled();
  } finally {
    process.argv = argv;
    log.mockRestore();
    exit.mockRestore();
  }
  // Importing the whole command line takes about 3 s alone, and over the 5 s
  // default while the rest of the suite runs on a busy machine.
}, 30_000);
