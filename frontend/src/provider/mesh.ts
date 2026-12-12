// Builds a Mesh provider from a ProviderChoice and checks it is reachable
// and on the expected network.

import { BlockfrostProvider, KoiosProvider } from "@meshsdk/core";
import { retryRateLimited, strictAddressUtxos } from "verdict-off-chain";
import { shareReads } from "./reads";
import type { ProviderChoice } from "./resolve";

export type MeshProvider = BlockfrostProvider | KoiosProvider;

type KoiosNetwork = "api" | "preview" | "preprod";

// KoiosProvider(network, token?) sends an Authorization header only when a
// token string is passed; the typed overload requires one, so keyless use
// goes through this narrower signature.
const KoiosCtor = KoiosProvider as unknown as new (network: KoiosNetwork, token?: string) => KoiosProvider;

export interface ProviderOptions {
  /** Same-origin base to reach Koios through (e.g. `${origin}/koios`), or null for direct. */
  koiosProxyBase?: string | null;
}

export function koiosNetwork(c: ProviderChoice): KoiosNetwork {
  return c.network === "mainnet" ? "api" : c.network;
}

/**
 * The provider for a choice. Its address reads throw when the provider fails
 * (Mesh answers them with an empty list on any error, so a rate limit would
 * read as "market not found"); see `strictAddressUtxos`. Requests refused for
 * coming too fast are retried (`retryRateLimited`), and identical reads made
 * together share one request (`shareReads`).
 */
export function createMeshProvider(c: ProviderChoice, opts: ProviderOptions = {}): MeshProvider {
  return shareReads(baseProvider(c, opts));
}

function baseProvider(c: ProviderChoice, opts: ProviderOptions): MeshProvider {
  switch (c.kind) {
    case "blockfrost-url":
      // Blockfrost-compatible endpoint with any key embedded in the URL
      // (Demeter). Mesh treats an http(s) first argument as the base URL.
      return strictAddressUtxos(retryRateLimited(new BlockfrostProvider(c.url)), "blockfrost");
    case "blockfrost":
      return strictAddressUtxos(retryRateLimited(new BlockfrostProvider(c.projectId)), "blockfrost");
    case "koios": {
      const net = koiosNetwork(c);
      const p = c.token ? new KoiosProvider(net, c.token) : new KoiosCtor(net);
      if (opts.koiosProxyBase) {
        // Same requests, same headers; only the base URL changes.
        const ax = (p as unknown as { _axiosInstance?: { defaults: { baseURL?: string } } })._axiosInstance;
        if (ax) ax.defaults.baseURL = `${opts.koiosProxyBase}/${net}/api/v1`;
      }
      return strictAddressUtxos(retryRateLimited(p), "koios");
    }
  }
}

export interface ProviderHealth {
  ok: boolean;
  networkMagic: number | null;
  message: string;
}

/** Reads the genesis parameters and reports the network magic. */
export async function checkProvider(c: ProviderChoice, p: MeshProvider, expectedMagic: number): Promise<ProviderHealth> {
  try {
    let magic: number | null = null;
    if (c.kind === "koios") {
      const g = (await p.get("genesis")) as Array<{ networkmagic?: string | number }>;
      magic = g?.[0]?.networkmagic !== undefined ? Number(g[0].networkmagic) : null;
    } else {
      const g = (await p.get("genesis")) as { network_magic?: number };
      magic = typeof g?.network_magic === "number" ? g.network_magic : null;
    }
    if (magic !== null && magic !== expectedMagic) {
      return { ok: false, networkMagic: magic, message: `Provider is on network magic ${magic}, expected ${expectedMagic}.` };
    }
    return { ok: true, networkMagic: magic, message: "Connected." };
  } catch (e) {
    let message = describeProviderError(e);
    if (c.kind === "koios" && /could not reach/i.test(message)) {
      message = "Koios could not be read from this page (it does not send CORS headers). Run the dev server, which proxies it, or add a Blockfrost or Demeter key in Settings.";
    }
    return { ok: false, networkMagic: null, message };
  }
}

export function describeProviderError(e: unknown): string {
  const text = typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e);
  const body = (e as { response?: { data?: unknown } } | null)?.response?.data;
  if (typeof body === "string" && /tier limit/i.test(body)) {
    // Koios's public tier counts requests per IP address per day.
    return "Keyless Koios has reached its daily limit for this IP address (about 5,000 requests). Add a Koios token, a Blockfrost project id or a Demeter URL in Settings.";
  }
  if (/40[13]/.test(text) || /project_id|forbidden|unauthori[sz]ed/i.test(text)) {
    return "The provider refused the key. Check it in Settings.";
  }
  if (/429/.test(text)) return "The provider is rate-limiting requests. Wait a minute, or add a key in Settings.";
  if (/network error|failed to fetch|ERR_NETWORK|ENOTFOUND/i.test(text)) {
    return "Could not reach the provider. Check the URL and your connection.";
  }
  return text.length > 200 ? text.slice(0, 200) + "…" : text;
}
