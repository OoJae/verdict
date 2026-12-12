import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CONTENT_SECURITY_POLICY, IMMUTABLE, SECURITY_HEADERS, createHandler, vercelRoutes } from "./hosting.mjs";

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
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "verdict-host-"));
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>Verdict</title>");
    writeFileSync(join(dir, "assets", "index-abc123.js"), "console.log(1)");
    writeFileSync(join(dir, "favicon.svg"), "<svg/>");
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
  const get = (path, init) => fetch(at + path, init);
  const head = (r, name) => r.headers.get(name);

  it("sends the security headers with every response", async () => {
    for (const [path, init] of [
      ["/"],
      ["/assets/index-abc123.js"],
      ["/assets/missing.js"],
      ["/chain/api/v0/genesis", { headers: { "sec-fetch-site": "same-origin" } }],
      ["/chain/api/v0/genesis"],
      ["/", { method: "POST" }],
    ]) {
      const r = await get(path, init);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(head(r, name), `${path} ${name}`).toBe(value);
    }
  });

  it("serves files, the page for every other path, and a 404 for a missing asset", async () => {
    const page = await get("/market/ab");
    expect([page.status, head(page, "content-type"), head(page, "cache-control"), await page.text()]).toEqual([
      200,
      "text/html; charset=utf-8",
      "no-cache",
      "<!doctype html><title>Verdict</title>",
    ]);
    const js = await get("/assets/index-abc123.js");
    expect([js.status, head(js, "cache-control")]).toEqual([200, IMMUTABLE]);
    expect(head(await get("/favicon.svg"), "cache-control")).toBe("no-cache");
    for (const path of ["/assets/index-old999.js", "/assets/", "/assets/nested/x.css"]) {
      const r = await get(path);
      expect([r.status, head(r, "cache-control"), await r.text()], path).toEqual([404, "no-store", "Not found"]);
    }
    const out = await get("/%2e%2e/%2e%2e/etc/passwd");
    expect([out.status, await out.text()]).toEqual([200, "<!doctype html><title>Verdict</title>"]);
    expect((await get("/", { method: "DELETE" })).status).toBe(405);
  });

  it("proxies /chain and keeps keyless Koios for local use", async () => {
    upstream.length = 0;
    const r = await get("/chain/api/v0/genesis", { headers: { "sec-fetch-site": "same-origin" } });
    expect(r.status).toBe(200);
    expect((await get("/koios/preprod/api/v1/tip", { headers: { "sec-fetch-site": "same-origin" } })).status).toBe(200);
    expect(upstream).toEqual(["https://upstream.example/api/v0/genesis", "https://preprod.koios.rest/api/v1/tip"]);
  });
});

/**
 * Vercel's routing as the Build Output API describes it, for these routes:
 * the routes before `filesystem` (headers merge, `continue` goes on), then a
 * file if one exists (with the `hit` routes), else the routes after
 * `filesystem`.
 */
function vercel(path, files) {
  const phases = { before: [], filesystem: [], hit: [] };
  let phase = "before";
  for (const r of vercelRoutes()) {
    if (r.handle) phase = r.handle;
    else phases[phase].push(r);
  }
  const matches = (r, p) => new RegExp(`^${r.src}$`).test(p);
  let headers = {};
  const apply = (list, p) => {
    for (const r of list) {
      if (!matches(r, p)) continue;
      headers = { ...headers, ...r.headers };
      if (!r.continue) return r;
    }
    return null;
  };
  const done = (result) => ({ ...result, headers });
  const routed = apply(phases.before, path);
  if (routed?.dest) return done({ fn: routed.dest });
  const file = (p) => {
    apply(phases.hit, p);
    return done({ status: 200, file: p });
  };
  if (files.includes(path)) return file(path);
  const miss = apply(phases.filesystem, path);
  if (miss?.status) return done({ status: miss.status });
  return file(miss.dest);
}

describe("Vercel routes (scripts/vercel-output.mjs)", () => {
  const files = ["/index.html", "/favicon.svg", "/assets/index-abc123.js"];

  it("send the security headers with every response", () => {
    for (const path of ["/", "/assets/index-abc123.js", "/assets/gone.js", "/chain/api/v0/genesis", "/protocol"]) {
      expect(vercel(path, files).headers, path).toMatchObject(SECURITY_HEADERS);
    }
  });

  it("send /chain to the proxy and nothing else, with no Koios route", () => {
    expect(vercel("/chain/api/v0/genesis", files)).toMatchObject({ fn: "/proxy" });
    expect(vercel("/chain", files)).toMatchObject({ fn: "/proxy" });
    expect(vercel("/chainx", files)).toMatchObject({ file: "/index.html" });
    expect(vercel("/koios/preprod/api/v1/tip", files)).toMatchObject({ file: "/index.html" });
    expect(JSON.stringify(vercelRoutes())).not.toContain("koios");
  });

  it("send /api/build to the build function, and nothing else under /api", () => {
    expect(vercel("/api/build", files)).toMatchObject({ fn: "/build" });
    expect(vercel("/api/build", files).headers).toMatchObject(SECURITY_HEADERS);
    expect(vercel("/api/buildx", files)).toMatchObject({ file: "/index.html" });
  });

  it("cache only real assets for a year, answer 404 for a missing one and the page elsewhere", () => {
    expect(vercel("/assets/index-abc123.js", files)).toMatchObject({ status: 200, headers: { "cache-control": IMMUTABLE } });
    const gone = vercel("/assets/index-old999.js", files);
    expect([gone.status, gone.headers["cache-control"]]).toEqual([404, "no-store"]);
    const page = vercel("/portfolio", files);
    expect([page.file, page.headers["cache-control"]]).toEqual(["/index.html", undefined]);
    expect(vercel("/favicon.svg", files).headers["cache-control"]).toBeUndefined();
  });
});
