// Library entry point, browser-safe: the Verdict SDK and the chain-time
// helpers it is driven with.
//
//   import { createMarketParts, readConfig, chainTime } from "verdict-off-chain";
//
// Node-only helpers (environment, provider and wallet wiring, role wallets and
// deployment records) live behind the "verdict-off-chain/node" and
// "verdict-off-chain/deploy-node" subpaths so they never reach a browser
// bundle.
export * from "./chain.js";
export * from "./verdict/index.js";
