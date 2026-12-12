// Build-time configuration (VITE_* variables), and the demo switch, read once
// per page load. See .env.example.

import { pageDataMode, resolveDataMode, type DataMode, type DemoStore } from "./data/mode";
import { deployment } from "./deployments";
import { parseNetwork, type ProviderEnv, sameOriginUrl } from "./provider/resolve";

const e = import.meta.env;

export const NETWORK = parseNetwork(e.VITE_NETWORK);

/** The build's data mode (VITE_DATA, or "chain" when a deployment record is bundled). */
const BUILD_DATA_MODE: DataMode = resolveDataMode(e.VITE_DATA, deployment !== null);

function tabStore(): DemoStore | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * "chain" reads the network through the verdict-off-chain SDK; "mock" serves
 * demo fixtures. A build that reads the chain serves demo fixtures in a tab
 * opened with ?demo=1, until it leaves the demo (see ./data/mode.ts). Decided
 * once per page load: switching reloads the page.
 */
export const DATA_MODE: DataMode = pageDataMode(BUILD_DATA_MODE, globalThis.location?.search, tabStore());

/** This build reads the chain, so a visitor can switch to the demo and back. */
export const DEMO_SWITCHABLE: boolean = BUILD_DATA_MODE === "chain";

export const PROVIDER_ENV: ProviderEnv = {
  VITE_BLOCKFROST_URL: sameOriginUrl(e.VITE_BLOCKFROST_URL, globalThis.location?.origin),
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
