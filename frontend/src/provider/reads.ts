// Shared reads for the page.
//
// Every panel on a page asks the chain for what it needs, and they refresh
// together: the market, its pools, the order book and the wallet often read
// the same endpoints at the same moment (and React's development mode mounts
// every panel twice). Keyless Koios allows a few thousand requests a day per
// address, so identical reads made at the same time share one request, and a
// finished read is reused for READ_TTL_MS. Submitting a transaction, or
// `forgetReads`, drops what was kept so the next refresh reads the chain.

/** How long a finished read is reused. Shorter than the 20 s refresh and the 10 s inclusion poll. */
export const READ_TTL_MS = 8_000;

type Response = { data: unknown; status: number };
type Http = {
  get(url: string, ...rest: unknown[]): Promise<Response>;
  post(url: string, body?: unknown, ...rest: unknown[]): Promise<Response>;
};

// POST endpoints that only read (Koios); every other POST (submittx, ogmios
// evaluation, Blockfrost's tx/submit) goes straight through.
const READ_POSTS = new Set([
  "address_info",
  "address_utxos",
  "asset_utxos",
  "credential_utxos",
  "tx_info",
  "tx_status",
  "utxo_info",
]);
// Fixed for the network: kept for the page's life.
const FOREVER = new Set(["genesis"]);

const pathOf = (url: string) => url.replace(/^\/+/, "").split(/[?/]/)[0] ?? "";
const isSubmit = (url: string) => /(^|\/)(submittx|tx\/submit)$/.test(url.replace(/\?.*$/, ""));

type Kept = { at: number; ttl: number; value: Promise<Response> };
const stores = new WeakMap<object, Map<string, Kept>>();

/** A copy per caller, so one reader cannot change another's answer. */
const copy = (r: Response): Response => ({ ...r, data: structuredClone(r.data) });

/**
 * Wrap the provider's HTTP client (Mesh keeps it in `_axiosInstance`) so
 * identical reads share one request. A provider without one is returned
 * unchanged. Errors are never kept.
 */
export function shareReads<P extends object>(p: P, now: () => number = Date.now): P {
  const http = (p as unknown as { _axiosInstance?: Http })._axiosInstance;
  if (!http || stores.has(p)) return p;
  const kept = new Map<string, Kept>();
  stores.set(p, kept);
  const get = http.get.bind(http);
  const post = http.post.bind(http);

  const shared = (key: string, ttl: number, load: () => Promise<Response>): Promise<Response> => {
    const t = now();
    if (kept.size > 64) for (const [k, v] of kept) if (t - v.at >= v.ttl) kept.delete(k);
    const hit = kept.get(key);
    if (hit && t - hit.at < hit.ttl) return hit.value.then(copy);
    const value = load();
    kept.set(key, { at: t, ttl, value });
    // A failed read is not kept: the next caller asks again.
    value.catch(() => {
      if (kept.get(key)?.value === value) kept.delete(key);
    });
    return value.then(copy);
  };

  http.get = (url, ...rest) => {
    if (rest.length > 0) return get(url, ...rest);
    return shared(`GET ${url}`, FOREVER.has(pathOf(url)) ? Infinity : READ_TTL_MS, () => get(url));
  };
  http.post = (url, body, ...rest) => {
    if (isSubmit(url)) {
      kept.clear();
      return post(url, body, ...rest);
    }
    if (rest.length > 0 || !READ_POSTS.has(pathOf(url))) return post(url, body, ...rest);
    return shared(`POST ${url} ${JSON.stringify(body)}`, READ_TTL_MS, () => post(url, body));
  };
  return p;
}

/** Drop the reads kept for `p` (after a transaction lands, so the next refresh sees it). */
export function forgetReads(p: object): void {
  const kept = stores.get(p);
  if (!kept) return;
  for (const [key, k] of kept) if (k.ttl !== Infinity) kept.delete(key);
}
