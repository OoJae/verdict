// A minimal production server for a hosted build: serves dist/ (with an SPA
// fallback) and proxies keyless Koios same-origin under /koios/<network>/,
// exactly as the Vite dev and preview servers do, because public Koios omits
// Access-Control-Allow-Origin on its responses. No dependencies; no keys.
//
//   npm run build && VITE_KOIOS_PROXY=true ... ; PORT=8080 node server.mjs

import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("./dist/", import.meta.url)));
const PORT = Number(process.env.PORT ?? 8080);
const NETWORKS = new Set(["preprod", "preview"]);
const MAX_BODY = 64 * 1024;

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

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function proxyKoios(req, res, network, rest) {
  // Only the Koios REST API, GET and POST, small bodies.
  if (!rest.startsWith("/api/v1/") || !["GET", "POST"].includes(req.method ?? "")) {
    res.writeHead(404).end();
    return;
  }
  const headers = { accept: req.headers.accept ?? "application/json" };
  if (req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];
  if (req.headers.prefer) headers.prefer = req.headers.prefer;
  const body = req.method === "POST" ? await readBody(req) : undefined;
  const upstream = await fetch(`https://${network}.koios.rest${rest}`, { method: req.method, headers, body });
  res.writeHead(upstream.status, {
    "content-type": upstream.headers.get("content-type") ?? "application/json",
    "cache-control": "no-store",
  });
  res.end(Buffer.from(await upstream.arrayBuffer()));
}

function serveStatic(req, res, pathname) {
  const rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, "");
  let file = join(ROOT, rel);
  if (!file.startsWith(ROOT) || !existsSync(file) || statSync(file).isDirectory()) file = join(ROOT, "index.html");
  const type = TYPES[extname(file)] ?? "application/octet-stream";
  const immutable = file.includes(`${join(ROOT, "assets")}`);
  res.writeHead(200, {
    "content-type": type,
    "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
    "x-content-type-options": "nosniff",
  });
  createReadStream(file).pipe(res);
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    const m = /^\/koios\/([a-z]+)(\/.*)$/.exec(url.pathname);
    if (m) {
      if (!NETWORKS.has(m[1])) return void res.writeHead(404).end();
      return void (await proxyKoios(req, res, m[1], m[2] + url.search));
    }
    if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405).end();
    serveStatic(req, res, url.pathname);
  } catch (err) {
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
    res.end(String(err instanceof Error ? err.message : err));
  }
}).listen(PORT, () => console.log(`Verdict frontend on http://localhost:${PORT}`));
