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

export default defineConfig({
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
    target: "esnext",
    chunkSizeWarningLimit: 8000,
    rollupOptions: {
      output: {
        // One chunk. Mesh's script evaluator loads its engine with a dynamic
        // import; inlining keeps it in the main bundle, after the polyfills.
        inlineDynamicImports: true,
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
    include: ["src/**/*.test.ts", "*.test.mjs"],
    environment: "node",
    // The stylesheet's text, for the test of the phone header's rules (src/styles.test.ts).
    css: { include: [/src\/styles\.css/] },
  },
});
