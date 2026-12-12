// Packs the build-for-me endpoint (src/api/vercel.ts, docs/api.md) as one
// Vercel function, build.func, under .vercel/output/functions. Vite bundles
// the handler with the SDK and Mesh into a single Node module, so the
// function needs no node_modules. Called by scripts/vercel-output.mjs; run
// alone with `node scripts/vercel-api.mjs <functions dir>`.
//
// The function reads the chain through the project's DEMETER_URL (or
// BLOCKFROST_URL) environment variable on Vercel, as the /chain proxy does.
// A firewall rule should limit it too (Project > Firewall > New Rule):
//
//   Name   Build API
//   If     Request Path, Starts with, /api/
//   Then   Rate Limit: Fixed Window, Time Window 60s, Request Limit 20,
//          Key IP, then Too Many Requests (429)

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "vite";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SDK_ENTRY = join(root, "..", "off-chain", "src", "verdict", "index.ts");

/** Bundle the function into `<functions>/build.func`; returns its directory. */
export async function buildApiFunction(functions) {
  const fn = join(functions, "build.func");
  rmSync(fn, { recursive: true, force: true });
  mkdirSync(fn, { recursive: true });
  await build({
    configFile: false,
    root,
    publicDir: false,
    logLevel: "warn",
    resolve: {
      alias: [{ find: /^verdict-off-chain$/, replacement: SDK_ENTRY }],
      dedupe: ["@meshsdk/core", "@meshsdk/common", "@meshsdk/core-cst", "@meshsdk/transaction", "@meshsdk/wallet", "@meshsdk/provider", "@contracts-library/meshjs", "scalus"],
    },
    ssr: { noExternal: true, target: "node" },
    build: {
      ssr: join(root, "src", "api", "vercel.ts"),
      outDir: fn,
      emptyOutDir: false,
      target: "node22",
      minify: false,
      reportCompressedSize: false,
      rollupOptions: {
        output: { format: "es", entryFileNames: "handler.mjs", inlineDynamicImports: true },
        onwarn(warning, warn) {
          if (warning.code === "INVALID_ANNOTATION" || warning.code === "EVAL" || warning.code === "CIRCULAR_DEPENDENCY") return;
          warn(warning);
        },
      },
    },
  });
  writeFileSync(
    join(fn, "index.mjs"),
    `import { createNodeHandler } from "./handler.mjs";
export default createNodeHandler(process.env);
`,
  );
  writeFileSync(join(fn, "package.json"), JSON.stringify({ type: "module" }, null, 2));
  writeFileSync(
    join(fn, ".vc-config.json"),
    JSON.stringify({ runtime: "nodejs22.x", handler: "index.mjs", launcherType: "Nodejs", shouldAddHelpers: false, maxDuration: 30, memory: 1024 }, null, 2),
  );
  return fn;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const out = process.argv[2] ?? join(root, ".vercel", "output", "functions");
  console.log(`vercel-api: ${await buildApiFunction(out)}`);
}
