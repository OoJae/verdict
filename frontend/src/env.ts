// Build-time configuration (VITE_* variables). See .env.example.

import { parseNetwork, type ProviderEnv } from "./provider/resolve";

const e = import.meta.env;

export const NETWORK = parseNetwork(e.VITE_NETWORK);

/** "mock" serves demo fixtures; "chain" reads preprod through verdict-off-chain. */
export const DATA_MODE: "mock" | "chain" = e.VITE_DATA === "chain" ? "chain" : "mock";

export const PROVIDER_ENV: ProviderEnv = {
  VITE_BLOCKFROST_URL: e.VITE_BLOCKFROST_URL,
  VITE_BLOCKFROST_PROJECT_ID: e.VITE_BLOCKFROST_PROJECT_ID,
  VITE_KOIOS_TOKEN: e.VITE_KOIOS_TOKEN,
};

/** CIP-30 network id the wallet must report: 1 for mainnet, 0 for every testnet. */
export const EXPECTED_NETWORK_ID = NETWORK === "mainnet" ? 1 : 0;

/** Network magic the provider's genesis must report. */
export const EXPECTED_MAGIC = NETWORK === "mainnet" ? 764824073 : NETWORK === "preprod" ? 1 : 2;

/**
 * Route Koios through the same-origin proxy of the Vite dev / preview server
 * (see vite.config.ts). On by default in dev; set VITE_KOIOS_PROXY=true for
 * a build served by `vite preview` or a host with the same rewrite.
 */
export const KOIOS_PROXY: boolean = e.VITE_KOIOS_PROXY ? e.VITE_KOIOS_PROXY === "true" : e.DEV;
