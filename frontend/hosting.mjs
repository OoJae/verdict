// What both hosts send: the headers on every response, the Vercel routes
// (scripts/vercel-output.mjs) and the Node server's handler (server.mjs). No
// dependencies.

import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, posix, resolve, sep } from "node:path";

import { handleChain } from "./chain-proxy.mjs";

/**
 * The page may run only its own script (and compile WebAssembly: Mesh
 * evaluates scripts locally), and talk to its own origin, the two price
 * sources the resolution panel reads, and any https provider, since Settings
 * lets a visitor name their own. React sets inline styles; wallets give their
 * icons as data: URLs. No page may frame it.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self' https://api.kraken.com https://api.exchange.coinbase.com https:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "object-src 'none'",
  "form-action 'none'",
].join("; ");

/** Headers for every response, page or not. */
export const SECURITY_HEADERS = {
  "content-security-policy": CONTENT_SECURITY_POLICY,
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
};

/** Built files under /assets/ and /app/assets/ carry a content hash in their names. */
export const IMMUTABLE = "public, max-age=31536000, immutable";

/**
 * The site, as the build writes it into dist/:
 *   index.html, assets/          the landing page (vite.landing.config.ts)
 *   brand.html                   the brand sheet, served at /brand
 *   app/index.html, app/assets/  the app (vite.config.ts, base /app/)
 *   favicon.svg, og.png, …       the landing's public files
 *
 * The Vercel routes (Build Output API v3). Every response gets the security
 * headers; /chain goes to the proxy function; /api/build to the build
 * function (src/api/vercel.ts, and nothing else under /api); /app is redirected to the app's
 * address, /app/ (the Node server keeps the query; whether Vercel's route does
 * is checked only on a deployment: request /app?demo=1 on a preview. Old
 * /?demo=1 links never take this path: hash-redirect.js sends them to
 * /app/?demo=1 directly); then a file, if there is one. A
 * missing file under /assets/ or /app/assets/ is a 404, not a page, and only
 * files that exist are cached for a year ("hit" runs after a file is found).
 * Any other path under /app/ is the app (its routes are hash routes, so this
 * only catches a reload of a stale or mistyped URL), /brand is the brand
 * sheet, and every other path is the landing page. Of /koios, only Koios's
 * Ogmios evaluator goes to the proxy (for the live attack checks, when the
 * provider refuses a transaction without naming a script); every read goes
 * through /chain.
 *
 * The Node server (createHandler) runs these same routes through route().
 */
export function vercelRoutes() {
  return [
    { src: "/(.*)", headers: SECURITY_HEADERS, continue: true },
    { src: "/chain(?:/.*)?", dest: "/proxy" },
    { src: "/koios/(?:preprod|preview)/api/v1/ogmios", dest: "/proxy" },
    { src: "/api/build", dest: "/build" },
    { src: "/app", status: 308, headers: { Location: "/app/" } },
    { handle: "filesystem" },
    { src: "/(?:app/)?assets/.*", status: 404, headers: { "cache-control": "no-store" } },
    { src: "/app/.*", dest: "/app/index.html" },
    { src: "/brand/?", dest: "/brand.html" },
    { src: "/.*", dest: "/index.html" },
    { handle: "hit" },
    { src: "/(?:app/)?assets/.*", headers: { "cache-control": IMMUTABLE }, continue: true },
  ];
}

const compiled = new Map();
const matches = (src, path) => {
  if (!compiled.has(src)) compiled.set(src, new RegExp(`^${src}$`));
  return compiled.get(src).test(path);
};

/**
 * Where `vercelRoutes()` sends a request for `path` (a normalised pathname),
 * given `isFile(path)`: the routes before `filesystem` (headers merge,
 * `continue` goes on), then a file if one exists (with the `hit` routes),
 * else the routes after `filesystem`. Returns `{ headers }` with one of
 * `fn` (a function), `status` (no file) or `file` (the path served).
 */
export function route(path, isFile) {
  const phases = { before: [], filesystem: [], hit: [] };
  let phase = "before";
  for (const r of vercelRoutes()) {
    if (r.handle) phase = r.handle;
    else phases[phase].push(r);
  }
  let headers = {};
  const apply = (list, p) => {
    for (const r of list) {
      if (!matches(r.src, p)) continue;
      headers = { ...headers, ...r.headers };
      if (!r.continue) return r;
    }
    return null;
  };
  const file = (p) => {
    apply(phases.hit, p);
    return { file: p, headers };
  };
  const early = apply(phases.before, path);
  if (early?.dest) return { fn: early.dest, headers };
  if (early?.status) return { status: early.status, headers };
  if (isFile(path)) return file(path);
  const miss = apply(phases.filesystem, path);
  if (miss?.status) return { status: miss.status, headers };
  return file(miss.dest);
}

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};

/** A request path as a clean absolute path: decoded, backslashes read as "/", no "." or ".." left. */
function cleanPath(pathname) {
  const p = posix.normalize(decodeURIComponent(pathname).replace(/\\/g, "/"));
  return p.startsWith("/") ? p : `/${p}`;
}

function serveStatic(root, res, url) {
  const path = cleanPath(url.pathname);
  const onDisk = (p) => {
    const file = join(root, ...p.split("/").filter(Boolean));
    return file.startsWith(root + sep) && existsSync(file) && !statSync(file).isDirectory() ? file : null;
  };
  const to = route(path, (p) => onDisk(p) !== null);
  if (to.status === 308) return void res.writeHead(308, { location: to.headers.Location + url.search, "cache-control": "no-cache" }).end();
  const file = to.file ? onDisk(to.file) : null;
  if (!file) {
    res.writeHead(404, { "content-type": "text/plain", "cache-control": "no-store" });
    return void res.end("Not found");
  }
  res.writeHead(200, {
    "content-type": TYPES[extname(file)] ?? "application/octet-stream",
    "cache-control": to.headers["cache-control"] ?? "no-cache",
  });
  createReadStream(file).pipe(res);
}

/** The answer for /api/build when the server was started without the build API's bundle. */
const NO_BUILD_API = JSON.stringify({ error: "This server was started without the build API: run npm run build:api, then start it again" });

/**
 * The Node server's request handler: the chain proxy, the build API
 * (`api.build`, the bundle `npm run build:api` writes; without it /api/build
 * answers 503), then dist/ by the same routes as Vercel (route()).
 * `TRUST_PROXY=true` counts clients by X-Forwarded-For; set it only behind a
 * proxy that sets that header.
 */
export function createHandler({ root, env = process.env, fetchImpl = fetch, api = {} }) {
  const dir = resolve(root);
  const trustForwarded = /^(1|true|yes)$/i.test(env.TRUST_PROXY?.trim() ?? "");
  return async (req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    try {
      if (await handleChain(req, res, { env, fetchImpl, trustForwarded })) return;
      const url = new URL(req.url ?? "/", "http://localhost");
      if (route(cleanPath(url.pathname), () => false).fn === "/build") {
        if (api.build) return void (await api.build(req, res));
        return void res.writeHead(503, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(NO_BUILD_API);
      }
      if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405).end();
      serveStatic(dir, res, url);
    } catch {
      if (!res.headersSent) res.writeHead(400, { "content-type": "text/plain" });
      res.end("Bad request");
    }
  };
}
