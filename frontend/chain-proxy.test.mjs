import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";

import { addressKey, cleanQuery, clientAddress, handleChain, ratePerMinute, route, sharedSeconds, tokenBucket, upstreamBase } from "./chain-proxy.mjs";

const KEY = "dmtr_secretkey123";
const ENV = { DEMETER_URL: `https://${KEY}.cardano-preprod.blockfrost-m1.dmtr.host/api/v0/` };
const BASE = `https://${KEY}.cardano-preprod.blockfrost-m1.dmtr.host/api/v0`;
const unlimited = () => 0;

let server;
afterEach(() => server?.close());

/** A server running the proxy in front of `fetchImpl`. */
async function serve(fetchImpl, options = {}) {
  server = createServer(async (req, res) => {
    if (!(await handleChain(req, res, { env: ENV, fetchImpl, limiter: unlimited, ...options }))) res.writeHead(418).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const at = `http://127.0.0.1:${server.address().port}`;
  return (path, init = {}) =>
    fetch(at + path, { redirect: "manual", ...init, headers: { "sec-fetch-site": "same-origin", ...init.headers } });
}

describe("chain proxy", () => {
  it("sends the app's reads and submissions to the configured provider", () => {
    expect(upstreamBase(ENV)).toBe(BASE);
    for (const p of [
      "genesis",
      "addresses/addr_test1wz/utxos?page=2",
      "addresses/addr_test1wz/transactions?page=1&count=100&order=desc",
      "epochs/latest/parameters",
      `assets/policy/${"ab".repeat(28)}?page=1`,
      "txs/aa/cbor",
    ]) {
      expect(route("GET", `/chain/api/v0/${p}`, ENV)).toMatchObject({ url: `${BASE}/${p}` });
    }
    expect(route("POST", "/chain/api/v0/tx/submit", ENV)).toMatchObject({ url: `${BASE}/tx/submit` });
    expect(route("POST", "/koios/preprod/api/v1/address_info", ENV)).toEqual({ url: "https://preprod.koios.rest/api/v1/address_info" });
    expect(route("GET", "/assets/index.js", ENV)).toBeNull(); // a static file
  });

  it("refuses every other path, method and network", () => {
    for (const [method, path] of [
      ["GET", "/chain"],
      ["GET", "/chain/api/v0/metrics"],
      ["GET", "/chain/api/v0/addresses/../../admin"],
      ["GET", "/chain/api/v0/addresses/%2e%2e/%2e%2e/admin"],
      ["GET", "/chain/api/v0/addresses/x%2f..%2fadmin"],
      ["GET", "/chain/api/v0/tx/submit"],
      ["POST", "/chain/api/v0/genesis"],
      ["DELETE", "/chain/api/v0/genesis"],
      ["GET", "/koios/api/api/v1/tip"], // mainnet
      ["GET", "/koios/preprod/api/v1/../../x"],
    ]) {
      const r = route(method, path, ENV);
      expect(r === null || r.status === 404, `${method} ${path}`).toBe(true);
    }
    expect(route("GET", "/chain/api/v0/genesis", {})).toMatchObject({ status: 503 });
  });

  it("refuses the Koios route where it is turned off (the Vercel build)", () => {
    expect(route("GET", "/koios/preprod/api/v1/tip", ENV, { koios: false })).toEqual({ status: 404, message: "Not found" });
    expect(route("GET", "/chain/api/v0/genesis", ENV, { koios: false })).toMatchObject({ url: `${BASE}/genesis` });
  });

  it("lets only a POST to Koios's Ogmios evaluator through in its ogmios mode (the Vercel build)", () => {
    expect(route("POST", "/koios/preprod/api/v1/ogmios", ENV, { koios: "ogmios" })).toEqual({ url: "https://preprod.koios.rest/api/v1/ogmios" });
    expect(route("GET", "/koios/preprod/api/v1/ogmios", ENV, { koios: "ogmios" })).toEqual({ status: 404, message: "Not found" });
    expect(route("POST", "/koios/preprod/api/v1/address_info", ENV, { koios: "ogmios" })).toEqual({ status: 404, message: "Not found" });
    expect(route("GET", "/koios/preprod/api/v1/tip", ENV, { koios: "ogmios" })).toEqual({ status: 404, message: "Not found" });
    expect(route("POST", "/koios/api/api/v1/ogmios", ENV, { koios: "ogmios" })).toEqual({ status: 404, message: "Not found" });
    expect(route("GET", "/chain/api/v0/genesis", ENV, { koios: "ogmios" })).toMatchObject({ url: `${BASE}/genesis` });
  });

  it("forwards only page, count and order, and sends a read with anything else to its clean URL", () => {
    const q = (s) => cleanQuery(new URLSearchParams(s));
    expect(q("")).toBe("");
    expect(q("page=3")).toBe("?page=3");
    expect(q("order=asc&count=50&page=2")).toBe("?page=2&count=50&order=asc");
    expect(q("page=2&cachebust=123&project_id=x")).toBe("?page=2");
    for (const bad of ["page=0", "page=-1", "page=1e3", "page=abc", "page=1&page=2", "count=101", "count=0", "order=random", "page=123456"]) {
      expect(q(bad), bad).toBeNull();
    }
    // A read: never to the provider with another query, so the host's cache holds.
    expect(route("GET", "/chain/api/v0/genesis?x=1", ENV)).toEqual({ status: 308, location: "/chain/api/v0/genesis" });
    expect(route("GET", "/chain/api/v0/addresses/a/utxos?pag%65=2&z=1", ENV)).toEqual({ status: 308, location: "/chain/api/v0/addresses/a/utxos?page=2" });
    expect(route("GET", "/chain/api/v0/addresses/a/utxos?count=10&page=2", ENV)).toEqual({ status: 308, location: "/chain/api/v0/addresses/a/utxos?page=2&count=10" });
    expect(route("GET", "/chain/api/v0/addresses/a/utxos?page=2&page=3", ENV)).toEqual({ status: 400, message: "Unsupported query" });
    // A submission is never shared: the rest of its query is dropped.
    expect(route("POST", "/chain/api/v0/tx/submit?x=1", ENV)).toMatchObject({ url: `${BASE}/tx/submit` });
  });

  it("passes the answer through and serves its own pages only", async () => {
    const seen = [];
    const get = await serve(async (url, init) => {
      seen.push([url, init.method, init.body?.toString()]);
      return new Response(JSON.stringify({ ok: 1 }), { status: 201, headers: { "content-type": "application/json", location: url } });
    });
    const r = await get("/chain/api/v0/tx/submit", { method: "POST", body: "cbor", headers: { "content-type": "application/cbor" } });
    expect([r.status, await r.json(), r.headers.get("location")]).toEqual([201, { ok: 1 }, null]);
    expect(seen).toEqual([[`${BASE}/tx/submit`, "POST", "cbor"]]);
    for (const site of ["cross-site", "same-site", "none"]) {
      expect((await get("/chain/api/v0/genesis", { headers: { "sec-fetch-site": site } })).status).toBe(403);
    }
    expect((await get("/chain/api/v0/tx/submit", { method: "POST", body: "x".repeat(300 * 1024) })).status).toBe(413);
    const moved = await get("/chain/api/v0/genesis?nocache=1");
    expect([moved.status, moved.headers.get("location"), moved.headers.get("cache-control")]).toEqual([308, "/chain/api/v0/genesis", "no-store"]);
    expect(seen).toHaveLength(1);
  });

  it("forwards a script evaluation (the live attack checks) and never a GET of it", async () => {
    expect(route("POST", "/chain/api/v0/utils/txs/evaluate", ENV)).toMatchObject({ url: `${BASE}/utils/txs/evaluate` });
    expect(route("POST", "/chain/api/v0/utils/txs/evaluate/utxos", ENV)).toMatchObject({ url: `${BASE}/utils/txs/evaluate/utxos` });
    for (const method of ["GET", "DELETE"]) {
      const r = route(method, "/chain/api/v0/utils/txs/evaluate/utxos", ENV);
      expect(r === null || r.status === 404, method).toBe(true);
    }
    const seen = [];
    const post = await serve(async (url, init) => {
      seen.push([url, init.method, init.body?.toString()]);
      return new Response(JSON.stringify({ type: "jsonwsp/response", result: { EvaluationFailure: { ScriptFailures: {} } } }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const body = JSON.stringify({ cbor: "84a4", additionalUtxoSet: [] });
    const r = await post("/chain/api/v0/utils/txs/evaluate/utxos", { method: "POST", body, headers: { "content-type": "application/json" } });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ result: { EvaluationFailure: {} } });
    expect(seen).toEqual([[`${BASE}/utils/txs/evaluate/utxos`, "POST", body]]);
  });

  it("passes a Koios read that lists many assets in one body through unchanged", async () => {
    const seen = [];
    const get = await serve(async (url, init) => {
      seen.push([url, init.method, init.body?.toString(), init.headers["content-type"]]);
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    });
    // The app's beacon lookup: one row per market, 200 markets well under the body limit.
    const body = JSON.stringify({ _asset_list: Array.from({ length: 200 }, (_, i) => ["ab".repeat(28), i.toString(16).padStart(64, "0")]) });
    const r = await get("/koios/preprod/api/v1/asset_info", { method: "POST", body, headers: { "content-type": "application/json" } });
    expect(r.status).toBe(200);
    expect(seen).toEqual([["https://preprod.koios.rest/api/v1/asset_info", "POST", body, "application/json"]]);
  });

  it("lets the host's cache share successful reads, never submissions, Koios answers or failures", async () => {
    expect(["genesis", "scripts/ab/cbor", "txs/ab/utxos", "addresses/x/utxos", "blocks/latest"].map(sharedSeconds)).toEqual([86_400, 86_400, 60, 3, 3]);
    let status = 200;
    const get = await serve(async () => new Response("{}", { status }));
    const policy = async (path, init) => (await get(path, init)).headers.get("cache-control");
    expect(await policy("/chain/api/v0/addresses/x/utxos?page=1")).toBe("public, max-age=0, s-maxage=3");
    expect(await policy("/chain/api/v0/tx/submit", { method: "POST", body: "x" })).toBe("no-store");
    expect(await policy("/koios/preprod/api/v1/tip")).toBe("no-store");
    for (status of [404, 429, 500]) expect(await policy("/chain/api/v0/txs/ab")).toBe("no-store");
  });

  it("never repeats the provider's URL in an error", async () => {
    const get = await serve(async (url) => {
      throw new Error(`getaddrinfo ENOTFOUND ${url}`);
    });
    const r = await get("/chain/api/v0/genesis");
    const text = await r.text();
    expect(r.status).toBe(502);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("dmtr.host");
  });
});

describe("chain proxy rate limit", () => {
  it("gives each key a bucket that refills at the rate a minute", () => {
    let t = 0;
    const take = tokenBucket({ perMinute: 3, now: () => t });
    expect([take("a"), take("a"), take("a")]).toEqual([0, 0, 0]);
    expect(take("a")).toBe(20); // one request every 20 s
    expect(take("b")).toBe(0); // another client has its own bucket
    t = 10_000;
    expect(take("a")).toBe(10);
    t = 20_000;
    expect(take("a")).toBe(0);
    t = 10 * 60_000; // never more than a minute's worth
    expect([take("a"), take("a"), take("a"), take("a")]).toEqual([0, 0, 0, 20]);
    expect(tokenBucket({ perMinute: 0 })("a")).toBe(0);
  });

  it("forgets the longest unseen key when it is full", () => {
    const take = tokenBucket({ perMinute: 1, maxKeys: 2, now: () => 0 });
    take("a");
    take("b");
    expect(take("a")).toBeGreaterThan(0); // still remembered, and seen again
    take("c"); // pushes out b, the longest unseen
    expect(take("b")).toBe(0);
  });

  it("counts an IPv4 address, or the /64 of an IPv6 address", () => {
    expect(addressKey("203.0.113.7")).toBe("203.0.113.7");
    expect(addressKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(addressKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:0db8:0001:0002:ffff:0:0:9")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(addressKey("::1")).toBe("0:0:0:0::/64");
    expect(addressKey("fe80::1%en0")).toBe("fe80:0:0:0::/64");
    expect(addressKey("")).toBe("unknown");
  });

  it("reads X-Forwarded-For only behind a proxy that sets it", () => {
    const req = (xff) => ({ headers: xff === undefined ? {} : { "x-forwarded-for": xff }, socket: { remoteAddress: "10.0.0.1" } });
    expect(clientAddress(req("198.51.100.1"), false)).toBe("10.0.0.1");
    expect(clientAddress(req("198.51.100.1"), true)).toBe("198.51.100.1");
    expect(clientAddress(req("1.1.1.1, 198.51.100.1"), true)).toBe("198.51.100.1"); // the proxy's own entry
    expect(clientAddress(req(undefined), true)).toBe("10.0.0.1");
    expect(ratePerMinute({})).toBe(600);
    expect(ratePerMinute({ CHAIN_RATE_PER_MINUTE: "0" })).toBe(0);
    expect(ratePerMinute({ CHAIN_RATE_PER_MINUTE: "lots" })).toBe(600);
  });

  it("answers 429 with Retry-After before the provider sees a request over the limit", async () => {
    let calls = 0;
    const limiter = tokenBucket({ perMinute: 2, now: () => 0 });
    const get = await serve(
      async () => {
        calls++;
        return new Response("{}");
      },
      { limiter, trustForwarded: true },
    );
    const from = (ip) => get("/chain/api/v0/genesis", { headers: { "x-forwarded-for": ip } });
    expect([(await from("198.51.100.1")).status, (await from("198.51.100.1")).status]).toEqual([200, 200]);
    const r = await from("198.51.100.1");
    expect([r.status, r.headers.get("retry-after"), r.headers.get("cache-control")]).toEqual([429, "30", "no-store"]);
    expect((await from("198.51.100.2")).status).toBe(200);
    // Refused requests cost nothing: not counted, never sent.
    expect((await get("/chain/api/v0/metrics", { headers: { "x-forwarded-for": "198.51.100.2" } })).status).toBe(404);
    expect((await from("198.51.100.2")).status).toBe(200);
    expect(calls).toBe(4);
  });
});
