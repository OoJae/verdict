// Provider selection. Pure (no Mesh, no import.meta) so it is unit-tested.
//
// Order:
//   1. A key or URL saved in the Settings modal (localStorage).
//   2. VITE_* build-time variables:
//        VITE_BLOCKFROST_URL         Blockfrost-compatible URL, key in the
//                                    host (Demeter) or none needed, or the
//                                    path of this server's proxy ("/chain")
//        VITE_BLOCKFROST_PROJECT_ID  classic Blockfrost project id
//        VITE_KOIOS_TOKEN            Koios bearer token
//   3. Keyless public Koios for the configured network.

export type Network = "preprod" | "preview" | "mainnet";

export type ProviderKind = "blockfrost-url" | "blockfrost" | "koios";

/** What the Settings modal stores. `value` may be empty for keyless Koios. */
export interface StoredProvider {
  kind: ProviderKind;
  value: string;
}

export interface ProviderEnv {
  VITE_BLOCKFROST_URL?: string;
  VITE_BLOCKFROST_PROJECT_ID?: string;
  VITE_KOIOS_TOKEN?: string;
}

export type ProviderSource = "settings" | "env" | "default";

export type ProviderChoice =
  | { kind: "blockfrost-url"; url: string; source: ProviderSource; network: Network }
  | { kind: "blockfrost"; projectId: string; source: ProviderSource; network: Network }
  | { kind: "koios"; token: string | null; source: ProviderSource; network: Network };

export const STORAGE_KEY = "verdict.provider";

export function parseNetwork(v: string | undefined): Network {
  return v === "preview" || v === "mainnet" ? v : "preprod";
}

/** Guess what a pasted key or URL is. */
export function detectKind(value: string): ProviderKind | null {
  const v = value.trim();
  if (!v) return null;
  if (/^https?:\/\//i.test(v)) return "blockfrost-url";
  if (/^(mainnet|preprod|preview)[A-Za-z0-9]{20,}$/.test(v)) return "blockfrost";
  if (/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(v)) return "koios"; // JWT
  return null;
}

/**
 * A path such as "/chain" names the proxy of the server that hosts the page
 * (chain-proxy.mjs), which keeps the key: "<origin>/chain/api/v0". Anything
 * else is returned as it is.
 */
export function sameOriginUrl(v: string | undefined, origin: string | undefined): string | undefined {
  const path = v?.trim();
  if (!path || !/^\/[a-z]+$/.test(path)) return v;
  return origin ? `${origin}${path}/api/v0` : undefined;
}

/** Normalise a Blockfrost-compatible base URL: no trailing slash, /api/v0 when no path. */
export function normaliseBlockfrostUrl(url: string): string {
  const u = new URL(url.trim());
  let path = u.pathname.replace(/\/+$/, "");
  if (path === "") path = "/api/v0";
  return `${u.protocol}//${u.host}${path}`;
}

/** Returns a user-facing problem with a stored entry, or null when it is usable. */
export function validateStored(s: StoredProvider, network: Network): string | null {
  const v = s.value.trim();
  switch (s.kind) {
    case "blockfrost-url": {
      if (!v) return "Enter a Blockfrost-compatible URL.";
      let u: URL;
      try {
        u = new URL(v);
      } catch {
        return "That is not a valid URL.";
      }
      if (u.protocol !== "https:" && u.hostname !== "localhost" && u.hostname !== "127.0.0.1") {
        return "Use an https:// URL.";
      }
      const other = (["mainnet", "preprod", "preview"] as const).filter((n) => n !== network);
      if (other.some((n) => u.hostname.includes(n))) {
        return `This URL looks like a ${other.find((n) => u.hostname.includes(n))} endpoint; this app runs on ${network}.`;
      }
      return null;
    }
    case "blockfrost":
      if (!v) return "Enter a Blockfrost project id.";
      if (!/^[A-Za-z0-9]+$/.test(v)) return "A project id contains only letters and digits.";
      if (!v.startsWith(network)) return `A ${network} project id starts with "${network}".`;
      return null;
    case "koios":
      return null; // token optional
  }
}

function fromStored(s: StoredProvider, network: Network): ProviderChoice {
  const v = s.value.trim();
  switch (s.kind) {
    case "blockfrost-url":
      return { kind: "blockfrost-url", url: normaliseBlockfrostUrl(v), source: "settings", network };
    case "blockfrost":
      return { kind: "blockfrost", projectId: v, source: "settings", network };
    case "koios":
      return { kind: "koios", token: v || null, source: "settings", network };
  }
}

export function resolveProvider(
  stored: StoredProvider | null,
  env: ProviderEnv,
  network: Network,
): ProviderChoice {
  if (stored && validateStored(stored, network) === null) return fromStored(stored, network);

  const url = env.VITE_BLOCKFROST_URL?.trim();
  if (url) {
    try {
      return { kind: "blockfrost-url", url: normaliseBlockfrostUrl(url), source: "env", network };
    } catch {
      // fall through to the next option
    }
  }
  const pid = env.VITE_BLOCKFROST_PROJECT_ID?.trim();
  if (pid) return { kind: "blockfrost", projectId: pid, source: "env", network };
  const tok = env.VITE_KOIOS_TOKEN?.trim();
  if (tok) return { kind: "koios", token: tok, source: "env", network };
  return { kind: "koios", token: null, source: "default", network };
}

/** Hide everything but a few characters of a secret. */
export function maskSecret(s: string): string {
  if (s.length <= 8) return "••••";
  return `${s.slice(0, 4)}••••${s.slice(-3)}`;
}

/** A URL with any key-looking host label masked (Demeter puts the key in the host). */
export function maskUrl(url: string): string {
  try {
    const u = new URL(url);
    const labels = u.hostname.split(".");
    const masked = labels.map((l, i) => (i === 0 && labels.length > 2 && l.length >= 16 ? maskSecret(l) : l));
    return `${u.protocol}//${masked.join(".")}${u.pathname}`;
  } catch {
    return "invalid URL";
  }
}

export function describeProvider(c: ProviderChoice): string {
  switch (c.kind) {
    case "blockfrost-url":
      return `Blockfrost API at ${maskUrl(c.url)}`;
    case "blockfrost":
      return `Blockfrost (project ${maskSecret(c.projectId)})`;
    case "koios":
      return c.token ? `Koios ${c.network} (token ${maskSecret(c.token)})` : `Koios ${c.network} (public, keyless)`;
  }
}

export function sourceLabel(s: ProviderSource): string {
  return s === "settings" ? "Settings" : s === "env" ? "Environment" : "Default";
}

export function loadStored(storage: Pick<Storage, "getItem"> | undefined): StoredProvider | null {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<StoredProvider>;
    if (v && (v.kind === "blockfrost-url" || v.kind === "blockfrost" || v.kind === "koios") && typeof v.value === "string") {
      return { kind: v.kind, value: v.value };
    }
  } catch {
    // ignore malformed storage
  }
  return null;
}
