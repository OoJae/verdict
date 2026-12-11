import { defineConfig } from "vitest/config";

// The devnet suites (*.integration.test.ts) share one chain and its faucet, so
// test files run one at a time.
export default defineConfig({
  test: {
    fileParallelism: false,
  },
});
