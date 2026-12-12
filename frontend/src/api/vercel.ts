// The build-for-me endpoint as a Node request handler, for the Vercel
// function scripts/vercel-api.mjs bundles (POST /api/build, docs/api.md).
//
// It reads the chain through the same Blockfrost-compatible provider as the
// /chain proxy (the project's DEMETER_URL or BLOCKFROST_URL), directly, not
// through the proxy. Reads every caller shares (the market, its pools, the
// book, S_M) are kept for a few seconds; the caller's own UTxOs are read
// fresh; the reference scripts once per instance. A build costs the provider
// about 6 requests when nothing is kept, 2 when the market was read a moment
// ago. Errors are reduced to their status before anything sees them
// (redactHttpErrors), and the provider's URL is scrubbed from every answer.

import { BlockfrostProvider, CachedFetcher, TxBuilder, type UTxO } from "@meshsdk/core";
import { buildIntent, redactHttpErrors, refsFromRecord, retryRateLimited, type ScriptRefs, strictAddressUtxos } from "verdict-off-chain";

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

/** The client address: Vercel sets X-Forwarded-For to the address it sees, replacing what the client sent. */
function clientIp(req: NodeRequest): string {
  const fwd = req.headers["x-forwarded-for"];
  const nearest = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim();
  return nearest || req.socket?.remoteAddress || "unknown";
}

async function readBody(req: NodeRequest): Promise<string | null> {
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

/** The handler for an environment: refuses every build when no provider or deployment is configured. */
export function createNodeHandler(env: Env) {
  const base = upstreamBase(env);
  const record = deployment;
  if (!base || !record) {
    const why = !record ? "This build has no deployment record." : "The build server has no chain provider configured.";
    return async (_req: NodeRequest, res: NodeResponse) => {
      res.writeHead(503, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: why }));
    };
  }
  const provider = strictAddressUtxos(retryRateLimited(redactHttpErrors(new BlockfrostProvider(base))), "blockfrost");
  const shared = new CachedFetcher(provider, { volatileTtlMs: SHARED_READ_MS });
  const { scripts } = scriptsFor(record);
  const builder = new TxBuilder({ network: parseNetwork(record.network), provider });
  let refs: Promise<ScriptRefs> | null = null;
  let tip: { at: number; value: Promise<number> } | null = null;
  const host = new URL(base).host;

  const handle = createBuildHandler({
    secrets: [base, host],
    build: (intent) =>
      buildIntent(
        {
          scripts,
          fetcher: shared,
          callerUtxos: (address: string): Promise<UTxO[]> => provider.fetchAddressUTxOs(address),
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
    try {
      const body = req.method === "POST" ? await readBody(req) : "";
      answer =
        body === null
          ? { status: 413, headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify({ error: `An intent is at most ${MAX_BODY_BYTES} bytes` }) }
          : await handle({ method: req.method ?? "GET", contentType: header(req, "content-type"), body, ip: clientIp(req) });
    } catch {
      answer = { status: 500, headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify({ error: "The request could not be served" }) };
    }
    res.writeHead(answer.status, { "cache-control": "no-store", ...answer.headers });
    res.end(answer.body);
  };
}
