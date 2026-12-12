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
//
// These reads do not fetch reference scripts. Anyone can send a UTxO with one
// to any address, and resolving them let a stranger make an address costly or
// unreadable: Blockfrost needs two more requests per script, and Mesh's Koios
// conversion throws on a native script (db-sync serves its bytes as null),
// which left every read sharing the call waiting forever. Verdict's readers
// only ask whether a UTxO carries a script (a pool or an order that does is
// not trusted), so such a UTxO keeps `scriptHash` and gets the same hash as a
// `scriptRef` marker: truthy, but not a script. Read the transaction output
// (`fetchUTxOs`) when the bytes are needed.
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

/** Koios's public tier refuses a client for the rest of the day once it has made about 5,000 requests. */
const isDailyLimit = (e: unknown) => /tier limit/i.test(String((e as { response?: { data?: unknown } } | null)?.response?.data ?? ""));

/**
 * A failed request reduced to its status, its answer and its error code. The
 * axios error carries the request: its URL (a Demeter key is part of the host
 * name) and headers (a project id, a token); a DNS failure's message names the
 * host. Printed or saved as it is, it would hand the key on.
 */
export function redactedHttpError(e: unknown): Error {
  const x = (e ?? {}) as { response?: { status?: unknown; data?: unknown }; code?: unknown; isAxiosError?: unknown };
  const status = typeof x.response?.status === "number" ? x.response.status : undefined;
  const code = typeof x.code === "string" && /^[A-Z0-9_]+$/.test(x.code) ? x.code : undefined;
  const message =
    status !== undefined
      ? `Request failed with status code ${status}` +
        (isDailyLimit(e) ? ": Koios's daily limit for this IP address is reached (about 5,000 requests without a token)" : "")
      : `Request failed: ${code ?? "no answer"}`;
  return Object.assign(new Error(message), {
    ...(status !== undefined && { response: { status, data: x.response!.data } }),
    ...(code !== undefined && { code }),
    // Mesh reads its own errors through axios.isAxiosError.
    ...(x.isAxiosError === true && { isAxiosError: true }),
  });
}

/**
 * Make every failed request of the provider's HTTP client throw a
 * `redactedHttpError`, Mesh's own reads and submissions included. Wraps the
 * client in place; a provider without one is returned unchanged.
 */
export function redactHttpErrors<P extends object>(p: P): P {
  const http = (p as unknown as Internals)._axiosInstance;
  if (!http) return p;
  const get = http.get.bind(http) as Http["get"];
  const post = http.post.bind(http) as Http["post"];
  const redacting =
    <A extends unknown[], R>(call: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      try {
        return await call(...a);
      } catch (e) {
        throw redactedHttpError(e);
      }
    };
  http.get = redacting(get);
  http.post = redacting(post);
  return p;
}

/** A UTxO's reference script, by hash only (see the note at the top). */
export function markScript(u: UTxO, hash: unknown): UTxO {
  if (hash === null || hash === undefined) return u;
  if (typeof hash !== "string" || !/^[0-9a-f]{56}$/i.test(hash)) throw new Error("Address read: a reference script without its hash");
  return { ...u, output: { ...u.output, scriptRef: hash, scriptHash: hash } };
}

const withAsset = (utxos: UTxO[], asset?: string) =>
  asset === undefined ? utxos : utxos.filter((u) => u.output.amount.some((a) => a.unit === asset));

/** An address read that reached `maxPages` full pages (strictAddressUtxos): the address holds more than it reads. */
export class AddressTooLargeError extends Error {
  constructor(readonly utxos: number) {
    super(`The address holds ${utxos} UTxOs or more`);
    this.name = "AddressTooLargeError";
  }
}

/**
 * Replace `p.fetchAddressUTxOs` with a version that throws when the provider
 * fails, and marks reference scripts by hash instead of reading them (see the
 * note at the top). `kind` names the provider's API (the classes may come from
 * different copies of @meshsdk/core, so `instanceof` is not used). A provider
 * without the expected internals is returned unchanged. With `maxPages`, a
 * Blockfrost read stops after that many full pages of 100 and throws
 * AddressTooLargeError, so a crowded address cannot make it read without end.
 */
export function strictAddressUtxos<P extends object>(p: P, kind: AddressReadKind, opts: { maxPages?: number } = {}): P {
  const i = p as unknown as Internals;
  const http = i._axiosInstance;
  const toUTxO = i.toUTxO?.bind(p);
  if (!http || !toUTxO) return p;
  if (kind === "koios") {
    // Mesh converts the row; its script, if any, is marked instead.
    const convert = async (row: KoiosUtxoRow, address: string) => {
      const script = row.reference_script;
      return markScript(await toUTxO({ ...row, reference_script: null }, address), script == null ? null : script.hash);
    };
    const read = koiosAddressReader(http, convert);
    i.fetchAddressUTxOs = async (address, asset) => withAsset(await read(address), asset);
  } else {
    i.fetchAddressUTxOs = async (address, asset) => {
      const url = `addresses/${address}/utxos` + (asset !== undefined ? `/${asset}` : "");
      const out: UTxO[] = [];
      for (let page = 1; ; page++) {
        if (opts.maxPages !== undefined && page > opts.maxPages) throw new AddressTooLargeError(out.length);
        let data: unknown;
        try {
          ({ data } = await http.get(`${url}?page=${page}`));
        } catch (e) {
          // Only page one can say the address was never used; a later
          // one missing means the answer is not the whole address.
          if (statusOf(e) === 404 && page === 1) return out;
          throw redactedHttpError(e);
        }
        if (!Array.isArray(data)) throw new Error("Blockfrost addresses/utxos: unexpected answer");
        if (data.length === 0) return out;
        for (const u of data as { tx_hash: string; reference_script_hash?: unknown }[]) {
          out.push(markScript(await toUTxO({ ...u, reference_script_hash: null }, u.tx_hash), u.reference_script_hash));
        }
        // A page short of Blockfrost's 100 is the last: with a page limit, do not spend a request to see the next one empty.
        if (opts.maxPages !== undefined && data.length < 100) return out;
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
type KoiosRow = { address?: unknown; utxo_set?: unknown };
type KoiosUtxoRow = { reference_script?: { hash?: unknown } | null };

/**
 * Reads of the addresses requested within KOIOS_BATCH_MS go out as one
 * address_info call (at most KOIOS_BATCH_MAX addresses and KOIOS_BODY_MAX
 * bytes of body; more make more calls); a repeated address is read once. Every caller gets its own UTxO objects. If the call fails, every
 * read in it fails; a row that cannot be read fails the reads of its address.
 * An address Koios has not seen is absent from the answer: empty.
 */
function koiosAddressReader(
  http: Http,
  convert: (row: KoiosUtxoRow, address: string) => Promise<UTxO>,
): (address: string) => Promise<UTxO[]> {
  let queue = new Map<string, Waiter[]>();

  const send = async (batch: [string, Waiter[]][]) => {
    const addresses = batch.map(([a]) => a);
    let rows: KoiosRow[];
    try {
      let data: unknown;
      try {
        ({ data } = await http.post("address_info", { _addresses: addresses }));
      } catch (e) {
        throw redactedHttpError(e);
      }
      if (!Array.isArray(data)) throw new Error("Koios address_info: unexpected answer");
      rows = data as KoiosRow[];
      // With one address every row is its own (as Mesh reads it); with several,
      // each row must say which address it is. A row without its UTxO list is
      // not an empty address.
      if (rows.some((r) => r === null || typeof r !== "object" || !Array.isArray(r.utxo_set))) {
        throw new Error("Koios address_info: unexpected answer");
      }
      if (addresses.length > 1 && rows.some((r) => typeof r.address !== "string")) {
        throw new Error("Koios address_info: unexpected answer");
      }
    } catch (e) {
      for (const [, ws] of batch) for (const w of ws) w.reject(e);
      return;
    }
    for (const [address, ws] of batch) {
      const mine = rows.filter((r) => addresses.length === 1 || r.address === address).flatMap((r) => r.utxo_set as KoiosUtxoRow[]);
      // `convert` is async, so a row it cannot read rejects these waiters. (Mesh's
      // conversion throws synchronously; called here directly, that escaped as an
      // unhandled rejection and left every read of the batch waiting.)
      for (const w of ws) Promise.all(mine.map((u) => convert(u, address))).then(w.resolve, w.reject);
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
  const retrying =
    <A extends unknown[], R>(call: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      for (let n = 0; ; n++) {
        try {
          return await call(...a);
        } catch (e) {
          if (statusOf(e) !== 429 || isDailyLimit(e) || n >= waits.length) throw e;
          // Spread out, so requests refused together do not return together.
          await sleep(waits[n]! * (0.75 + Math.random() / 2));
        }
      }
    };
  http.get = retrying(http.get.bind(http) as Http["get"]);
  http.post = retrying(http.post.bind(http) as Http["post"]);
  return p;
}
