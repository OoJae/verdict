// Address reads that fail loudly: Mesh answers fetchAddressUTxOs with [] on
// any provider error, so a rate limit reads as an empty address; the strict
// read throws instead, and still treats an address Blockfrost never saw as empty.
// On Koios, reads made together share one address_info call.

import { BlockfrostProvider, KoiosProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { AddressTooLargeError, KOIOS_BATCH_MAX, KOIOS_BODY_MAX, redactedHttpError, RETRY_MS, retryRateLimited, strictAddressUtxos } from "./provider.js";

const ADDR = "addr_test1wz0000000000000000000000000000000000000000000000000000";
const ADDR2 = "addr_test1wz1111111111111111111111111111111111111111111111111111";
const POLICY = "ab".repeat(28);
const TX = "cd".repeat(32);

type Reply = { data: unknown; status: number } | { error: number } | { thrown: unknown };
const httpError = (status: number) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });

/** Point a provider at a scripted HTTP client: `replies` answer the calls in order (or each call, as a function). */
function scripted<P extends object>(p: P, replies: Reply[] | ((url: string) => Reply)): { p: P; urls: string[]; bodies: unknown[] } {
  const urls: string[] = [];
  const bodies: unknown[] = [];
  const next = async (url: string, body?: unknown) => {
    urls.push(url);
    bodies.push(body);
    const r = typeof replies === "function" ? replies(url) : replies.shift();
    if (!r) throw new Error(`unexpected request ${url}`);
    if ("error" in r) throw httpError(r.error);
    if ("thrown" in r) throw r.thrown;
    return r;
  };
  (p as unknown as { _axiosInstance: unknown })._axiosInstance = { get: next, post: next };
  return { p, urls, bodies };
}

const koios = () => new (KoiosProvider as unknown as new (n: string) => KoiosProvider)("preprod");
const blockfrost = () => new BlockfrostProvider("preprodXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX");

const koiosRow = (ix: number, withAsset: boolean) => ({
  tx_hash: TX,
  tx_index: ix,
  value: "2000000",
  asset_list: withAsset ? [{ policy_id: POLICY, asset_name: "01", quantity: "1" }] : [],
  datum_hash: null,
  inline_datum: null,
  reference_script: null,
});
const bfRow = (ix: number) => ({
  tx_hash: TX,
  output_index: ix,
  address: ADDR,
  amount: [{ unit: "lovelace", quantity: "2000000" }],
  data_hash: null,
  inline_datum: null,
  reference_script_hash: null,
});

describe("strict address reads", () => {
  it("Koios: a rate limit is an error, not an empty address", async () => {
    const mesh = scripted(koios(), [{ error: 429 }]).p;
    expect(await mesh.fetchAddressUTxOs(ADDR)).toEqual([]); // Mesh's own read hides the failure
    const strict = strictAddressUtxos(scripted(koios(), [{ error: 429 }]).p, "koios");
    await expect(strict.fetchAddressUTxOs(ADDR)).rejects.toThrow(/429/);
    const timeout = strictAddressUtxos(scripted(koios(), [{ error: 504 }]).p, "koios");
    await expect(timeout.fetchAddressUTxOs(ADDR)).rejects.toThrow(/504/);
  });

  it("Koios: reads the address's UTxOs and filters by asset", async () => {
    const answer = { data: [{ utxo_set: [koiosRow(0, true), koiosRow(1, false)] }], status: 200 };
    const p = strictAddressUtxos(scripted(koios(), [answer, answer, { data: [], status: 200 }]).p, "koios");
    expect((await p.fetchAddressUTxOs(ADDR)).map((u) => u.input.outputIndex)).toEqual([0, 1]);
    const held = await p.fetchAddressUTxOs(ADDR, `${POLICY}01`);
    expect(held.map((u) => u.input.outputIndex)).toEqual([0]);
    expect(held[0]!.output.amount).toEqual([
      { unit: "lovelace", quantity: "2000000" },
      { unit: `${POLICY}01`, quantity: "1" },
    ]);
    expect(await p.fetchAddressUTxOs(ADDR)).toEqual([]); // an unused address
  });

  it("Koios: reads made together share one call; each caller gets its own UTxOs", async () => {
    const answer = {
      data: [
        { address: ADDR, utxo_set: [koiosRow(0, true), koiosRow(1, false)] },
        { address: ADDR2, utxo_set: [koiosRow(2, false)] },
      ],
      status: 200,
    };
    const s = scripted(koios(), [answer]);
    const p = strictAddressUtxos(s.p, "koios");
    const unseen = "addr_test1wz2222222222222222222222222222222222222222222222222222";
    const [a, b, held, again, none] = await Promise.all([
      p.fetchAddressUTxOs(ADDR),
      p.fetchAddressUTxOs(ADDR2),
      p.fetchAddressUTxOs(ADDR, `${POLICY}01`),
      p.fetchAddressUTxOs(ADDR),
      p.fetchAddressUTxOs(unseen),
    ]);
    expect(s.urls).toEqual(["address_info"]);
    expect(s.bodies).toEqual([{ _addresses: [ADDR, ADDR2, unseen] }]); // ADDR asked for once
    expect(a.map((u) => u.input.outputIndex)).toEqual([0, 1]);
    expect(b.map((u) => [u.input.outputIndex, u.output.address])).toEqual([[2, ADDR2]]);
    expect(held.map((u) => u.input.outputIndex)).toEqual([0]);
    expect(again).toEqual(a);
    expect(again[0]).not.toBe(a[0]);
    expect(none).toEqual([]);
  });

  it("Koios: a failed shared call fails every read in it; large batches split", async () => {
    const p = strictAddressUtxos(scripted(koios(), [{ error: 429 }]).p, "koios");
    const both = [p.fetchAddressUTxOs(ADDR), p.fetchAddressUTxOs(ADDR2)];
    await expect(both[0]).rejects.toThrow(/429/);
    await expect(both[1]).rejects.toThrow(/429/);

    // Several addresses and a row that does not say which one it is: refuse.
    const vague = strictAddressUtxos(scripted(koios(), [{ data: [{ utxo_set: [koiosRow(0, false)] }], status: 200 }]).p, "koios");
    const two = [vague.fetchAddressUTxOs(ADDR), vague.fetchAddressUTxOs(ADDR2)];
    await expect(two[0]).rejects.toThrow(/unexpected answer/);
    await expect(two[1]).rejects.toThrow(/unexpected answer/);

    // At most KOIOS_BATCH_MAX addresses per call...
    const short = Array.from({ length: KOIOS_BATCH_MAX + 1 }, (_, k) => `a${k}`);
    const s = scripted(koios(), Array.from({ length: 4 }, () => ({ data: [], status: 200 })));
    const big = strictAddressUtxos(s.p, "koios");
    expect(await Promise.all(short.map((a) => big.fetchAddressUTxOs(a)))).toEqual(short.map(() => []));
    expect(s.bodies.map((b) => (b as { _addresses: string[] })._addresses.length)).toEqual([KOIOS_BATCH_MAX, 1]);

    // ...and at most KOIOS_BODY_MAX bytes of body (wallet addresses are 108 characters).
    const wallets = Array.from({ length: 20 }, (_, k) => `addr_test1qz${String(k).padStart(98, "0")}`);
    const w = scripted(koios(), Array.from({ length: 10 }, () => ({ data: [], status: 200 })));
    const wp = strictAddressUtxos(w.p, "koios");
    await Promise.all(wallets.map((a) => wp.fetchAddressUTxOs(a)));
    expect(w.bodies.length).toBeGreaterThan(2);
    for (const b of w.bodies) expect(JSON.stringify(b).length).toBeLessThanOrEqual(KOIOS_BODY_MAX);
    expect(w.bodies.flatMap((b) => (b as { _addresses: string[] })._addresses)).toEqual(wallets);
  });

  it("Blockfrost: pages until empty; 404 is an empty address; any other failure throws", async () => {
    const two = scripted(blockfrost(), [{ data: [bfRow(0), bfRow(1)], status: 200 }, { data: [bfRow(2)], status: 200 }, { data: [], status: 200 }]);
    const p = strictAddressUtxos(two.p, "blockfrost");
    expect((await p.fetchAddressUTxOs(ADDR, `${POLICY}01`)).map((u) => u.input.outputIndex)).toEqual([0, 1, 2]);
    expect(two.urls).toEqual([1, 2, 3].map((n) => `addresses/${ADDR}/utxos/${POLICY}01?page=${n}`));

    expect(await strictAddressUtxos(scripted(blockfrost(), [{ error: 404 }]).p, "blockfrost").fetchAddressUTxOs(ADDR)).toEqual([]);

    const mesh = scripted(blockfrost(), [{ error: 429 }]).p;
    expect(await mesh.fetchAddressUTxOs(ADDR)).toEqual([]); // Mesh's own read hides the failure
    const strict = strictAddressUtxos(scripted(blockfrost(), [{ error: 429 }]).p, "blockfrost");
    await expect(strict.fetchAddressUTxOs(ADDR)).rejects.toThrow(/429/);
    const late = strictAddressUtxos(scripted(blockfrost(), [{ data: [bfRow(0)], status: 200 }, { error: 500 }]).p, "blockfrost");
    await expect(late.fetchAddressUTxOs(ADDR)).rejects.toThrow(/500/); // a failed second page is not a short list
  });

  it("Blockfrost with a page limit: stops at a short page, and refuses an address with more than it reads", async () => {
    const full = Array.from({ length: 100 }, (_, i) => bfRow(i));
    // Two full pages and a short one: three requests, no fourth to see it empty.
    const fits = scripted(blockfrost(), [{ data: full, status: 200 }, { data: full, status: 200 }, { data: [bfRow(0)], status: 200 }]);
    expect(await strictAddressUtxos(fits.p, "blockfrost", { maxPages: 3 }).fetchAddressUTxOs(ADDR)).toHaveLength(201);
    expect(fits.urls).toHaveLength(3);
    // Three full pages: the fourth is not read, and the read is refused.
    const crowded = scripted(blockfrost(), () => ({ data: full, status: 200 }));
    const e = await strictAddressUtxos(crowded.p, "blockfrost", { maxPages: 3 }).fetchAddressUTxOs(ADDR).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AddressTooLargeError);
    expect((e as AddressTooLargeError).utxos).toBe(300);
    expect(crowded.urls).toEqual([1, 2, 3].map((n) => `addresses/${ADDR}/utxos?page=${n}`));
  });

  it("Koios: a UTxO with a native reference script (bytes null) is read with its script marked by hash, and every read sharing the call settles", async () => {
    // What db-sync serves for a timelock: a hash, a JSON value, no bytes. Mesh's own conversion throws on it.
    const timelock = { hash: POLICY, bytes: null, value: { type: "sig", keyHash: "cd".repeat(28) }, type: "timelock", size: null };
    const answer = {
      data: [
        { address: ADDR, utxo_set: [koiosRow(0, false), { ...koiosRow(1, false), reference_script: timelock }] },
        { address: ADDR2, utxo_set: [koiosRow(2, false)] },
      ],
      status: 200,
    };
    const escaped: unknown[] = [];
    const onEscape = (e: unknown) => void escaped.push(e);
    process.on("unhandledRejection", onEscape);
    try {
      const p = strictAddressUtxos(scripted(koios(), [answer]).p, "koios");
      const late = new Promise<"still waiting">((r) => setTimeout(() => r("still waiting"), 1000));
      const [a, b] = await Promise.all([p.fetchAddressUTxOs(ADDR), p.fetchAddressUTxOs(ADDR2)].map((r) => Promise.race([r, late])));
      expect(a).not.toBe("still waiting");
      expect(b).not.toBe("still waiting");
      const [plain, scripted_] = a as Awaited<ReturnType<typeof p.fetchAddressUTxOs>>;
      expect(plain!.output.scriptRef).toBeUndefined();
      expect([scripted_!.output.scriptRef, scripted_!.output.scriptHash]).toEqual([POLICY, POLICY]);
      expect((b as unknown[]).length).toBe(1);

      // A row that cannot be read at all fails the reads of its address, and only those.
      const broken = { data: [{ address: ADDR, utxo_set: [{ tx_hash: TX, tx_index: 0 }] }, { address: ADDR2, utxo_set: [koiosRow(2, false)] }], status: 200 };
      const q = strictAddressUtxos(scripted(koios(), [broken]).p, "koios");
      const both = [q.fetchAddressUTxOs(ADDR), q.fetchAddressUTxOs(ADDR2)].map((r) => Promise.race([r, late]));
      await expect(both[0]).rejects.toThrow();
      expect(((await both[1]) as unknown[]).length).toBe(1);
      await new Promise((r) => setTimeout(r, 50));
      expect(escaped).toEqual([]);
    } finally {
      process.off("unhandledRejection", onEscape);
    }
  });

  it("Koios: a row without its UTxO list is an error, not an empty address", async () => {
    const p = strictAddressUtxos(scripted(koios(), [{ data: [{ address: ADDR }], status: 200 }]).p, "koios");
    await expect(p.fetchAddressUTxOs(ADDR)).rejects.toThrow(/unexpected answer/);
  });

  it("Blockfrost: reference scripts are marked by hash and cost no requests", async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({ ...bfRow(i), reference_script_hash: POLICY }));
    const s = scripted(blockfrost(), (url) => (url.endsWith("?page=1") ? { data: page, status: 200 } : url.includes("?page=") ? { data: [], status: 200 } : { error: 500 }));
    const utxos = await strictAddressUtxos(s.p, "blockfrost").fetchAddressUTxOs(ADDR);
    expect(s.urls).toEqual([`addresses/${ADDR}/utxos?page=1`, `addresses/${ADDR}/utxos?page=2`]);
    expect(utxos).toHaveLength(100);
    expect(utxos.every((u) => u.output.scriptRef === POLICY && u.output.scriptHash === POLICY)).toBe(true);
  });

  it("Blockfrost: a 404 after page one is an error, not the whole address", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => bfRow(i));
    const p = strictAddressUtxos(scripted(blockfrost(), [{ data: page1, status: 200 }, { error: 404 }]).p, "blockfrost");
    await expect(p.fetchAddressUTxOs(ADDR)).rejects.toThrow(/404/);
  });

  it("a failed read's error keeps its status and code, never the request's host or key", async () => {
    const key = "dmtr_blockfrost1fakekeyfakekeyfakekey";
    const host = `${key}.cardano-preprod.blockfrost-m1.dmtr.host`;
    // What axios throws when DNS fails: the message names the host, the config holds the URL.
    const dns = Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), {
      code: "ENOTFOUND",
      isAxiosError: true,
      config: { baseURL: `https://${host}/api/v0`, url: `addresses/${ADDR}/utxos?page=1` },
      request: { _currentUrl: `https://${host}/api/v0/addresses` },
    });
    for (const p of [strictAddressUtxos(scripted(blockfrost(), [{ thrown: dns }]).p, "blockfrost"), strictAddressUtxos(scripted(koios(), [{ thrown: dns }]).p, "koios")]) {
      const e = (await p.fetchAddressUTxOs(ADDR).catch((x: unknown) => x)) as Error & { code?: string };
      expect(e.message).toBe("Request failed: ENOTFOUND");
      expect(e.code).toBe("ENOTFOUND");
      expect(`${e.message} ${e.stack} ${JSON.stringify(e)}`).not.toMatch(/fakekey/i);
    }
    const limited = redactedHttpError(Object.assign(httpError(429), { response: { status: 429, data: "Exceeded Tier Limit, count was 5437" } }));
    expect(limited.message).toMatch(/status code 429: Koios's daily limit/);
    expect((limited as Error & { response?: unknown }).response).toEqual({ status: 429, data: "Exceeded Tier Limit, count was 5437" });
  });

  it("leaves a provider without the expected internals unchanged", () => {
    const other = { fetchAddressUTxOs: async () => [] };
    expect(strictAddressUtxos(other, "koios").fetchAddressUTxOs).toBe(other.fetchAddressUTxOs);
  });
});

describe("rate-limited requests", () => {
  const limited = (data?: string) => ({ status: 429, data });
  /** A client that refuses `refusals` times, then answers. */
  function refusing(refusals: { status: number; data?: string }[]) {
    const calls: unknown[][] = [];
    const waits: number[] = [];
    const go = async (...a: unknown[]) => {
      calls.push(a);
      const r = refusals.shift();
      if (r) throw Object.assign(new Error(`Request failed with status code ${r.status}`), { response: r });
      return { data: "ok", status: 200 };
    };
    const p = retryRateLimited({ _axiosInstance: { get: go, post: go } }, { sleep: async (ms) => void waits.push(ms) });
    return { http: p._axiosInstance, calls, waits };
  }

  it("retries a 429 after a growing wait, a submission included", async () => {
    const r = refusing([limited(), limited()]);
    expect(await r.http.get("blocks/latest")).toEqual({ data: "ok", status: 200 });
    expect(r.calls).toHaveLength(3);
    for (const [i, ms] of r.waits.entries()) expect(Math.abs(ms / RETRY_MS[i]! - 1)).toBeLessThanOrEqual(0.25);
    const s = refusing([limited()]);
    const headers = { headers: { "Content-Type": "application/cbor" } };
    await s.http.post("tx/submit", "cbor", headers);
    expect(s.calls).toEqual([["tx/submit", "cbor", headers], ["tx/submit", "cbor", headers]]);
  });

  it("gives up after the last wait, and at once on any other error or Koios's daily limit", async () => {
    const long = refusing(Array.from({ length: 9 }, () => limited()));
    await expect(long.http.get("x")).rejects.toThrow(/429/);
    expect(long.calls).toHaveLength(RETRY_MS.length + 1);
    for (const e of [{ status: 500 }, { status: 404 }, limited("Exceeded Tier Limit, count was 5437")]) {
      const r = refusing([e]);
      await expect(r.http.get("x")).rejects.toThrow(String(e.status));
      expect(r.calls).toHaveLength(1);
    }
    const bare = { fetchAddressUTxOs: async () => [] };
    expect(retryRateLimited(bare)).toBe(bare);
  });
});
