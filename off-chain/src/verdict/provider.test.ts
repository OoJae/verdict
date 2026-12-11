// Address reads that fail loudly: Mesh answers fetchAddressUTxOs with [] on
// any provider error, so a rate limit reads as an empty address; the strict
// read throws instead, and still treats an address Blockfrost never saw as empty.

import { BlockfrostProvider, KoiosProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { strictAddressUtxos } from "./provider.js";

const ADDR = "addr_test1wz0000000000000000000000000000000000000000000000000000";
const POLICY = "ab".repeat(28);
const TX = "cd".repeat(32);

type Reply = { data: unknown; status: number } | { error: number };
const httpError = (status: number) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });

/** Point a provider at a scripted HTTP client: `replies` answer the calls in order. */
function scripted<P extends object>(p: P, replies: Reply[]): { p: P; urls: string[] } {
  const urls: string[] = [];
  const next = async (url: string) => {
    urls.push(url);
    const r = replies.shift();
    if (!r) throw new Error(`unexpected request ${url}`);
    if ("error" in r) throw httpError(r.error);
    return r;
  };
  (p as unknown as { _axiosInstance: unknown })._axiosInstance = { get: next, post: next };
  return { p, urls };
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

  it("leaves a provider without the expected internals unchanged", () => {
    const other = { fetchAddressUTxOs: async () => [] };
    expect(strictAddressUtxos(other, "koios").fetchAddressUTxOs).toBe(other.fetchAddressUTxOs);
  });
});
