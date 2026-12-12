// What both hosts send: the headers on every response, the Vercel routes
// (scripts/vercel-output.mjs) and the Node server's handler (server.mjs). No
// dependencies.

import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";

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

/** Built files under /assets/ carry a content hash in their names. */
export const IMMUTABLE = "public, max-age=31536000, immutable";

/**
 * The Vercel routes (Build Output API v3). Every response gets the security
 * headers; /chain goes to the proxy function; then a file, if there is one.
 * A missing /assets/ file is a 404, not the page, and only files that exist
 * are cached for a year ("hit" runs after a file is found). Every other path
 * is the single page. There is no /koios route: the hosted build reads
 * through /chain only.
 */
export function vercelRoutes() {
  return [
    { src: "/(.*)", headers: SECURITY_HEADERS, continue: true },
    { src: "/chain(?:/.*)?", dest: "/proxy" },
    { src: "/api/build", dest: "/build" },
    { handle: "filesystem" },
    { src: "/assets/.*", status: 404, headers: { "cache-control": "no-store" } },
    { src: "/.*", dest: "/index.html" },
    { handle: "hit" },
    { src: "/assets/.*", headers: { "cache-control": IMMUTABLE }, continue: true },
  ];
}

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function serveStatic(root, res, pathname) {
  const rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, "");
  const file = join(root, rel);
  const found = file.startsWith(root + sep) && existsSync(file) && !statSync(file).isDirectory();
  const asset = rel.startsWith(`assets${sep}`);
  if (!found && asset) {
    res.writeHead(404, { "content-type": "text/plain", "cache-control": "no-store" });
    return void res.end("Not found");
  }
  const served = found ? file : join(root, "index.html");
  res.writeHead(200, {
    "content-type": TYPES[extname(served)] ?? "application/octet-stream",
    "cache-control": found && asset ? IMMUTABLE : "no-cache",
  });
  createReadStream(served).pipe(res);
}

/**
 * The Node server's request handler: the chain proxy, then dist/ with the
 * single page for every other path. `TRUST_PROXY=true` counts clients by
 * X-Forwarded-For; set it only behind a proxy that sets that header.
 */
export function createHandler({ root, env = process.env, fetchImpl = fetch }) {
  const dir = resolve(root);
  const trustForwarded = /^(1|true|yes)$/i.test(env.TRUST_PROXY?.trim() ?? "");
  return async (req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    try {
      if (await handleChain(req, res, { env, fetchImpl, trustForwarded })) return;
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405).end();
      serveStatic(dir, res, url.pathname);
    } catch {
      if (!res.headersSent) res.writeHead(400, { "content-type": "text/plain" });
      res.end("Bad request");
    }
  };
}
