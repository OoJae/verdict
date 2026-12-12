// The hosted app's way to the chain: a small same-origin proxy that keeps the
// provider's key on the server.
//
//   /chain/api/v0/*            -> DEMETER_URL (or BLOCKFROST_URL), a
//                                 Blockfrost-compatible URL with its key
//   /koios/<network>/api/v1/*  -> keyless public Koios, which sends no CORS
//                                 headers to browsers
//
// Used by server.mjs and by the Vercel function (scripts/vercel-output.mjs).
// Only the endpoints the app and Mesh's providers use pass, only from pages of
// this origin, and an error never repeats the upstream URL: Demeter puts the
// key in the host name. No dependencies.

const MAX_BODY = 256 * 1024;
const KOIOS_NETWORKS = new Set(["preprod", "preview"]);
const READS = /^(genesis|(addresses|assets|blocks|epochs|txs|scripts|accounts)\/[A-Za-z0-9_/.]+)$/;
const WRITES = new Set(["tx/submit", "utils/txs/evaluate", "utils/txs/evaluate/utxos"]);
const KOIOS_PATH = /^\/api\/v1\/[a-z_]+$/;

/**
 * How long a host's shared cache (Vercel's, say) may reuse a successful read,
 * in seconds: scripts and genesis never change, a transaction's content only
 * with a rollback, and everything else for a moment, so visitors who load the
 * same page together cost the provider one request. Browsers keep nothing.
 */
export function sharedSeconds(path) {
  if (path === "genesis" || path.startsWith("scripts/")) return 86_400;
  if (path.startsWith("txs/")) return 60;
  return 3;
}

/** The configured Blockfrost-compatible base (no trailing slash), or null. */
export function upstreamBase(env) {
  const raw = (env.DEMETER_URL ?? env.BLOCKFROST_URL ?? "").trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const path = u.pathname.replace(/\/+$/, "") || "/api/v0";
    return `${u.protocol}//${u.host}${path}`;
  } catch {
    return null;
  }
}

/**
 * Where a request goes: `{ url, projectId? }`, or `{ status, message }` when
 * it is refused. `target` is the path and query as requested. Null when the
 * path is not the proxy's.
 */
export function route(method, target, env) {
  const url = new URL(target, "http://localhost");
  const koios = /^\/koios\/([a-z]+)(\/.*)$/.exec(url.pathname);
  if (koios) {
    if (!KOIOS_NETWORKS.has(koios[1]) || !KOIOS_PATH.test(koios[2]) || !["GET", "POST"].includes(method)) {
      return { status: 404, message: "Not found" };
    }
    return { url: `https://${koios[1]}.koios.rest${koios[2]}${url.search}` };
  }
  if (url.pathname !== "/chain" && !url.pathname.startsWith("/chain/")) return null;
  // Mesh asks for some paths with a leading slash of their own ("/txs/…").
  const path = url.pathname.replace(/^\/chain\/api\/v0\/+/, "");
  const allowed = method === "GET" ? READS.test(path) : method === "POST" && WRITES.has(path);
  if (!allowed) return { status: 404, message: "Not found" };
  const base = upstreamBase(env);
  if (!base) return { status: 503, message: "No provider is configured on this server" };
  const shared = method === "GET" ? sharedSeconds(path) : 0;
  return { url: `${base}/${path}${url.search}`, shared, projectId: env.BLOCKFROST_PROJECT_ID?.trim() || undefined };
}

async function readBody(req) {
  // Some hosts hand over a body they have already read.
  if (Buffer.isBuffer(req.body)) return req.body;
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) return null;
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

/** Answer a proxied request; false when the path is not the proxy's. */
export async function handleChain(req, res, { env = process.env, fetchImpl = fetch, target = req.url ?? "/" } = {}) {
  const method = req.method ?? "GET";
  const to = route(method, target, env);
  if (to === null) return false;
  const plain = (status, message) => {
    res.writeHead(status, { "content-type": "text/plain", "cache-control": "no-store" });
    res.end(message);
    return true;
  };
  if (to.status) return plain(to.status, to.message);
  // Browsers send this header on every request and pages cannot change it.
  if (req.headers["sec-fetch-site"] !== "same-origin") return plain(403, "This proxy serves its own pages only");

  const headers = { accept: "application/json" };
  if (req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];
  if (to.projectId) headers.project_id = to.projectId;
  let body;
  if (method === "POST") {
    body = await readBody(req);
    if (body === null) return plain(413, "Request body too large");
  }
  try {
    const up = await fetchImpl(to.url, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(25_000) });
    const data = Buffer.from(await up.arrayBuffer());
    res.writeHead(up.status, {
      "content-type": up.headers.get("content-type") ?? "application/json",
      "cache-control": up.status === 200 && to.shared ? `public, max-age=0, s-maxage=${to.shared}` : "no-store",
    });
    res.end(data);
  } catch {
    return plain(502, "The chain provider did not answer");
  }
  return true;
}
