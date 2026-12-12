/// <reference types="vitest/config" />
import { fileURLToPath } from "node:url";
import { defineConfig, searchForWorkspaceRoot } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";

const repo = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));

// The Verdict SDK is compiled from its browser-safe sources
// (../off-chain/src/verdict), not from the package's dist: that needs no
// off-chain build or install, and never reaches the package root, which also
// exports Node-only modules. Its bare imports (@meshsdk/*,
// @contracts-library/meshjs, scalus) resolve from this package through
// `dedupe`, so the app and the SDK share one copy of Mesh and of Scalus.
const SDK_ENTRY = repo("off-chain/src/verdict/index.ts");

// Mesh 2.x pulls in Node-flavoured dependencies (Buffer, process, crypto
// helpers) and WASM-backed libsodium. The polyfills plus an esnext target
// let the bundle keep top-level await and BigInt as-is.
// Public Koios answers CORS preflights but omits Access-Control-Allow-Origin
// on the actual responses, so browsers cannot read it directly. The dev and
// preview servers proxy it same-origin under /koios/<network>/api/v1.
const koiosProxy = Object.fromEntries(
  (["preprod", "preview", "api"] as const).map((net) => [
    `/koios/${net}`,
    {
      target: `https://${net}.koios.rest`,
      changeOrigin: true,
      rewrite: (path: string) => path.replace(`/koios/${net}`, ""),
    },
  ]),
);

// Engines the app loads with import() only when they are used, each a chunk
// of its own: practice mode (its session, the SDK's practice ledger and the
// preprod snapshot) and the live attack runner. These are the roots; a
// module only they reach goes with them, and every other module goes to the
// app's chunk. The SDK's index re-exports the SDK modules named here, but the
// app's own code uses none of them. A module that the app's chunk shares with
// a root's (Mesh's wallet module, which holds both BrowserWallet and the
// MeshWallet practice wallets sign with) stays in the app's chunk.
const LAZY_ROOTS: [RegExp, string][] = [
  [/\/frontend\/src\/data\/practice\/(session|records)\.ts$/, "practice"],
  [/\/deployments\/practice\//, "practice"],
  [/\/off-chain\/src\/verdict\/practice\.ts$/, "practice"],
  [/\/frontend\/src\/data\/attacks-live\/run\.ts$/, "live-attacks"],
  [/\/off-chain\/src\/verdict\/(live-attacks|mutate)\.ts$/, "live-attacks"],
];

type ModuleInfo = { isEntry: boolean; importers: readonly string[]; dynamicImporters: readonly string[] } | null;

/**
 * The chunk of a module: a lazy root's name when every way to it from the
 * app's entry passes that root, else "index". `complete` is false when a
 * cycle hid a path, and such an answer is not kept.
 */
function chunkOf(id: string, info: (id: string) => ModuleInfo, memo: Map<string, string>, stack: Set<string>): { name: string | null; complete: boolean } {
  const kept = memo.get(id);
  if (kept) return { name: kept, complete: true };
  const root = LAZY_ROOTS.find(([re]) => re.test(id))?.[1];
  if (root) return { name: root, complete: true };
  const m = info(id);
  if (!m || m.isEntry) return { name: "index", complete: true };
  if (stack.has(id)) return { name: null, complete: false };
  stack.add(id);
  const names = new Set<string>();
  let complete = true;
  for (const parent of [...m.importers, ...m.dynamicImporters]) {
    const r = chunkOf(parent, info, memo, stack);
    complete &&= r.complete;
    if (r.name) names.add(r.name);
    if (names.has("index") || names.size > 1) break;
  }
  stack.delete(id);
  const name = names.size === 1 ? [...names][0]! : names.size > 1 || complete ? "index" : null;
  if (name && (complete || name === "index")) memo.set(id, name);
  return { name, complete };
}

const chunkMemo = new Map<string, string>();

// The app is served under /app/ (the landing page owns the site root, built
// by vite.landing.config.ts into dist/), so a build writes dist/app/ with
// /app/ as its base. The dev server keeps the app at its own root. Hash routes
// (#/market/<id>) are unchanged; the chain proxy stays at the site root
// (/chain), which the app resolves against its origin, not its base.
export default defineConfig(({ command }) => ({
  base: command === "build" ? "/app/" : "/",
  server: {
    proxy: koiosProxy,
    // The SDK sources, the deployment record, the blueprint and the attack
    // report live next to this package in the repository. The spec and the
    // kernel's tests are read only by a test (data/attacks.test.ts), and the
    // solvency proof's queries only by data/proof.test.ts.
    fs: {
      allow: [
        searchForWorkspaceRoot(process.cwd()),
        repo("off-chain/src"),
        repo("deployments"),
        repo("blueprint"),
        repo("reports"),
        repo("spec"),
        repo("on-chain/lib"),
        repo("formal"),
      ],
    },
  },
  preview: { proxy: koiosProxy },
  // The app and the landing page load the same fonts (brand/fonts.ts), and both builds give a font
  // the same content-hashed name. The app's font URLs point at the landing's copies under /assets/,
  // so going from the landing page to the app downloads no font twice; scripts/dedupe-fonts.mjs
  // then drops the app's copies (moving any the landing lacks).
  experimental: {
    renderBuiltUrl: (file: string) => (/\.woff2?$/.test(file) ? `/assets/${file.slice(file.lastIndexOf("/") + 1)}` : undefined),
  },
  plugins: [
    react(),
    nodePolyfills({
      include: ["buffer", "process", "stream", "util", "events", "crypto"],
      globals: { Buffer: true, global: true, process: true },
    }),
  ],
  resolve: {
    alias: [{ find: /^verdict-off-chain$/, replacement: SDK_ENTRY }],
    dedupe: [
      "@meshsdk/core",
      "@meshsdk/common",
      "@meshsdk/core-cst",
      "@meshsdk/transaction",
      "@meshsdk/wallet",
      "@meshsdk/provider",
      "@contracts-library/meshjs",
      "scalus",
    ],
  },
  build: {
    outDir: "dist/app",
    emptyOutDir: true,
    target: "esnext",
    chunkSizeWarningLimit: 8000,
    rollupOptions: {
      output: {
        // One chunk for the app, and one for each engine loaded on demand
        // (`LAZY_ROOTS`). Mesh's script evaluator loads its engine with a
        // dynamic import; assigning every other module to the app's chunk
        // keeps it in the main bundle, after the polyfills.
        manualChunks: (id, { getModuleInfo }) => chunkOf(id, getModuleInfo, chunkMemo, new Set()).name ?? "index",
      },
      onwarn(warning, warn) {
        // Third-party crypto code ships /* @__PURE__ */ comments in places
        // Rollup cannot use; the comments are dropped and nothing else changes.
        if (warning.code === "INVALID_ANNOTATION") return;
        warn(warning);
      },
    },
  },
  optimizeDeps: {
    include: ["@contracts-library/meshjs"],
    esbuildOptions: { target: "esnext" },
  },
  esbuild: { target: "esnext" },
  test: {
    include: ["src/**/*.test.ts", "landing/**/*.test.ts", "brand/**/*.test.ts", "*.test.mjs"],
    environment: "node",
    // Some tests rebuild scripts or replay a ledger for a few seconds; on a
    // busy machine that passes vitest's 5 s default.
    testTimeout: 30_000,
    // The stylesheet's text, for the test of the phone header's rules (src/styles.test.ts).
    css: { include: [/src\/styles\.css/] },
  },
}));
