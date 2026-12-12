import { describe, expect, it } from "vitest";

import { forgetReads, READ_TTL_MS, shareReads } from "./reads";

type Call = { method: string; url: string; body?: unknown };

/** A provider whose HTTP client answers every request with a fresh numbered body. */
function counting(fail: (c: Call) => boolean = () => false) {
  const calls: Call[] = [];
  let n = 0;
  const answer = async (c: Call) => {
    calls.push(c);
    await Promise.resolve();
    if (fail(c)) throw Object.assign(new Error("Request failed with status code 429"), { response: { status: 429 } });
    return { data: { n: ++n, rows: [{ v: 1 }] }, status: 200 };
  };
  const http = {
    get: (url: string, ...rest: unknown[]) => answer({ method: "GET", url, body: rest[0] }),
    post: (url: string, body?: unknown) => answer({ method: "POST", url, body }),
  };
  return { p: { _axiosInstance: http, other: 1 }, calls };
}

describe("shared reads", () => {
  it("identical reads made together share one request; each caller gets its own copy", async () => {
    const { p, calls } = counting();
    const ax = shareReads(p)._axiosInstance;
    const [a, b, c] = await Promise.all([ax.get("tip"), ax.get("tip"), ax.post("address_info", { _addresses: ["x"] })]);
    expect(calls.map((c) => c.url)).toEqual(["tip", "address_info"]);
    expect(a.data).toEqual(b.data);
    expect(a.data).not.toBe(b.data);
    (a.data as { rows: { v: number }[] }).rows[0]!.v = 99;
    expect((b.data as { rows: { v: number }[] }).rows[0]!.v).toBe(1);
    expect(c.status).toBe(200);
  });

  it("keeps a read for READ_TTL_MS, genesis for the page's life", async () => {
    let t = 1_000;
    const { p, calls } = counting();
    const ax = shareReads(p, () => t)._axiosInstance;
    await ax.get("tip");
    await ax.get("genesis");
    t += READ_TTL_MS - 1;
    await ax.get("tip");
    expect(calls).toHaveLength(2);
    t += 1;
    await ax.get("tip");
    t += 24 * 3600_000;
    await ax.get("genesis");
    expect(calls.map((c) => c.url)).toEqual(["tip", "genesis", "tip"]);
  });

  it("never keeps a failure, a write or a submission; a submission drops what was kept", async () => {
    let failing = true;
    const { p, calls } = counting((c) => c.url === "tip" && failing);
    const ax = shareReads(p)._axiosInstance;
    await expect(ax.get("tip")).rejects.toThrow(/429/);
    failing = false;
    await ax.get("tip"); // asked again
    await ax.post("ogmios", { method: "evaluateTransaction" });
    await ax.post("ogmios", { method: "evaluateTransaction" });
    await ax.get("tip"); // still kept
    expect(calls.map((c) => c.url)).toEqual(["tip", "tip", "ogmios", "ogmios"]);
    await ax.post("submittx", "cbor");
    await ax.get("tip"); // dropped by the submission
    await ax.post("address_info", { _addresses: ["a"] });
    await ax.post("address_info", { _addresses: ["b"] }); // a different body is a different read
    expect(calls.map((c) => c.url)).toEqual(["tip", "tip", "ogmios", "ogmios", "submittx", "tip", "address_info", "address_info"]);
  });

  it("sends a POST read it does not share (the batched asset_info) through with its body", async () => {
    const { p, calls } = counting();
    const ax = shareReads(p)._axiosInstance;
    const body = { _asset_list: [["ab".repeat(28), "01"], ["ab".repeat(28), "02"]] };
    await ax.post("asset_info", body);
    expect(calls).toEqual([{ method: "POST", url: "asset_info", body }]);
  });

  it("forgetReads drops reads but keeps genesis; a provider without an HTTP client is unchanged", async () => {
    const { p, calls } = counting();
    const ax = shareReads(p)._axiosInstance;
    await ax.get("genesis");
    await ax.get("addresses/x/utxos?page=1");
    forgetReads(p);
    await ax.get("genesis");
    await ax.get("addresses/x/utxos?page=1");
    expect(calls.map((c) => c.url)).toEqual(["genesis", "addresses/x/utxos?page=1", "addresses/x/utxos?page=1"]);

    const bare = { fetchAddressUTxOs: async () => [] };
    expect(shareReads(bare)).toBe(bare);
    forgetReads(bare); // no-op
  });
});
