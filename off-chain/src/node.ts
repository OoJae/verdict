import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  CachedFetcher,
  customNetwork,
  type IFetcher,
  KoiosProvider,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

import { credentialReads } from "./verdict/credential.js";
import { redactHttpErrors, retryRateLimited, strictAddressUtxos } from "./verdict/provider.js";

// Node-only helpers: reading configuration from the environment and wiring up
// a provider and a wallet. Importing this in a browser bundle would pull in
// `node:fs` (via dotenv); frontends import the package root, which is
// browser-safe, and build their own BrowserWallet.

export { chainTime, waitForTx, waitUntil } from "./chain.js";

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

/** The network when CARDANO_NETWORK is set nowhere (the deployed one). */
export const DEFAULT_NETWORK: Network = "preprod";

// How this project reaches the chain. The choice is driven by the shared
// ../.env (the cardano-init connection seam) and the off-chain .env.local
// (see ENV_FILES), the earliest match below winning; this code never names the
// tool that wrote a key:
//
//   1. INDEXER_URL           a local devnet is up (e.g. Yaci DevKit): a
//                            YaciProvider against its Blockfrost-compatible
//                            API; its faucet (YACI_ADMIN_URL) can fund wallets.
//   2. DEMETER_URL           a Blockfrost-compatible endpoint whose key is part
//                            of the URL (Demeter: https://<KEY>.cardano-preprod.
//                            blockfrost-m1.dmtr.host/api/v0), so no header.
//   3. KOIOS_TOKEN           Koios for CARDANO_NETWORK with a bearer token.
//   4. BLOCKFROST_PROJECT_ID Blockfrost for CARDANO_NETWORK.
//   5. (nothing set)         keyless Koios for CARDANO_NETWORK (rate limited).
//
// Keyless Koios comes last only because it needs no key: an explicitly set
// BLOCKFROST_PROJECT_ID is a deliberate choice and wins over it.
export type ChainProvider = BlockfrostProvider | YaciProvider | KoiosProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "demeter"; url: string }
  | { kind: "koios"; network: Network; token?: string }
  | { kind: "blockfrost"; projectId: string };

/** Choose the provider from environment values, by the precedence above. */
export function providerFromEnv(
  vars: Record<string, string | undefined>,
  network: Network,
): ProviderConfig {
  const get = (k: string) => (vars[k] ?? "").trim();
  if (get("INDEXER_URL")) {
    return { kind: "yaci", url: get("INDEXER_URL"), adminUrl: get("YACI_ADMIN_URL") || undefined };
  }
  if (get("DEMETER_URL")) return { kind: "demeter", url: get("DEMETER_URL").replace(/\/+$/, "") };
  if (get("KOIOS_TOKEN")) return { kind: "koios", network, token: get("KOIOS_TOKEN") };
  if (get("BLOCKFROST_PROJECT_ID")) return { kind: "blockfrost", projectId: get("BLOCKFROST_PROJECT_ID") };
  return { kind: "koios", network };
}

/** A short description of a provider config that never prints a key. */
export function describeProvider(config: ProviderConfig): string {
  switch (config.kind) {
    case "yaci":
      return `local devnet (${config.url})`;
    case "demeter":
      return "Demeter (Blockfrost-compatible URL)";
    case "koios":
      return config.token ? `Koios ${config.network} (token)` : `Koios ${config.network} (keyless)`;
    case "blockfrost":
      return "Blockfrost";
  }
}

export type ChainEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
  mnemonic: string[];
};

export type EnvResult =
  | { ok: true; env: ChainEnv }
  | { ok: false; missing: string[] };

/**
 * The dotenv files, most specific to least: the gitignored `.env.local`
 * (secrets, and any local choice of CARDANO_NETWORK), `.env`, then the shared
 * `../.env` (CARDANO_NETWORK and the infrastructure connection details).
 */
export const ENV_FILES = [".env.local", ".env", "../.env"];

/**
 * Load the dotenv files into `process.env`. A variable already set wins, then
 * the earliest file in that list that sets it, so `.env.local` can override `../.env`.
 */
export function loadEnvFiles(envFiles = ENV_FILES): void {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }
}

/**
 * Load configuration from the environment and the dotenv files
 * (`loadEnvFiles`).
 *
 * Requires MNEMONIC. The provider is chosen by `providerFromEnv` and always
 * resolves (keyless Koios is the last fallback). CARDANO_NETWORK is optional
 * (preview | preprod | mainnet; default DEFAULT_NETWORK).
 */
export function loadEnv(envFiles = ENV_FILES): EnvResult {
  loadEnvFiles(envFiles);

  const network = ((process.env.CARDANO_NETWORK ?? "").trim() || DEFAULT_NETWORK) as Network;
  const mnemonicRaw = process.env.MNEMONIC ?? "";
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();

  const missing: string[] = [];
  if (!(network in NETWORK_IDS))
    missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");

  // The connection seam: a local devnet (INDEXER_URL) wins, then the public
  // providers in the order documented above. One is always available.
  const provider = providerFromEnv(process.env, network);

  // A signing wallet is needed whatever the provider.
  if (!mnemonicRaw.trim()) missing.push("MNEMONIC");
  if (missing.length > 0) return { ok: false, missing };

  return {
    ok: true,
    env: {
      network,
      networkId: NETWORK_IDS[network],
      provider,
      mnemonic: mnemonicRaw.trim().split(/\s+/),
    },
  };
}

/**
 * Mesh's providers set no HTTP timeout, so a request on a dead connection can
 * wait for minutes. On a devnet run one did: by the time it returned, the
 * window the next transaction needed had closed. A failed request is better,
 * because the callers that poll (`waitForTx`, `waitUntil`, `chainTime`) retry.
 * The admin API's faucet answers once its transaction is in a block, so it
 * gets longer.
 */
const REQUEST_TIMEOUT_MS = 30_000;
const ADMIN_TIMEOUT_MS = 60_000;

type AxiosHolder = Partial<Record<"_axiosInstance" | "_adminAxiosInstance", { defaults: { timeout?: number } }>>;

function withRequestTimeouts<P extends ChainProvider>(provider: P): P {
  const holder = provider as unknown as AxiosHolder;
  if (holder._axiosInstance) holder._axiosInstance.defaults.timeout = REQUEST_TIMEOUT_MS;
  if (holder._adminAxiosInstance) holder._adminAxiosInstance.defaults.timeout = ADMIN_TIMEOUT_MS;
  return provider;
}

/**
 * Construct the chain provider described by the resolved environment. It can
 * also list a script's UTxOs by payment credential (`credentialReads`), which
 * the DAO's readers need.
 */
export function createProvider(config: ProviderConfig): ChainProvider {
  const kind = config.kind === "koios" || config.kind === "yaci" ? config.kind : "blockfrost";
  return credentialReads(withRequestTimeouts(providerOf(config)), kind);
}

function providerOf(config: ProviderConfig): ChainProvider {
  switch (config.kind) {
    case "yaci":
      // Two-arg form wires up the faucet/topup admin API when available.
      return config.adminUrl
        ? new YaciProvider(config.url, config.adminUrl)
        : new YaciProvider(config.url);
    // Every failed request of a public provider throws a redacted error: the
    // raw one carries the URL (Demeter's key is its host name) and the headers.
    case "demeter":
      // The URL form sends no project_id header; the key is in the host name.
      return strictAddressUtxos(retryRateLimited(redactHttpErrors(new BlockfrostProvider(config.url))), "blockfrost");
    case "koios":
      // Without a token the network form sends no Authorization header (the
      // URL form would send "Bearer undefined").
      // Koios names mainnet "api" (https://api.koios.rest).
      return strictAddressUtxos(
        retryRateLimited(redactHttpErrors(new KoiosProvider(config.network === "mainnet" ? "api" : config.network, config.token as string))),
        "koios",
      );
    case "blockfrost":
      return strictAddressUtxos(retryRateLimited(redactHttpErrors(new BlockfrostProvider(config.projectId))), "blockfrost");
  }
}

/**
 * What a MeshWallet reads through: the provider, without the UTxOs that carry
 * a reference script. Address reads mark those scripts by hash instead of
 * reading them (see verdict/provider.ts), Mesh's wallet decodes every script it
 * is given, and spending such a UTxO would pay for its script. The roles that
 * pay never hold one of their own (reference scripts go to the refs role or the
 * vault), so one a stranger sends them is left where it is.
 *
 * It is a CachedFetcher that keeps no address reads (`volatileTtlMs: 0`), and
 * a MeshWallet uses a CachedFetcher it is given as it is. Otherwise the wallet
 * would wrap it in a cache of its own that keeps address reads for 10 s, and a
 * builder's submit clears only the provider's cache: the next transaction,
 * built within those 10 s, would spend inputs the last one already spent.
 */
export function walletFetcher(provider: ChainProvider): IFetcher {
  const read = async (address: string, asset?: string) =>
    (await provider.fetchAddressUTxOs(address, asset)).filter((u) => !u.output.scriptRef);
  // Everything else is the provider's own, called on the provider itself.
  const filtered = new Proxy(provider, {
    get: (target, key) => {
      if (key === "fetchAddressUTxOs") return read;
      const v: unknown = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return new CachedFetcher(filtered, { volatileTtlMs: 0 }) as unknown as IFetcher;
}

/** Secrets that are not in the environment (a mnemonic read from a file), scrubbed like those that are. */
const extraSecrets = new Set<string>();

/** Have `safeErrorText` scrub `secret` as well (8 characters or more). */
export function scrubAlso(secret: string): void {
  if (secret.trim().length >= 8) extraSecrets.add(secret.trim());
}

/**
 * Error text that is safe to print or to write to a tracked file. Provider
 * errors are already reduced to their status and code (`redactHttpErrors`);
 * this also replaces URLs, the host a connection error names, anything shaped
 * like a Demeter key, and the configured provider secrets wherever they appear.
 * Koios's daily limit is said plainly.
 */
export function safeErrorText(e: unknown, vars: Record<string, string | undefined> = process.env): string {
  let text: string;
  try {
    text = typeof e === "string" ? e : e instanceof Error ? e.message : (JSON.stringify(e) ?? String(e));
  } catch {
    text = String(e);
  }
  const body = (e as { response?: { data?: unknown } } | null)?.response?.data;
  if (/tier limit/i.test(text) || (typeof body === "string" && /tier limit/i.test(body))) {
    return (
      "Koios has reached its daily limit for this IP address (about 5,000 requests a day without a token). " +
      "Set KOIOS_TOKEN, BLOCKFROST_PROJECT_ID or DEMETER_URL in .env.local, or wait until tomorrow."
    );
  }
  text = text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi, "<url>")
    .replace(/\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH)\s+[^\s"',)]+/g, "$1 <host>")
    .replace(/\bdmtr_[A-Za-z0-9_]+/gi, "<secret>");
  const secrets: string[] = [];
  // A mnemonic never appears in an error; if one ever did, it would not be printed.
  for (const k of ["MNEMONIC", "KEEPER_MNEMONIC"]) secrets.push((vars[k] ?? "").trim().split(/\s+/).join(" "));
  secrets.push(...extraSecrets);
  for (const k of ["DEMETER_URL", "BLOCKFROST_PROJECT_ID", "KOIOS_TOKEN"]) {
    const v = (vars[k] ?? "").trim();
    secrets.push(v);
    // Demeter's key is the leading label of the URL's host.
    const host = /^[a-z][a-z0-9+.-]*:\/\/([^/:?#]+)/i.exec(v)?.[1];
    if (host) secrets.push(host, host.split(".")[0]!);
  }
  for (const v of secrets.filter((x) => x.length >= 8).sort((a, b) => b.length - a.length)) {
    text = text.split(v).join("<secret>").split(v.toLowerCase()).join("<secret>");
  }
  return text;
}

/**
 * The network to build for. A public network is known by name. A local
 * devnet is described as a `customNetwork` with its own slot clock (it
 * restarts with a new genesis): its slot length and epoch length from the
 * indexer's `/genesis` when it serves one (else 1 s slots), and its start from
 * the latest block's time and slot.
 */
export async function resolveNetwork(
  env: ChainEnv,
  provider: ChainProvider,
): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci" || !(provider instanceof YaciProvider)) return env.network;

  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint (Yaci Store): keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

/**
 * Wire up a provider (chosen by `providerFromEnv`) and a
 * mnemonic-backed MeshWallet. The wallet is initialized and ready to use.
 */
export async function createWalletFromEnv(env: ChainEnv): Promise<{
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  // The wallet and the transaction builders share this one provider object:
  // MeshWallet reads its UTxOs through the provider's shared cache (kept for
  // 10 s), and a submit clears that cache, so the next build sees the UTxOs
  // the last one spent as gone.
  const provider = createProvider(env.provider);
  const wallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: walletFetcher(provider),
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
  });
  await wallet.init();
  return { wallet, provider };
}

/**
 * On a local Yaci devnet, fund an address from the built-in faucet so a fresh
 * wallet has something to spend. No-op on Blockfrost (use a pre-funded wallet
 * there). Requires YACI_ADMIN_URL, which the devnet's `just dev` publishes to
 * ../.env and its `just test` exports.
 *
 * `ada` is the amount in **ADA** (Yaci's topup unit), not lovelace.
 */
export async function topupOnDevnet(
  provider: ChainProvider,
  address: string,
  ada: string,
): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}
