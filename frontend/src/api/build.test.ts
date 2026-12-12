// The build-for-me endpoint's HTTP side: methods, sizes, limits, and answers
// that never carry the provider's address. The build itself (buildIntent) is
// tested on the TxEmulator in off-chain/src/verdict/intent.test.ts.

import { createServer, type Server } from "node:http";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BuiltIntent, IntentError, IntentReadError } from "verdict-off-chain";

import { type ApiRequest, BUILDS_PER_IP_PER_MINUTE, createBuildHandler, MAX_BODY_BYTES, rateLimiter, scrub } from "./build";
import { createNodeHandler, secretsOf, upstreamBase } from "./vercel";

const ADDR = "addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp";
const MARKET = "9962d97c599971a55e68ac996b5df1642baa1e35a3221e09b65debf6a4395e45";
const INTENT = { action: "buy", market: MARKET, side: "yes", quantity: "3", price: "0.65", address: ADDR };
const SECRET = "https://cardano-preprod.blockfrost-m1.demeter.example/dmtr_secret0123456789";

const BUILT: BuiltIntent = {
  tx: "84a400",
  txHash: "ab".repeat(32),
  fee: 181_234n,
  validUntil: Date.UTC(2026, 11, 12, 12, 10),
  quote: { route: "book", side: "Yes", qty: 3n, collateral: 1_860_000n, lovelace: 0n, fills: [] },
  summary: "buy on market 9962d97c59…; you pay 1.86 collateral, 0.181234 ADA (fee included); you receive 3 YES; fee 0.181234 ADA.",
};

const post = (body: unknown, extra: Partial<ApiRequest> = {}): ApiRequest => ({
  method: "POST",
  contentType: "application/json",
  body: typeof body === "string" ? body : JSON.stringify(body),
  ip: "203.0.113.9",
  ...extra,
});

const parse = (b: string) => JSON.parse(b) as Record<string, unknown>;

describe("POST /api/build", () => {
  it("answers an intent with the unsigned transaction, the quote and what to do next", async () => {
    let seen: unknown;
    const h = createBuildHandler({ build: async (i) => ((seen = i), BUILT) });
    const r = await h(post(INTENT));
    expect(r.status).toBe(200);
    expect(r.headers).toMatchObject({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" });
    const b = parse(r.body);
    expect(b).toMatchObject({
      tx: "84a400",
      fee: "181234",
      validUntil: "2026-12-12T12:10:00.000Z",
      quote: { route: "book", side: "yes", quantity: "3", collateral: "1.86", average: "0.62", fills: [] },
      intent: INTENT,
    });
    expect(String(b.next)).toMatch(/checkIntent.*submit it yourself.*Never send the signed transaction back/);
    expect(seen).toMatchObject({ action: "buy", marketId: MARKET, quantity: 3n, price: 650_000n, side: "Yes" });
  });

  it("takes only POST with a small JSON body, and answers a preflight", async () => {
    const h = createBuildHandler({ build: async () => BUILT });
    const pre = await h({ method: "OPTIONS", body: "", ip: "1" });
    expect(pre.status).toBe(204);
    expect(pre.headers).toMatchObject({ "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type" });
    expect((await h({ method: "GET", body: "", ip: "1" })).status).toBe(405);
    expect((await h(post(INTENT, { contentType: "text/plain" }))).status).toBe(415);
    expect((await h(post("x".repeat(MAX_BODY_BYTES + 1)))).status).toBe(413);
    const bad = await h(post("{nope"));
    expect([bad.status, parse(bad.body).error]).toEqual([400, "The body is not valid JSON"]);
    const unknown = await h(post({ ...INTENT, fee: "0" }));
    expect([unknown.status, parse(unknown.body).error]).toEqual([400, 'Unknown field "fee"']);
    const missing = await h(post({ ...INTENT, market: undefined }));
    expect(parse(missing.body).error).toBe("market is missing");
  });

  it("limits builds per client address, then lets it back in as the minute passes", async () => {
    let t = 0;
    const h = createBuildHandler({ build: async () => BUILT, now: () => t, perInstance: 1000 });
    for (let n = 0; n < BUILDS_PER_IP_PER_MINUTE; n++) expect((await h(post(INTENT))).status).toBe(200);
    const refused = await h(post(INTENT));
    expect(refused.status).toBe(429);
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    expect((await h(post(INTENT, { ip: "198.51.100.7" }))).status).toBe(200);
    t += 60_000 / BUILDS_PER_IP_PER_MINUTE;
    expect((await h(post(INTENT))).status).toBe(200);
    // Refused requests do not build: a malformed flood costs no provider request.
    let builds = 0;
    const g = createBuildHandler({ build: async () => (builds++, BUILT), now: () => t });
    for (let n = 0; n < 30; n++) await g(post(INTENT, { ip: "192.0.2.1" }));
    expect(builds).toBe(BUILDS_PER_IP_PER_MINUTE);
  });

  it("caps an instance's builds per minute and at once", async () => {
    const h = createBuildHandler({ build: async () => BUILT, perInstance: 2 });
    expect((await h(post(INTENT, { ip: "a" }))).status).toBe(200);
    expect((await h(post(INTENT, { ip: "b" }))).status).toBe(200);
    expect((await h(post(INTENT, { ip: "c" }))).status).toBe(503);
    let release: (b: BuiltIntent) => void = () => undefined;
    const slow = createBuildHandler({ build: () => new Promise((r) => (release = r)), atOnce: 1 });
    const held = slow(post(INTENT, { ip: "a" }));
    const second = await slow(post(INTENT, { ip: "b" }));
    expect([second.status, second.headers["retry-after"]]).toEqual([503, "2"]);
    release(BUILT);
    expect((await held).status).toBe(200);
    const third = slow(post(INTENT, { ip: "c" }));
    release(BUILT);
    expect((await third).status).toBe(200);
  });

  it("answers failures plainly, without the provider's address or a stack", async () => {
    const answer = async (e: unknown) => {
      const h = createBuildHandler({ build: async () => Promise.reject(e), secrets: [SECRET, new URL(SECRET).host] });
      const r = await h(post(INTENT));
      return { status: r.status, error: String(parse(r.body).error), body: r.body };
    };
    expect(await answer(new IntentReadError("the market"))).toMatchObject({ status: 502, error: expect.stringMatching(/did not answer while reading the market/) });
    expect(await answer(new IntentError("There is no market with this id on chain"))).toMatchObject({ status: 422, error: "There is no market with this id on chain" });
    const leaky = await answer(new Error(`fetch ${SECRET}/addresses failed at cardano-preprod.blockfrost-m1.demeter.example`));
    expect(leaky.status).toBe(422);
    expect(leaky.body).not.toMatch(/demeter|dmtr_|https?:|at Object|\.ts:/);
    expect(leaky.error).toMatch(/^The transaction could not be built: fetch \[address removed\]/);
    expect((await answer("thrown string")).error).toBe("The transaction could not be built");
  });
});

describe("helpers", () => {
  it("scrub removes URLs and the given secrets, and bounds the length", () => {
    expect(scrub("see http://x.example/a?b=1 and wss://y")).toBe("see [address removed] and [address removed]");
    expect(scrub("host abcd.example said no", ["abcd.example"])).toBe("host [removed] said no");
    expect(scrub("a\n b".repeat(300)).length).toBe(400);
  });

  it("rateLimiter refills evenly", () => {
    let t = 0;
    const l = rateLimiter(2, () => t);
    expect([l.take("k"), l.take("k")]).toEqual([0, 0]);
    expect(l.take("k")).toBe(30);
    t = 30_000;
    expect(l.take("k")).toBe(0);
  });

  it("the Node handler reads the provider as the proxy does, and refuses builds without one", async () => {
    expect(upstreamBase({ DEMETER_URL: "https://x.example/" })).toBe("https://x.example/api/v0");
    expect(upstreamBase({ BLOCKFROST_URL: "https://y.example/api/v0/" })).toBe("https://y.example/api/v0");
    expect(upstreamBase({ DEMETER_URL: "ftp://z" })).toBeNull();
    expect(upstreamBase({})).toBeNull();
    const out: { status?: number; headers?: Record<string, string>; body?: string } = {};
    await createNodeHandler({})(
      Object.assign((async function* () {})(), { method: "POST", headers: {} }),
      { writeHead: (s: number, h: Record<string, string>) => ((out.status = s), (out.headers = h)), end: (b?: string) => (out.body = b) },
    );
    expect(out.status).toBe(503);
    expect(out.body).toMatch(/no chain provider configured|no deployment record/);
    // A page that called can read why.
    expect(out.headers?.["access-control-allow-origin"]).toBe("*");
  });
});

describe("the Node handler on a provider that fails", () => {
  // A provider whose every answer is a 500, at an address with a key-like first label.
  const KEY = "dmtrkey0123456789abcdef";
  let upstream: Server;
  let base = "";
  let hits = 0;
  beforeAll(async () => {
    upstream = createServer((_req, res) => {
      hits++;
      res.writeHead(500, { "content-type": "application/json" }).end('{"error":"boom"}');
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const port = (upstream.address() as { port: number }).port;
    base = `http://${KEY}.localhost:${port}/api/v0`;
  });
  afterAll(() => upstream?.close());

  type Out = { status?: number; headers?: Record<string, string>; body?: string };
  const call = async (handler: ReturnType<typeof createNodeHandler>, opts: { body?: string; ip?: string; forwarded?: string; never?: boolean } = {}) => {
    const out: Out = {};
    const chunks = opts.never ? [] : [new TextEncoder().encode(opts.body ?? JSON.stringify(INTENT))];
    const body = opts.never
      ? { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<Uint8Array>>(() => undefined) }) }
      : (async function* () {
          yield* chunks;
        })();
    await handler(
      Object.assign(body, {
        method: "POST",
        headers: { "content-type": "application/json", ...(opts.forwarded ? { "x-forwarded-for": opts.forwarded } : {}) },
        socket: { remoteAddress: opts.ip ?? "192.0.2.10" },
      }),
      { writeHead: (s: number, h: Record<string, string>) => ((out.status = s), (out.headers = h)), end: (b?: string) => (out.body = b) },
    );
    return out;
  };

  it("says which read failed, and never names the provider, its host or the key in it", async () => {
    // Served from the loopback address; the key-like label is checked through secretsOf.
    const h = createNodeHandler({ DEMETER_URL: base.replace(`${KEY}.localhost`, "127.0.0.1") });
    const r = await call(h);
    expect(r.status).toBe(502);
    expect(JSON.parse(r.body!).error).toMatch(/did not answer while reading the market/);
    expect(r.body).not.toMatch(/127\.0\.0\.1|https?:|api\/v0/);
    expect(hits).toBeGreaterThan(0);
    expect(secretsOf(base)).toEqual([base, new URL(base).host, KEY]);
    expect(secretsOf("https://short.example/api/v0")).toEqual(["https://short.example/api/v0", "short.example"]);
  });

  it("counts clients by X-Forwarded-For only when told to trust it", async () => {
    const env = { DEMETER_URL: base.replace(`${KEY}.localhost`, "127.0.0.1") };
    const spoofed = createNodeHandler(env);
    const statuses: number[] = [];
    for (let n = 0; n <= BUILDS_PER_IP_PER_MINUTE; n++) statuses.push((await call(spoofed, { forwarded: `198.51.100.${n}` })).status!);
    // One socket address: the 11th is refused, whatever the header says.
    expect(statuses.slice(0, BUILDS_PER_IP_PER_MINUTE).every((s) => s === 502)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    const behindProxy = createNodeHandler(env, { trustForwarded: true });
    for (let n = 0; n <= BUILDS_PER_IP_PER_MINUTE; n++) expect((await call(behindProxy, { forwarded: `198.51.100.${n}` })).status).toBe(502);
    expect(createNodeHandler({ ...env, TRUST_PROXY: "true" })).toBeTypeOf("function");
  });

  it("gives up on a body that never arrives, and refuses one too large", async () => {
    const h = createNodeHandler({ DEMETER_URL: base.replace(`${KEY}.localhost`, "127.0.0.1") }, { bodyTimeoutMs: 50 });
    const slow = await call(h, { never: true, ip: "192.0.2.77" });
    expect([slow.status, JSON.parse(slow.body!).error]).toEqual([408, "The intent took too long to arrive"]);
    const big = await call(h, { body: "x".repeat(MAX_BODY_BYTES + 1), ip: "192.0.2.78" });
    expect(big.status).toBe(413);
    for (const r of [slow, big]) expect(r.headers?.["access-control-allow-origin"]).toBe("*");
  });
});
