// Reads by payment credential (credential.ts): each provider API's request,
// its answer read as Mesh reads UTxOs, and Blockfrost's fallback to the
// script's tokens when an endpoint refuses a credential. The DAO readers
// built on them are tested on the TxEmulator (dao.test.ts).

import {
  BlockfrostProvider,
  type IFetcher,
  KoiosProvider,
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { bech32Of, credentialReads, paymentScriptOf, type ScriptReads, scriptTokenUtxos, stakePartOf } from "./credential.js";

const HASH = "ab".repeat(28);
const STAKE = "cd".repeat(28);
const KEY = "ef".repeat(28);
const TX = "12".repeat(32);
const OWN = serializeAddressObj(scriptAddress(HASH), 0);
const VARIANT = serializeAddressObj(scriptAddress(HASH, STAKE), 0);
const KEYED = serializeAddressObj(pubKeyAddress(KEY), 0);
const NFT = `${HASH}0a`;

type Reply = { data: unknown; status: number } | { error: number; data?: unknown };
const httpError = (status: number, data?: unknown) =>
  Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
/** What Blockfrost answers for an address it cannot read: Demeter's endpoints may answer so for a credential. */
const INVALID_ADDRESS = { status_code: 400, error: "Bad Request", message: "Invalid address for this network or malformed address format." };

/** Point a provider at an HTTP client that answers by URL; every request is recorded. */
function scripted<P extends object>(p: P, answer: (url: string, body?: unknown) => Reply | undefined) {
  const calls: { url: string; body?: unknown }[] = [];
  const call = async (url: string, body?: unknown) => {
    calls.push({ url, body });
    const r = answer(url, body);
    if (!r) throw new Error(`unexpected request ${url}`);
    if ("error" in r) throw httpError(r.error, r.data);
    return r;
  };
  (p as unknown as { _axiosInstance: unknown })._axiosInstance = { get: call, post: call };
  return { p: p as P & ScriptReads, calls };
}

const ok = (data: unknown): Reply => ({ data, status: 200 });
const bfRow = (ix: number, address: string, script: string | null = null) => ({
  tx_hash: TX,
  output_index: ix,
  address,
  amount: [
    { unit: "lovelace", quantity: "2000000" },
    { unit: NFT, quantity: "1" },
  ],
  data_hash: null,
  inline_datum: null,
  reference_script_hash: script,
});

describe("bech32 of a hash", () => {
  it("encodes as an address does", () => {
    // An enterprise address is its header byte and its credential's hash.
    expect(bech32Of("addr_test", `70${HASH}`)).toBe(OWN);
    expect(bech32Of("addr_test", `60${KEY}`)).toBe(KEYED);
    expect(bech32Of("script", HASH)).toMatch(/^script1[02-9ac-hj-np-z]{51}$/);
    expect(paymentScriptOf(VARIANT)).toBe(HASH);
    expect(paymentScriptOf(KEYED)).toBeNull();
    expect(paymentScriptOf("not an address")).toBeNull();
  });

  it("reads an address's stake part from its header: a key, a script, a pointer, or none", () => {
    expect(stakePartOf(VARIANT)).toBe("key");
    expect(stakePartOf(serializeAddressObj(pubKeyAddress(KEY, STAKE), 0))).toBe("key");
    expect(stakePartOf(serializeAddressObj(scriptAddress(HASH, STAKE, true), 0))).toBe("script");
    expect(stakePartOf(serializeAddressObj(pubKeyAddress(KEY, STAKE, true), 1))).toBe("script");
    // Pointer addresses (CIP-19 types 4 and 5): the payment hash, then a pointer of three variable-length numbers.
    expect(stakePartOf(bech32Of("addr_test", `50${HASH}010203`))).toBe("pointer");
    expect(stakePartOf(bech32Of("addr", `41${KEY}8101`))).toBe("pointer");
    expect(stakePartOf(OWN)).toBeNull();
    expect(stakePartOf(KEYED)).toBeNull();
    expect(stakePartOf(bech32Of("stake_test", `e0${STAKE}`))).toBeNull();
    expect(stakePartOf("not an address")).toBeNull();
    expect(stakePartOf("")).toBeNull();
  });
});

describe("credential reads", () => {
  it("Blockfrost: reads addresses/script1.../utxos, page by page, with reference scripts marked", async () => {
    const url = `addresses/${bech32Of("script", HASH)}/utxos`;
    const { p, calls } = scripted(new BlockfrostProvider("http://localhost/api/v0"), (u) =>
      u === `${url}?page=1` ? ok([bfRow(0, OWN), bfRow(1, VARIANT, KEY)]) : u === `${url}?page=2` ? ok([]) : undefined,
    );
    credentialReads(p, "blockfrost");
    const got = await p.fetchScriptUTxOs(HASH);
    expect(calls.map((c) => c.url)).toEqual([`${url}?page=1`, `${url}?page=2`]);
    expect(got.map((u) => [u.input.outputIndex, u.output.address, u.output.scriptRef ?? null])).toEqual([
      [0, OWN, null],
      [1, VARIANT, KEY],
    ]);
  });

  it("Blockfrost: a credential never seen (404) is empty; any other failure throws", async () => {
    const never = scripted(new BlockfrostProvider("http://localhost/api/v0"), () => ({ error: 404 })).p;
    expect(await credentialReads(never, "blockfrost").fetchScriptUTxOs(HASH)).toEqual([]);
    const down = scripted(new BlockfrostProvider("http://localhost/api/v0"), () => ({ error: 503 })).p;
    await expect(credentialReads(down, "blockfrost").fetchScriptUTxOs(HASH)).rejects.toThrow(/503/);
  });

  it("Blockfrost: an endpoint that refuses a credential as an invalid address (400) is read by the script's tokens, from then on", async () => {
    const held = `addresses/${VARIANT}/utxos/${NFT}`;
    const { p, calls } = scripted(new BlockfrostProvider("http://localhost/api/v0"), (u) => {
      if (u.startsWith("addresses/script1")) return { error: 400, data: INVALID_ADDRESS };
      if (u === `assets/policy/${HASH}?page=1`) return ok([{ asset: NFT, quantity: "1" }, { asset: `${HASH}0b`, quantity: "0" }]);
      if (u === `assets/${NFT}/addresses?page=1`) return ok([{ address: VARIANT, quantity: "1" }, { address: KEYED, quantity: "1" }]);
      if (u === `${held}?page=1`) return ok([bfRow(3, VARIANT)]);
      if (u.endsWith("?page=2")) return ok([]);
      return undefined;
    });
    credentialReads(p, "blockfrost");
    expect((await p.fetchScriptUTxOs(HASH)).map((u) => [u.input.outputIndex, u.output.address])).toEqual([[3, VARIANT]]);
    // A burned token (quantity 0) and a holder the script does not lock are not followed.
    expect(calls.some((c) => c.url.includes(`${HASH}0b`) || c.url.includes(KEYED))).toBe(false);
    const before = calls.length;
    await p.fetchScriptUTxOs(HASH);
    expect(calls.slice(before).some((c) => c.url.startsWith("addresses/script1"))).toBe(false);
  });

  it("Blockfrost: any other 400 is thrown, and the next read asks for the credential again", async () => {
    const url = `addresses/${bech32Of("script", HASH)}/utxos`;
    let refuse = true;
    const { p, calls } = scripted(new BlockfrostProvider("http://localhost/api/v0"), (u) => {
      if (u === `${url}?page=1` && refuse) return { error: 400, data: { status_code: 400, error: "Bad Request", message: "Backend timed out" } };
      if (u === `${url}?page=1`) return ok([bfRow(0, OWN)]);
      if (u === `${url}?page=2`) return ok([]);
      return undefined;
    });
    credentialReads(p, "blockfrost");
    await expect(p.fetchScriptUTxOs(HASH)).rejects.toThrow(/400/);
    // A 400 with no body at all is not a refusal either.
    const bare = scripted(new BlockfrostProvider("http://localhost/api/v0"), () => ({ error: 400 })).p;
    await expect(credentialReads(bare, "blockfrost").fetchScriptUTxOs(HASH)).rejects.toThrow(/400/);
    refuse = false;
    expect((await p.fetchScriptUTxOs(HASH)).map((u) => u.output.address)).toEqual([OWN]);
    expect(calls.some((c) => c.url.startsWith("assets/"))).toBe(false);
  });

  it("Koios: posts credential_utxos and skips spent rows", async () => {
    const row = (ix: number, address: string, extra: object = {}) => ({
      tx_hash: TX,
      tx_index: ix,
      address,
      value: "2000000",
      asset_list: [{ policy_id: HASH, asset_name: "0a", quantity: "1" }],
      datum_hash: null,
      inline_datum: null,
      reference_script: null,
      ...extra,
    });
    const { p, calls } = scripted(new (KoiosProvider as unknown as new (n: string) => KoiosProvider)("preprod"), (u) =>
      u.startsWith("credential_utxos?")
        ? ok([row(0, OWN), row(1, VARIANT, { is_spent: true }), row(2, VARIANT, { reference_script: { hash: KEY, type: "native" } })])
        : undefined,
    );
    credentialReads(p, "koios");
    const got = await p.fetchScriptUTxOs(HASH);
    expect(calls).toEqual([{ url: "credential_utxos?offset=0&limit=1000", body: { _payment_credentials: [HASH], _extended: true } }]);
    expect(got.map((u) => [u.input.outputIndex, u.output.address, u.output.scriptRef ?? null])).toEqual([
      [0, OWN, null],
      [2, VARIANT, KEY],
    ]);
    expect(got[0]!.output.amount).toEqual([
      { unit: "lovelace", quantity: "2000000" },
      { unit: NFT, quantity: "1" },
    ]);
  });

  it("Yaci: reads addresses/addr_vkh1.../utxos (Yaci matches the hash, key or script)", async () => {
    const url = `addresses/${bech32Of("addr_vkh", HASH)}/utxos`;
    const { p, calls } = scripted(new YaciProvider("http://localhost/api/v1/"), (u) =>
      u === `${url}?count=100&page=1` ? ok([bfRow(0, VARIANT)]) : u === `${url}?count=100&page=2` ? ok([]) : undefined,
    );
    credentialReads(p, "yaci");
    expect((await p.fetchScriptUTxOs(HASH)).map((u) => u.output.address)).toEqual([VARIANT]);
    expect(calls).toHaveLength(2);
  });
});

describe("scriptTokenUtxos", () => {
  const utxo = (ix: number, address: string, unit = NFT): UTxO => ({
    input: { txHash: TX, outputIndex: ix },
    output: {
      address,
      amount: [
        { unit: "lovelace", quantity: "2000000" },
        { unit, quantity: "1" },
      ],
    },
  });

  it("keeps the script's outputs that hold one of its tokens, each once", async () => {
    const all = [utxo(0, OWN), utxo(1, VARIANT), utxo(1, VARIANT), utxo(2, KEYED), utxo(3, VARIANT, `${STAKE}0a`)];
    const reads = { fetchScriptUTxOs: async () => all } as unknown as IFetcher;
    expect((await scriptTokenUtxos(reads, HASH)).map((u) => u.input.outputIndex)).toEqual([0, 1]);
    // A local ledger that lists all its UTxOs (the TxEmulator's `utxos()`).
    const ledger = { utxos: () => all } as unknown as IFetcher;
    expect((await scriptTokenUtxos(ledger, HASH)).map((u) => u.input.outputIndex)).toEqual([0, 1]);
  });

  it("throws for a fetcher that cannot list by payment credential", async () => {
    const bare = { fetchAddressUTxOs: async () => [] } as unknown as IFetcher;
    await expect(scriptTokenUtxos(bare, HASH)).rejects.toThrow(
      /^This provider cannot list UTxOs by payment credential, so a poll or ballot at a script's address with any stake part would be missed\. Give it that read with credentialReads\(provider, kind\)\.$/,
    );
  });
});
