// The hosted app's way to the chain: a small same-origin proxy that keeps the
// provider's key on the server.
//
//   /chain/api/v0/*            -> DEMETER_URL (or BLOCKFROST_URL), a
//                                 Blockfrost-compatible URL with its key
//   /koios/<network>/api/v1/*  -> keyless public Koios, which sends no CORS
//                                 headers to browsers (server.mjs; the Vercel
//                                 build routes only POST .../api/v1/ogmios)
//
// Used by server.mjs and by the Vercel function (scripts/vercel-output.mjs).
// Only the endpoints the app and Mesh's providers use pass, with only the
// query parameters they send, and an error never repeats the upstream URL:
// Demeter puts the key in the host name. No dependencies.
//
// The same-origin check stops other sites' pages, not scripts, which can send
// any header. Against a script, each instance also limits how often one client
// address reaches the provider (see tokenBucket). On Vercel a firewall rule is
// the stronger control, since it counts every request at the edge, across all
// instances and before the cache. Add it under Project > Firewall > Configure
// > New Rule, then Review Changes > Publish:
//
//   Name   Chain proxy
//   If     Request Path, Starts with, /chain/
//   Then   Rate Limit: Fixed Window, Time Window 60s, Request Limit 600,
//          Key IP, then Too Many Requests (429)
//
// The rule counts every request, the ones the cache answers too. An open tab
// sends 50 to 90 a minute with the 16 preprod markets (more markets, more
// reads); 600 a minute leaves room for several visitors behind one address (a
// shared network, a demo room) while cutting a script off. Rate limiting is on
// every Vercel plan; Hobby allows one such rule.

const MAX_BODY = 256 * 1024;
const KOIOS_NETWORKS = new Set(["preprod", "preview"]);
const READS = /^(genesis|(addresses|assets|blocks|epochs|txs|scripts|accounts)\/[A-Za-z0-9_/.]+)$/;
const WRITES = new Set(["tx/submit", "utils/txs/evaluate", "utils/txs/evaluate/utxos"]);
const KOIOS_PATH = /^\/api\/v1\/[a-z_]+$/;

/** The query parameters Mesh's Blockfrost provider and the app send, in this order, and their values. */
const QUERY = [
  ["page", /^[1-9]\d{0,4}$/],
  ["count", /^(?:100|[1-9]\d?)$/],
  ["order", /^(?:asc|desc)$/],
];

/**
 * Requests one client address may send on to the provider each minute, per
 * instance. A tab sends 50 to 90 a minute with the preprod markets (a page
 * load, then a refresh every 20 s, growing with the number of markets), so
 * this leaves room for several visitors behind one address.
 */
const RATE_PER_MINUTE = 600;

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
 * The query string the provider gets: page, count and order, each once and
 * well formed, in that order ("" when there are none). Every other parameter
 * is dropped. Null when one of those three is repeated or malformed.
 */
export function cleanQuery(params) {
  const out = [];
  for (const [key, valid] of QUERY) {
    const values = params.getAll(key);
    if (values.length === 0) continue;
    if (values.length > 1 || !valid.test(values[0])) return null;
    out.push(`${key}=${values[0]}`);
  }
  return out.length ? `?${out.join("&")}` : "";
}

/**
 * Where a request goes: `{ url, shared, projectId? }`; `{ status, location }`
 * to send a read to its clean query instead; or `{ status, message }` when it is
 * refused. `target` is the path and query as requested. Null when the path is
 * not the proxy's. `koios: false` refuses the Koios route; `koios: "ogmios"`
 * lets through only a POST to Koios's Ogmios evaluator (the Vercel build: the
 * live attack checks ask it when the provider refuses without naming a script).
 */
export function route(method, target, env, { koios = true } = {}) {
  const url = new URL(target, "http://localhost");
  const k = /^\/koios\/([a-z]+)(\/.*)$/.exec(url.pathname);
  if (k) {
    const ogmiosOnly = koios === "ogmios" && (k[2] !== "/api/v1/ogmios" || method !== "POST");
    if (!koios || ogmiosOnly || !KOIOS_NETWORKS.has(k[1]) || !KOIOS_PATH.test(k[2]) || !["GET", "POST"].includes(method)) {
      return { status: 404, message: "Not found" };
    }
    return { url: `https://${k[1]}.koios.rest${k[2]}${url.search}` };
  }
  if (url.pathname !== "/chain" && !url.pathname.startsWith("/chain/")) return null;
  // Mesh asks for some paths with a leading slash of their own ("/txs/…").
  const path = url.pathname.replace(/^\/chain\/api\/v0\/+/, "");
  const allowed = method === "GET" ? READS.test(path) : method === "POST" && WRITES.has(path);
  if (!allowed) return { status: 404, message: "Not found" };
  const query = cleanQuery(url.searchParams);
  if (query === null) return { status: 400, message: "Unsupported query" };
  // The host's cache keys a read by its whole URL, so a read with anything
  // else in its query is sent to the clean URL instead of to the provider:
  // made-up parameters cannot turn shared reads into provider requests.
  if (method === "GET" && query !== url.search) return { status: 308, location: `${url.pathname}${query}` };
  const base = upstreamBase(env);
  if (!base) return { status: 503, message: "No provider is configured on this server" };
  const shared = method === "GET" ? sharedSeconds(path) : 0;
  return { url: `${base}/${path}${query}`, shared, projectId: env.BLOCKFROST_PROJECT_ID?.trim() || undefined };
}

/**
 * A token bucket per key: each key holds up to `perMinute` requests and earns
 * them back at `perMinute` a minute. `take(key)` spends one and answers 0, or
 * the seconds to wait for the next. It keeps at most `maxKeys` keys and drops
 * the one unseen the longest. `perMinute` 0 lets everything through.
 */
export function tokenBucket({ perMinute, maxKeys = 10_000, now = Date.now }) {
  const buckets = new Map();
  return (key) => {
    if (!(perMinute > 0)) return 0;
    const t = now();
    let b = buckets.get(key);
    if (b) {
      b.tokens = Math.min(perMinute, b.tokens + ((t - b.at) * perMinute) / 60_000);
      b.at = t;
      buckets.delete(key);
    } else {
      if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value);
      b = { tokens: perMinute, at: t };
    }
    buckets.set(key, b);
    if (b.tokens < 1) return Math.ceil(((1 - b.tokens) * 60) / perMinute);
    b.tokens -= 1;
    return 0;
  };
}

/** CHAIN_RATE_PER_MINUTE, or the default; 0 turns the limit off. */
export function ratePerMinute(env) {
  const raw = env.CHAIN_RATE_PER_MINUTE?.trim();
  if (raw && /^\d+$/.test(raw)) return Number(raw);
  return RATE_PER_MINUTE;
}

/**
 * The key one client is counted under: its IPv4 address, or the /64 network
 * of its IPv6 address (one subscriber holds a whole /64).
 */
export function addressKey(ip) {
  const a = String(ip ?? "").trim().toLowerCase().split("%")[0];
  const v4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (v4) return v4[1];
  if (!/^[0-9a-f:.]+$/.test(a) || !a.includes(":")) return a || "unknown";
  let groups = a.split(":");
  if (a.includes("::")) {
    const [head, tail] = a.split("::");
    const h = head ? head.split(":") : [];
    const t = tail ? tail.split(":") : [];
    groups = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  }
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/**
 * The client's address. Behind a proxy that sets X-Forwarded-For (Vercel
 * replaces any value the client sent with the address it sees), the last
 * entry is the one that proxy added; otherwise the header is the client's own
 * and only the socket counts.
 */
export function clientAddress(req, trustForwarded) {
  if (trustForwarded) {
    const raw = req.headers["x-forwarded-for"];
    const list = (Array.isArray(raw) ? raw.join(",") : raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (list.length) return list[list.length - 1];
  }
  return req.socket?.remoteAddress ?? "";
}

const defaultLimiter = tokenBucket({ perMinute: ratePerMinute(process.env) });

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

/**
 * Answer a proxied request; false when the path is not the proxy's.
 * `trustForwarded`: count clients by X-Forwarded-For (only behind a proxy
 * that sets it). `koios: false` refuses the Koios route; `"ogmios"` keeps
 * only its Ogmios evaluator.
 */
export async function handleChain(
  req,
  res,
  { env = process.env, fetchImpl = fetch, target = req.url ?? "/", limiter = defaultLimiter, trustForwarded = false, koios = true } = {},
) {
  const method = req.method ?? "GET";
  const to = route(method, target, env, { koios });
  if (to === null) return false;
  const plain = (status, message, extra = {}) => {
    res.writeHead(status, { "content-type": "text/plain", "cache-control": "no-store", ...extra });
    res.end(message);
    return true;
  };
  if (to.location) return plain(to.status, "Moved", { location: to.location });
  if (to.status) return plain(to.status, to.message);
  // Browsers send this header on every request and pages cannot change it.
  if (req.headers["sec-fetch-site"] !== "same-origin") return plain(403, "This proxy serves its own pages only");
  const wait = limiter(addressKey(clientAddress(req, trustForwarded)));
  if (wait > 0) return plain(429, "Too many requests. Try again in a few seconds.", { "retry-after": String(wait) });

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
