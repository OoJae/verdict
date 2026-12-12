import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";

import { handleChain, route, sharedSeconds, upstreamBase } from "./chain-proxy.mjs";

const KEY = "dmtr_secretkey123";
const ENV = { DEMETER_URL: `https://${KEY}.cardano-preprod.blockfrost-m1.dmtr.host/api/v0/` };
const BASE = `https://${KEY}.cardano-preprod.blockfrost-m1.dmtr.host/api/v0`;

let server;
afterEach(() => server?.close());

/** A server running the proxy in front of `fetchImpl`. */
async function serve(fetchImpl, env = ENV) {
  server = createServer(async (req, res) => {
    if (!(await handleChain(req, res, { env, fetchImpl }))) res.writeHead(418).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const at = `http://127.0.0.1:${server.address().port}`;
  return (path, init = {}) => fetch(at + path, { ...init, headers: { "sec-fetch-site": "same-origin", ...init.headers } });
}

describe("chain proxy", () => {
  it("sends the app's reads and submissions to the configured provider", () => {
    expect(upstreamBase(ENV)).toBe(BASE);
    for (const p of ["genesis", "addresses/addr_test1wz/utxos?page=2", "epochs/latest/parameters", `assets/policy/${"ab".repeat(28)}?page=1`, "txs/aa/cbor"]) {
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
    expect(seen).toHaveLength(1);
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
