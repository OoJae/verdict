// Address reads that fail loudly.
//
// Mesh 2.0.1's BlockfrostProvider and KoiosProvider answer fetchAddressUTxOs
// with [] on any error: a rate limit, a timeout or a 5xx reads as an empty
// address. Every Verdict reader starts from an address read, so a failing
// provider would make a market "not exist" and a pool "hold nothing".
// strictAddressUtxos re-implements that one read on the provider's own HTTP
// client so a failed read throws. An address Blockfrost has never seen (404)
// is still empty. Browser-safe.

import type { UTxO } from "@meshsdk/core";

type Http = {
  get(url: string): Promise<{ data: unknown; status: number }>;
  post(url: string, body: unknown): Promise<{ data: unknown; status: number }>;
};
type Internals = {
  _axiosInstance?: Http;
  toUTxO?: (u: unknown, x: string) => UTxO | Promise<UTxO>;
  fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]>;
};

export type AddressReadKind = "koios" | "blockfrost";

const statusOf = (e: unknown): number | undefined => (e as { response?: { status?: number } } | null)?.response?.status;

const withAsset = (utxos: UTxO[], asset?: string) =>
  asset === undefined ? utxos : utxos.filter((u) => u.output.amount.some((a) => a.unit === asset));

/**
 * Replace `p.fetchAddressUTxOs` with a version that throws when the provider
 * fails. `kind` names the provider's API (the classes may come from different
 * copies of @meshsdk/core, so `instanceof` is not used). A provider without
 * the expected internals is returned unchanged.
 */
export function strictAddressUtxos<P extends object>(p: P, kind: AddressReadKind): P {
  const i = p as unknown as Internals;
  const http = i._axiosInstance;
  const toUTxO = i.toUTxO?.bind(p);
  if (!http || !toUTxO) return p;
  if (kind === "koios") {
    i.fetchAddressUTxOs = async (address, asset) => {
      const { data } = await http.post("address_info", { _addresses: [address] });
      if (!Array.isArray(data)) throw new Error("Koios address_info: unexpected answer");
      const utxos = await Promise.all(
        (data as { utxo_set?: unknown[] }[]).flatMap((x) => x.utxo_set ?? []).map((u) => toUTxO(u, address)),
      );
      return withAsset(utxos, asset);
    };
  } else {
    i.fetchAddressUTxOs = async (address, asset) => {
      const url = `addresses/${address}/utxos` + (asset !== undefined ? `/${asset}` : "");
      const out: UTxO[] = [];
      for (let page = 1; ; page++) {
        let data: unknown;
        try {
          ({ data } = await http.get(`${url}?page=${page}`));
        } catch (e) {
          if (statusOf(e) === 404) return out; // never used: empty
          throw e;
        }
        if (!Array.isArray(data)) throw new Error("Blockfrost addresses/utxos: unexpected answer");
        if (data.length === 0) return out;
        out.push(...(await Promise.all(data.map((u) => toUTxO(u, (u as { tx_hash: string }).tx_hash)))));
      }
    };
  }
  return p;
}
