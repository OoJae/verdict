// The build-for-me endpoint as a Node request handler (POST /api/build,
// docs/api.md): the Vercel function scripts/vercel-api.mjs bundles, and the
// same bundle under server.mjs (`npm run build:api`).
//
// It reads the chain through the same Blockfrost-compatible provider as the
// /chain proxy (the project's DEMETER_URL or BLOCKFROST_URL), directly, not
// through the proxy. Reads every caller shares (the market, its pools, the
// book, S_M) are kept for a few seconds; the caller's own UTxOs are read
// fresh; the reference scripts once per instance. A build costs the provider
// about 6 requests when nothing is kept, 2 when the market was read a moment
// ago. The caller's address is read up to MAX_CALLER_UTXOS: a crowded
// address is refused rather than read without end. Errors are reduced to
// their status before anything sees them (redactHttpErrors), and the
// provider's URL, its host and the host's first label (Demeter puts the key
// there) are scrubbed from every answer.

import { BlockfrostProvider, CachedFetcher, TxBuilder, type UTxO } from "@meshsdk/core";
import {
  AddressTooLargeError,
  buildIntent,
  IntentError,
  redactHttpErrors,
  refsFromRecord,
  retryRateLimited,
  type ScriptRefs,
  strictAddressUtxos,
} from "verdict-off-chain";

import { scriptsFor } from "../data/chain/scripts";
import { deployment } from "../deployments";
import { parseNetwork } from "../provider/resolve";
import { type ApiResponse, createBuildHandler, MAX_BODY_BYTES } from "./build";

type Env = Record<string, string | undefined>;
type NodeRequest = AsyncIterable<Uint8Array> & {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string };
};
type NodeResponse = { writeHead(status: number, headers: Record<string, string>): unknown; end(body?: string): void };

/** How long shared reads are kept (ms): a market changes at most once a block. */
export const SHARED_READ_MS = 5_000;
/** Pages of 100 UTxOs read from a caller's address at most. */
export const MAX_CALLER_UTXO_PAGES = 3;
/** The most UTxOs read from a caller's address: a crowded address is refused, not read without end. */
export const MAX_CALLER_UTXOS = MAX_CALLER_UTXO_PAGES * 100;
/** How long a request may take to send its body (ms). */
export const BODY_TIMEOUT_MS = 10_000;

/** The configured Blockfrost-compatible base (no trailing slash), or null; as chain-proxy.mjs reads it. */
export function upstreamBase(env: Env): string | null {
  const raw = (env.DEMETER_URL ?? env.BLOCKFROST_URL ?? "").trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    const path = u.pathname.replace(/\/+$/, "") || "/api/v0";
    return `${u.protocol}//${u.host}${path}`;
  } catch {
    return null;
  }
}

/**
 * The client address. Vercel sets X-Forwarded-For to the address it sees,
 * replacing what the client sent, so it may be trusted there; under
 * server.mjs only with TRUST_PROXY, behind a proxy that sets it.
 */
function clientIp(req: NodeRequest, trustForwarded: boolean): string {
  const fwd = trustForwarded ? req.headers["x-forwarded-for"] : undefined;
  const nearest = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim();
  return nearest || req.socket?.remoteAddress || "unknown";
}

class BodyTimeout extends Error {}

async function readBody(req: NodeRequest, timeoutMs: number): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new BodyTimeout()), timeoutMs)));
  try {
    return await Promise.race([readAll(req), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function readAll(req: NodeRequest): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(c);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  return new TextDecoder().decode(all);
}

const header = (req: NodeRequest, name: string) => {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
};

/** The strings no answer may carry: the provider's base URL, its host, and the host's first label when it is long enough to be a key. */
export function secretsOf(base: string): string[] {
  const host = new URL(base).host;
  const label = host.split(".")[0] ?? "";
  return [base, host, ...(label.length >= 16 ? [label] : [])];
}

/** Answers the host writes itself carry the build handler's CORS header, so a page that called can read why. */
const PLAIN_HEADERS = { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" };

export type NodeHandlerOptions = {
  /** Count clients by X-Forwarded-For (Vercel: yes; server.mjs: only with TRUST_PROXY). */
  trustForwarded?: boolean;
  bodyTimeoutMs?: number;
};

/** The handler for an environment: refuses every build when no provider or deployment is configured. */
export function createNodeHandler(env: Env, opts: NodeHandlerOptions = {}) {
  const trustForwarded = opts.trustForwarded ?? /^(1|true|yes)$/i.test(env.TRUST_PROXY?.trim() ?? "");
  const bodyTimeoutMs = opts.bodyTimeoutMs ?? BODY_TIMEOUT_MS;
  const base = upstreamBase(env);
  const record = deployment;
  if (!base || !record) {
    const why = !record ? "This build has no deployment record." : "The build server has no chain provider configured.";
    return async (_req: NodeRequest, res: NodeResponse) => {
      res.writeHead(503, { ...PLAIN_HEADERS, "cache-control": "no-store" });
      res.end(JSON.stringify({ error: why }));
    };
  }
  const provider = strictAddressUtxos(retryRateLimited(redactHttpErrors(new BlockfrostProvider(base))), "blockfrost");
  // The caller's address is anyone's choice: read at most MAX_CALLER_UTXO_PAGES pages of it.
  const callers = strictAddressUtxos(retryRateLimited(redactHttpErrors(new BlockfrostProvider(base))), "blockfrost", { maxPages: MAX_CALLER_UTXO_PAGES });
  const shared = new CachedFetcher(provider, { volatileTtlMs: SHARED_READ_MS });
  const { scripts } = scriptsFor(record);
  const builder = new TxBuilder({ network: parseNetwork(record.network), provider });
  let refs: Promise<ScriptRefs> | null = null;
  let tip: { at: number; value: Promise<number> } | null = null;
  const handle = createBuildHandler({
    secrets: secretsOf(base),
    build: (intent) =>
      buildIntent(
        {
          scripts,
          fetcher: shared,
          callerUtxos: (address: string): Promise<UTxO[]> =>
            callers.fetchAddressUTxOs(address).catch((e: unknown) => {
              if (e instanceof AddressTooLargeError) {
                throw new IntentError(
                  `The address holds ${MAX_CALLER_UTXOS} UTxOs or more; this server reads at most ${MAX_CALLER_UTXOS - 1}. Build from an address with fewer, or build locally with the SDK.`,
                );
              }
              throw e;
            }),
          builder,
          refs: () => {
            refs ??= refsFromRecord(shared, record).catch((e: unknown) => {
              refs = null;
              throw e;
            });
            return refs;
          },
          now: () => {
            const t = Date.now();
            if (!tip || t - tip.at > SHARED_READ_MS) {
              const value = (provider.get("blocks/latest") as Promise<{ time?: number }>).then((b) => {
                const s = Number(b?.time);
                if (!Number.isFinite(s)) throw new Error("no tip");
                return s * 1000;
              });
              value.catch(() => (tip = null));
              tip = { at: t, value };
            }
            return tip.value;
          },
        },
        intent,
      ),
  });

  return async (req: NodeRequest, res: NodeResponse) => {
    let answer: ApiResponse;
    const plain = (status: number, error: string): ApiResponse => ({ status, headers: PLAIN_HEADERS, body: JSON.stringify({ error }) });
    try {
      const body = req.method === "POST" ? await readBody(req, bodyTimeoutMs) : "";
      answer =
        body === null
          ? plain(413, `An intent is at most ${MAX_BODY_BYTES} bytes`)
          : await handle({ method: req.method ?? "GET", contentType: header(req, "content-type"), body, ip: clientIp(req, trustForwarded) });
    } catch (e) {
      answer = e instanceof BodyTimeout ? plain(408, "The intent took too long to arrive") : plain(500, "The request could not be served");
    }
    res.writeHead(answer.status, { "cache-control": "no-store", ...answer.headers });
    res.end(answer.body);
  };
}
