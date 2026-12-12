// A minimal production server for a hosted build: serves dist/ (with an SPA
// fallback) and the same-origin chain proxy (chain-proxy.mjs). No dependencies.
//
// With a provider key, kept on the server:
//   VITE_BLOCKFROST_URL=/chain npm run build
//   DEMETER_URL=https://<key>.…/api/v0 PORT=8080 npm start
// Without one, through keyless Koios:
//   VITE_KOIOS_PROXY=true npm run build && PORT=8080 npm start

import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { handleChain } from "./chain-proxy.mjs";

const ROOT = resolve(fileURLToPath(new URL("./dist/", import.meta.url)));
const PORT = Number(process.env.PORT ?? 8080);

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
    if (await handleChain(req, res)) return;
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405).end();
    serveStatic(req, res, url.pathname);
  } catch {
    if (!res.headersSent) res.writeHead(400, { "content-type": "text/plain" });
    res.end("Bad request");
  }
}).listen(PORT, () => console.log(`Verdict frontend on http://localhost:${PORT}`));
