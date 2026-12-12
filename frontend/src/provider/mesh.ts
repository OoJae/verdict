// Builds a Mesh provider from a ProviderChoice and checks it is reachable
// and on the expected network.

import { BlockfrostProvider, KoiosProvider } from "@meshsdk/core";
import { credentialReads, retryRateLimited, strictAddressUtxos } from "verdict-off-chain";
import { httpErrorInfo, shortHttpError } from "./httpError";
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
 * together share one request (`shareReads`). It also lists a script's UTxOs
 * by payment credential (`credentialReads`), which the DAO's polls need.
 */
export function createMeshProvider(c: ProviderChoice, opts: ProviderOptions = {}): MeshProvider {
  return shareReads(credentialReads(baseProvider(c, opts), c.kind === "koios" ? "koios" : "blockfrost"));
}

/**
 * How long one request may wait for an answer. Mesh's providers set no
 * timeout, so a read on a stalled connection left a page on "Loading…" for
 * minutes. A failed read says so, and the page reads again. The same limit
 * as the CLI's (off-chain/src/node.ts). Every read of the provider goes
 * through this one HTTP client, `credentialReads` and the strict address
 * reads included.
 */
export const REQUEST_TIMEOUT_MS = 30_000;

type AxiosDefaults = { _axiosInstance?: { defaults: { baseURL?: string; timeout?: number } } };

function withTimeout<P extends MeshProvider>(p: P): P {
  const ax = (p as unknown as AxiosDefaults)._axiosInstance;
  if (ax) ax.defaults.timeout = REQUEST_TIMEOUT_MS;
  return p;
}

function baseProvider(c: ProviderChoice, opts: ProviderOptions): MeshProvider {
  switch (c.kind) {
    case "blockfrost-url":
      // Blockfrost-compatible endpoint with any key embedded in the URL
      // (Demeter). Mesh treats an http(s) URL given to its constructor as the base URL.
      return strictAddressUtxos(retryRateLimited(withTimeout(new BlockfrostProvider(c.url))), "blockfrost");
    case "blockfrost":
      return strictAddressUtxos(retryRateLimited(withTimeout(new BlockfrostProvider(c.projectId))), "blockfrost");
    case "koios": {
      const net = koiosNetwork(c);
      const p = withTimeout(c.token ? new KoiosProvider(net, c.token) : new KoiosCtor(net));
      if (opts.koiosProxyBase) {
        // Same requests, same headers; only the base URL changes.
        const ax = (p as unknown as AxiosDefaults)._axiosInstance;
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
    let message = describeProviderError(e, { ownProxy: isOwnProxy(c) });
    if (c.kind === "koios" && /could not reach/i.test(message)) {
      message = "Koios could not be read from this page (it does not send CORS headers). Run the dev server, which proxies it, or add a Blockfrost or Demeter key in Settings.";
    }
    return { ok: false, networkMagic: null, message };
  }
}

/**
 * True when the provider is the proxy of the server that hosts this page
 * (chain-proxy.mjs, at `<origin>/chain`): it holds the key, and it serves
 * only requests a browser marks as coming from this site.
 */
export function isOwnProxy(c: ProviderChoice, origin: string | undefined = globalThis.location?.origin): boolean {
  if (c.kind !== "blockfrost-url" || !origin) return false;
  try {
    const u = new URL(c.url);
    return u.origin === origin && (u.pathname === "/chain" || u.pathname.startsWith("/chain/"));
  } catch {
    return false;
  }
}

/** What chain-proxy.mjs answers a request no page of this site made (no Sec-Fetch-Site: same-origin). */
const PROXY_REFUSAL = /serves its own pages only/i;

export const PROXY_BROWSER_MESSAGE =
  "This browser did not identify the request as coming from this site; try a current browser.";

export interface DescribeOptions {
  /** The provider is this site's own /chain proxy (see `isOwnProxy`). */
  ownProxy?: boolean;
}

/** A request that got no answer within REQUEST_TIMEOUT_MS: axios's message, or its code once the SDK redacted it. */
const TIMED_OUT = /timeout of \d+ms exceeded|\bECONNABORTED\b|\bETIMEDOUT\b/;

export const TIMEOUT_MESSAGE = `The chain provider did not answer within ${REQUEST_TIMEOUT_MS / 1000} s. It may be busy; try again.`;

/** A provider failure in a sentence: its message and status, never its headers. */
export function describeProviderError(e: unknown, opts: DescribeOptions = {}): string {
  const info = httpErrorInfo(e);
  const body = typeof info.body === "string" ? info.body : "";
  const text = `${info.message} ${body}`;
  if (/tier limit/i.test(text)) {
    // Koios's public tier counts requests per IP address per day.
    return "Keyless Koios has reached its daily limit for this IP address (about 5,000 requests). Add a Koios token, a Blockfrost project id or a Demeter URL in Settings.";
  }
  const refused = info.status === 401 || info.status === 403 || (info.status === null && /project_id|forbidden|unauthori[sz]ed/i.test(text));
  if (refused) {
    if (PROXY_REFUSAL.test(text)) return PROXY_BROWSER_MESSAGE;
    if (opts.ownProxy) {
      // The proxy passes the upstream's answer on: a refused key is the server's, not the visitor's.
      return /project|token|key/i.test(text) ? "This site's chain provider refused the site's key. Try again later." : PROXY_BROWSER_MESSAGE;
    }
    return "The provider refused the key. Check it in Settings.";
  }
  if (info.status === 429) return "The provider is rate-limiting requests. Wait a minute, or add a key in Settings.";
  if (info.status === null && TIMED_OUT.test(text)) return TIMEOUT_MESSAGE;
  if (info.status === null && /network error|failed to fetch|ERR_NETWORK|ENOTFOUND/i.test(text)) {
    return "Could not reach the provider. Check the URL and your connection.";
  }
  return shortHttpError(e);
}
