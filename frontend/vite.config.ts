/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";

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
  server: { proxy: koiosProxy },
  preview: { proxy: koiosProxy },
  plugins: [
    react(),
    nodePolyfills({
      include: ["buffer", "process", "stream", "util", "events", "crypto"],
      globals: { Buffer: true, global: true, process: true },
    }),
  ],
  resolve: {
    dedupe: [
      "@meshsdk/core",
      "@meshsdk/common",
      "@meshsdk/core-cst",
      "@meshsdk/transaction",
      "@meshsdk/wallet",
      "@meshsdk/provider",
    ],
  },
  build: {
    target: "esnext",
    chunkSizeWarningLimit: 6000,
    rollupOptions: {
      onwarn(warning, warn) {
        // Third-party crypto code ships /* @__PURE__ */ comments in places
        // Rollup cannot use; the comments are dropped and nothing else changes.
        if (warning.code === "INVALID_ANNOTATION") return;
        warn(warning);
      },
    },
  },
  optimizeDeps: {
    esbuildOptions: { target: "esnext" },
  },
  esbuild: { target: "esnext" },
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
  },
});
