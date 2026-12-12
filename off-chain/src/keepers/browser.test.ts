// The keeper modules practice mode runs in a browser tab (spec §10, PM8):
// pass.ts, job-set.ts, resolver.ts and disputes.ts, and everything they
// import, reach no Node-only module. A type import counts too: the app's
// type check compiles what it names. node:crypto is the one Node module
// allowed, for its sha256 (the app polyfills it, vite.config.ts).

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const ENTRIES = ["pass.ts", "job-set.ts", "resolver.ts", "disputes.ts"].map((f) => resolve(HERE, f));
const ALLOWED_NODE = new Set(["node:crypto"]);
/** Modules that hold Node-only code: files, keys, the CLI's provider. */
const NODE_ONLY = /\/(?:[a-z-]+-node|node|[a-z-]+-cli|keepers\/(?:hosted|jobs|watch))\.ts$/;

/** Every relative and bare specifier a module imports or re-exports, type imports included. */
function specifiers(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/(?:^|\n)\s*(?:import|export)\s[^;]*?\sfrom\s+"([^"]+)"/g)) out.push(m[1]!);
  for (const m of source.matchAll(/(?:^|\n)\s*import\s+"([^"]+)"/g)) out.push(m[1]!);
  for (const m of source.matchAll(/import\(\s*"([^"]+)"\s*\)/g)) out.push(m[1]!);
  return out;
}

function graph(): { files: Set<string>; bare: Map<string, string> } {
  const files = new Set<string>();
  const bare = new Map<string, string>();
  const todo = [...ENTRIES];
  while (todo.length > 0) {
    const file = todo.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    for (const s of specifiers(readFileSync(file, "utf8"))) {
      if (s.startsWith(".")) todo.push(resolve(dirname(file), s.replace(/\.js$/, ".ts")));
      else if (!bare.has(s)) bare.set(s, file);
    }
  }
  return { files, bare };
}

describe("the keeper modules practice mode runs in the browser", () => {
  it("import nothing Node-only, directly or through another module", () => {
    const { files, bare } = graph();
    expect(files.size).toBeGreaterThan(ENTRIES.length);
    const nodeOnly = [...files].filter((f) => NODE_ONLY.test(f));
    expect(nodeOnly).toEqual([]);
    const builtins = [...bare].filter(([s]) => (s.startsWith("node:") && !ALLOWED_NODE.has(s)) || /^(fs|os|path|child_process|url|module)(\/|$)/.test(s));
    expect(builtins).toEqual([]);
  });

  it("would catch one that does", () => {
    expect(specifiers('import type { ChainProvider } from "../node.js";\nimport { x } from "node:fs";')).toEqual(["../node.js", "node:fs"]);
    expect(NODE_ONLY.test("/a/src/node.ts")).toBe(true);
    expect(NODE_ONLY.test("/a/src/deploy-node.ts")).toBe(true);
    expect(NODE_ONLY.test("/a/src/keepers/hosted.ts")).toBe(true);
    expect(NODE_ONLY.test("/a/src/keepers/pass.ts")).toBe(false);
    expect(NODE_ONLY.test("/a/src/verdict/deploy.ts")).toBe(false);
  });
});
