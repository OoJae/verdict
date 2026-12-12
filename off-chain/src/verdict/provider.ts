// Address reads that fail loudly.
//
// Mesh 2.0.1's BlockfrostProvider and KoiosProvider answer fetchAddressUTxOs
// with [] on any error: a rate limit, a timeout or a 5xx reads as an empty
// address. Every Verdict reader starts from an address read, so a failing
// provider would make a market "not exist" and a pool "hold nothing".
// strictAddressUtxos re-implements that one read on the provider's own HTTP
// client so a failed read throws. An address Blockfrost has never seen (404)
// is still empty. On Koios, address reads made within a few milliseconds of
// each other share one address_info call (it takes a list of addresses): a
// page that reads five script addresses at once costs one request, not five.
// Browser-safe.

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
    const read = koiosAddressReader(http, toUTxO);
    i.fetchAddressUTxOs = async (address, asset) => withAsset(await read(address), asset);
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

/** Address reads queued within this many ms share one Koios call. */
export const KOIOS_BATCH_MS = 10;
/** Most addresses in one Koios address_info call. */
export const KOIOS_BATCH_MAX = 50;
/** Largest request body: Koios's public tier refuses bodies over 1 kB. */
export const KOIOS_BODY_MAX = 1000;

type Waiter = { resolve: (u: UTxO[]) => void; reject: (e: unknown) => void };
type KoiosRow = { address?: unknown; utxo_set?: unknown[] };

/**
 * Reads of the addresses requested within KOIOS_BATCH_MS go out as one
 * address_info call (at most KOIOS_BATCH_MAX addresses and KOIOS_BODY_MAX
 * bytes of body; more make more calls); a repeated address is read once. Every caller gets its own UTxO objects. If the call fails, every
 * read in it fails. An address Koios has not seen is absent from the answer:
 * empty.
 */
function koiosAddressReader(http: Http, toUTxO: NonNullable<Internals["toUTxO"]>): (address: string) => Promise<UTxO[]> {
  let queue = new Map<string, Waiter[]>();

  const send = async (batch: [string, Waiter[]][]) => {
    const addresses = batch.map(([a]) => a);
    let rows: KoiosRow[];
    try {
      const { data } = await http.post("address_info", { _addresses: addresses });
      if (!Array.isArray(data)) throw new Error("Koios address_info: unexpected answer");
      rows = data as KoiosRow[];
      // With one address every row is its own (as Mesh reads it); with several,
      // each row must say which address it is.
      if (addresses.length > 1 && rows.some((r) => typeof r.address !== "string")) {
        throw new Error("Koios address_info: unexpected answer");
      }
    } catch (e) {
      for (const [, ws] of batch) for (const w of ws) w.reject(e);
      return;
    }
    for (const [address, ws] of batch) {
      const mine = rows.filter((r) => addresses.length === 1 || r.address === address).flatMap((r) => r.utxo_set ?? []);
      for (const w of ws) Promise.all(mine.map((u) => toUTxO(u, address))).then(w.resolve, w.reject);
    }
  };

  const flush = () => {
    const all = [...queue.entries()];
    queue = new Map();
    let chunk: [string, Waiter[]][] = [];
    for (const entry of all) {
      const next = [...chunk, entry];
      const bytes = JSON.stringify({ _addresses: next.map(([a]) => a) }).length;
      if (chunk.length > 0 && (next.length > KOIOS_BATCH_MAX || bytes > KOIOS_BODY_MAX)) {
        void send(chunk);
        chunk = [entry];
      } else chunk = next;
    }
    if (chunk.length > 0) void send(chunk);
  };

  return (address) =>
    new Promise<UTxO[]>((resolve, reject) => {
      if (queue.size === 0) setTimeout(flush, KOIOS_BATCH_MS);
      const ws = queue.get(address);
      if (ws) ws.push({ resolve, reject });
      else queue.set(address, [{ resolve, reject }]);
    });
}

/** Waits before each retry of a rate-limited request. */
export const RETRY_MS = [400, 900, 2_000, 4_000];

/**
 * Retry the requests a provider refuses for coming too fast. Demeter's shared
 * Blockfrost endpoint lets through about a dozen at once and answers the rest
 * 429; a second later it answers again. A 429 was not processed, so a
 * submission is safe to repeat. Koios's daily limit is not retried: it lasts.
 * Wraps the provider's HTTP client in place; a provider without one is
 * returned unchanged.
 */
export function retryRateLimited<P extends object>(
  p: P,
  opts: { waits?: number[]; sleep?: (ms: number) => Promise<void> } = {},
): P {
  const http = (p as unknown as Internals)._axiosInstance;
  if (!http) return p;
  const waits = opts.waits ?? RETRY_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const lasting = (e: unknown) => /tier limit/i.test(String((e as { response?: { data?: unknown } } | null)?.response?.data ?? ""));
  const retrying =
    <A extends unknown[], R>(call: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      for (let n = 0; ; n++) {
        try {
          return await call(...a);
        } catch (e) {
          if (statusOf(e) !== 429 || lasting(e) || n >= waits.length) throw e;
          // Spread out, so requests refused together do not return together.
          await sleep(waits[n]! * (0.75 + Math.random() / 2));
        }
      }
    };
  http.get = retrying(http.get.bind(http) as Http["get"]);
  http.post = retrying(http.post.bind(http) as Http["post"]);
  return p;
}
