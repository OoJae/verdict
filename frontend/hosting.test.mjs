import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, get as rawGet } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CONTENT_SECURITY_POLICY, IMMUTABLE, SECURITY_HEADERS, createHandler, route, vercelRoutes } from "./hosting.mjs";

describe("security headers", () => {
  it("allow the app's own script, WebAssembly, the price sources and https providers, and no framing", () => {
    expect(CONTENT_SECURITY_POLICY).toBe(
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
        "connect-src 'self' https://api.kraken.com https://api.exchange.coinbase.com https:; frame-ancestors 'none'; " +
        "base-uri 'none'; object-src 'none'; form-action 'none'",
    );
    expect(SECURITY_HEADERS).toMatchObject({
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    expect(SECURITY_HEADERS["permissions-policy"]).toContain("camera=()");
  });
});

describe("Node host (server.mjs)", () => {
  let dir;
  let server;
  let at;
  const upstream = [];
  const LANDING = '<!doctype html><title>Verdict</title><main id="landing"></main>';
  const BRAND = "<!doctype html><title>Brand · Verdict</title>";
  const APP = '<!doctype html><title>Verdict</title><div id="root"></div>';
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "verdict-host-"));
    mkdirSync(join(dir, "assets"));
    mkdirSync(join(dir, "app", "assets"), { recursive: true });
    writeFileSync(join(dir, "index.html"), LANDING);
    writeFileSync(join(dir, "brand.html"), BRAND);
    writeFileSync(join(dir, "assets", "landing-abc123.js"), "console.log(1)");
    writeFileSync(join(dir, "assets", "bodoni-moda-latin-opsz-italic-abc123.woff2"), "wOF2");
    writeFileSync(join(dir, "assets", "plex-mono-abc123.woff"), "wOFF");
    writeFileSync(join(dir, "assets", "seal-abc123.webp"), "RIFF");
    writeFileSync(join(dir, "app", "index.html"), APP);
    writeFileSync(join(dir, "app", "assets", "index-def456.js"), "console.log(2)");
    writeFileSync(join(dir, "app", "favicon.svg"), "<svg/>");
    writeFileSync(join(dir, "favicon.svg"), "<svg/>");
    writeFileSync(join(dir, "og.png"), "png");
    writeFileSync(join(dir, "robots.txt"), "User-agent: *");
    writeFileSync(join(dir, "site.webmanifest"), "{}");
    const env = { DEMETER_URL: "https://upstream.example/api/v0" };
    const fetchImpl = async (url) => {
      upstream.push(url);
      return new Response("{}", { headers: { "content-type": "application/json" } });
    };
    server = createServer(createHandler({ root: `${dir}/`, env, fetchImpl }));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    at = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => {
    server?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const get = (path, init) => fetch(at + path, { redirect: "manual", ...init });
  const head = (r, name) => r.headers.get(name);
  const page = async (path) => {
    const r = await get(path);
    return [r.status, head(r, "content-type"), head(r, "cache-control"), await r.text()];
  };
  const html = (body) => [200, "text/html; charset=utf-8", "no-cache", body];
  const missing = [404, "text/plain", "no-store", "Not found"];

  it("sends the security headers with every response", async () => {
    for (const [path, init] of [
      ["/"],
      ["/brand"],
      ["/app"],
      ["/app/"],
      ["/assets/landing-abc123.js"],
      ["/assets/missing.js"],
      ["/app/assets/index-def456.js"],
      ["/app/assets/missing.js"],
      ["/chain/api/v0/genesis", { headers: { "sec-fetch-site": "same-origin" } }],
      ["/chain/api/v0/genesis"],
      ["/", { method: "POST" }],
    ]) {
      const r = await get(path, init);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(head(r, name), `${path} ${name}`).toBe(value);
    }
  });

  it("serves the landing page at the root and for every path outside the app", async () => {
    for (const path of ["/", "/index.html", "/how-it-works", "/market/ab", "/app.html", "/chainx", "/brandx"]) {
      expect(await page(path), path).toEqual(html(LANDING));
    }
  });

  it("serves the brand sheet at /brand", async () => {
    for (const path of ["/brand", "/brand/", "/brand.html"]) expect(await page(path), path).toEqual(html(BRAND));
  });

  it("redirects /app to /app/, keeping the query, and serves the app for any path under it", async () => {
    const r = await get("/app");
    expect([r.status, head(r, "location")]).toEqual([308, "/app/"]);
    const q = await get("/app?demo=1");
    expect([q.status, head(q, "location")]).toEqual([308, "/app/?demo=1"]);
    for (const path of ["/app/", "/app/index.html", "/app/market/ab", "/app/deep/stale/link", "/app/assets"]) {
      expect(await page(path), path).toEqual(html(APP));
    }
    expect(await page("/app/favicon.svg")).toEqual([200, "image/svg+xml", "no-cache", "<svg/>"]);
  });

  it("caches built assets in both trees for a year and answers 404 for a missing one", async () => {
    for (const path of ["/assets/landing-abc123.js", "/app/assets/index-def456.js"]) {
      const r = await get(path);
      expect([r.status, head(r, "content-type"), head(r, "cache-control")], path).toEqual([200, "text/javascript; charset=utf-8", IMMUTABLE]);
    }
    for (const path of ["/assets/missing.js", "/assets/", "/assets/nested/x.css", "/app/assets/missing.js", "/app/assets/", "/app/assets/x/y.css"]) {
      expect(await page(path), path).toEqual(missing);
    }
  });

  it("names the type of fonts, images and text files", async () => {
    for (const [path, type, cache] of [
      ["/assets/bodoni-moda-latin-opsz-italic-abc123.woff2", "font/woff2", IMMUTABLE],
      ["/assets/plex-mono-abc123.woff", "font/woff", IMMUTABLE],
      ["/assets/seal-abc123.webp", "image/webp", IMMUTABLE],
      ["/og.png", "image/png", "no-cache"],
      ["/favicon.svg", "image/svg+xml", "no-cache"],
      ["/robots.txt", "text/plain; charset=utf-8", "no-cache"],
      ["/site.webmanifest", "application/manifest+json", "no-cache"],
    ]) {
      const r = await get(path);
      expect([r.status, head(r, "content-type"), head(r, "cache-control")], path).toEqual([200, type, cache]);
    }
  });

  it("never serves a file outside the build, and takes only GET and HEAD", async () => {
    // Sent as written: fetch() would resolve the dot segments before sending.
    const raw = (path) =>
      new Promise((ok, fail) => {
        rawGet(at + "/", { path }, (r) => {
          let body = "";
          r.on("data", (c) => (body += c));
          r.on("end", () => ok([r.statusCode, body]));
        }).on("error", fail);
      });
    for (const path of ["/../../etc/passwd", "/%2e%2e/%2e%2e/etc/passwd", "/..%5c..%5cetc%5cpasswd", "/%2e%2e%2f%2e%2e%2fetc%2fpasswd"]) {
      expect(await raw(path), path).toEqual([200, LANDING]);
    }
    expect(await raw("/app/%2e%2e/%2e%2e/etc/passwd")).toEqual([200, LANDING]);
    expect(await raw("/app/..%2fbrand.html")).toEqual([200, BRAND]);
    expect(await raw("/%E0%A4%A")).toEqual([400, "Bad request"]);
    expect((await get("/", { method: "DELETE" })).status).toBe(405);
    const h = await get("/app/", { method: "HEAD" });
    expect([h.status, head(h, "content-type")]).toEqual([200, "text/html; charset=utf-8"]);
  });

  it("answers /api/build with a plain 503 when started without the build API's bundle", async () => {
    for (const method of ["POST", "GET"]) {
      const r = await get("/api/build", { method });
      expect([r.status, head(r, "content-type"), head(r, "cache-control")], method).toEqual([503, "application/json; charset=utf-8", "no-store"]);
      expect((await r.json()).error).toMatch(/without the build API: run npm run build:api/);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(head(r, name), name).toBe(value);
    }
    expect(await page("/api/buildx")).toEqual(html(LANDING));
  });

  it("proxies /chain and keeps keyless Koios for local use", async () => {
    upstream.length = 0;
    const r = await get("/chain/api/v0/genesis", { headers: { "sec-fetch-site": "same-origin" } });
    expect(r.status).toBe(200);
    expect((await get("/koios/preprod/api/v1/tip", { headers: { "sec-fetch-site": "same-origin" } })).status).toBe(200);
    expect(upstream).toEqual(["https://upstream.example/api/v0/genesis", "https://preprod.koios.rest/api/v1/tip"]);
  });
});

describe("Node host with the build API (server.mjs after npm run build:api)", () => {
  let server;
  let at;
  const seen = [];
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "verdict-host-api-"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>Verdict</title>");
    const api = {
      build: async (req, res) => {
        let body = "";
        for await (const c of req) body += c;
        seen.push([req.method, req.url, body]);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ tx: "84a0" }));
      },
    };
    server = createServer(createHandler({ root: `${dir}/`, env: {}, api }));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    at = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => server?.close());

  it("hands POST /api/build to the build API, with the security headers, and nothing else under /api", async () => {
    const r = await fetch(`${at}/api/build`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"action":"mint"}' });
    expect([r.status, await r.json()]).toEqual([200, { tx: "84a0" }]);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(r.headers.get(name), name).toBe(value);
    // Its own method rules apply: the API answers a GET or an OPTIONS itself.
    await fetch(`${at}/api/build`, { method: "OPTIONS" });
    expect(seen.map(([m, u, b]) => [m, u, b])).toEqual([
      ["POST", "/api/build", '{"action":"mint"}'],
      ["OPTIONS", "/api/build", ""],
    ]);
    for (const path of ["/api/buildx", "/api/build/x", "/app/api/build"]) {
      const other = await fetch(at + path, { method: "POST" });
      expect(other.status, path).toBe(405);
    }
    expect(seen).toHaveLength(2);
  });
});

/**
 * Vercel's routing as the Build Output API describes it, for these routes:
 * the routes before `filesystem` (headers merge, `continue` goes on), then a
 * file if one exists (with the `hit` routes), else the routes after
 * `filesystem`. This model is route() in hosting.mjs, which the Node host
 * also runs; these tests pin the routes it is given.
 */
const vercel = (path, files) => route(path, (p) => files.includes(p));

describe("Vercel routes (scripts/vercel-output.mjs)", () => {
  const files = [
    "/index.html",
    "/brand.html",
    "/favicon.svg",
    "/og.png",
    "/assets/landing-abc123.js",
    "/assets/font-abc123.woff2",
    "/app/index.html",
    "/app/favicon.svg",
    "/app/assets/index-def456.js",
  ];

  it("send the security headers with every response", () => {
    for (const path of ["/", "/brand", "/app", "/app/", "/assets/landing-abc123.js", "/assets/gone.js", "/app/assets/gone.js", "/chain/api/v0/genesis", "/protocol"]) {
      expect(vercel(path, files).headers, path).toMatchObject(SECURITY_HEADERS);
    }
  });

  it("send /chain to the proxy, and of Koios only its Ogmios evaluator", () => {
    expect(vercel("/chain/api/v0/genesis", files)).toMatchObject({ fn: "/proxy" });
    expect(vercel("/chain", files)).toMatchObject({ fn: "/proxy" });
    expect(vercel("/chainx", files)).toMatchObject({ file: "/index.html" });
    expect(vercel("/app/chain/api/v0/genesis", files)).toMatchObject({ file: "/app/index.html" });
    expect(vercel("/koios/preprod/api/v1/tip", files)).toMatchObject({ file: "/index.html" });
    expect(vercel("/koios/preprod/api/v1/ogmios", files)).toMatchObject({ fn: "/proxy" });
    expect(vercel("/koios/preprod/api/v1/ogmiosx", files)).toMatchObject({ file: "/index.html" });
    expect(vercel("/koios/mainnet/api/v1/ogmios", files)).toMatchObject({ file: "/index.html" });
  });

  it("send /api/build to the build function, and nothing else under /api", () => {
    expect(vercel("/api/build", files)).toMatchObject({ fn: "/build" });
    expect(vercel("/api/build", files).headers).toMatchObject(SECURITY_HEADERS);
    expect(vercel("/api/buildx", files)).toMatchObject({ file: "/index.html" });
  });

  it("serve the landing page at the root, the brand sheet at /brand and the app under /app/", () => {
    expect(vercel("/", files)).toMatchObject({ file: "/index.html" });
    expect(vercel("/how-it-works", files)).toMatchObject({ file: "/index.html" });
    expect(vercel("/brand", files)).toMatchObject({ file: "/brand.html" });
    expect(vercel("/brand/", files)).toMatchObject({ file: "/brand.html" });
    expect(vercel("/brandx", files)).toMatchObject({ file: "/index.html" });
    const redirect = vercel("/app", files);
    expect([redirect.status, redirect.headers.Location]).toEqual([308, "/app/"]);
    for (const path of ["/app/", "/app/market/ab", "/app/deep/stale/link"]) expect(vercel(path, files), path).toMatchObject({ file: "/app/index.html" });
    expect(vercel("/app/favicon.svg", files)).toMatchObject({ file: "/app/favicon.svg" });
  });

  it("cache only real assets in both trees for a year, and answer 404 for a missing one", () => {
    for (const path of ["/assets/landing-abc123.js", "/assets/font-abc123.woff2", "/app/assets/index-def456.js"]) {
      expect(vercel(path, files), path).toMatchObject({ file: path, headers: { "cache-control": IMMUTABLE } });
    }
    for (const path of ["/assets/index-old999.js", "/app/assets/index-old999.js", "/app/assets/"]) {
      const gone = vercel(path, files);
      expect([gone.status, gone.headers["cache-control"]], path).toEqual([404, "no-store"]);
    }
    for (const path of ["/portfolio", "/app/", "/brand", "/favicon.svg", "/og.png", "/app/favicon.svg"]) {
      expect(vercel(path, files).headers["cache-control"], path).toBeUndefined();
    }
  });
});
