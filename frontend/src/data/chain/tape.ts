// The trade tape for the market page (spec §12): the SDK's readTape over the
// app's provider, with no indexer.
//
// Budget, per page of the tape: at most 3 list requests and 12 transactions;
// a call reads a second page only when one holds nothing (wallet
// transfers of the tokens are listed but are not trades). On Blockfrost (the
// hosted /chain proxy) a transaction is one request, so an opening view costs at
// most 15 requests, 30 when it reads two pages; on Koios the transactions go
// in tx_info batches, about 5 a page. Transaction contents never change and are kept for the
// session (the last 500); a list is kept for 20 seconds. The market page
// reads the first page again every minute (components/data/TradeTape.tsx):
// 3 lists, and only the transactions it has not seen. Older pages are read
// only when the visitor asks for them.

import {
  KOIOS_BODY_MAX,
  type MarketDatum,
  readTape,
  type TapeCursor,
  type TapeLimits,
  type TapePage,
  type TapeSource,
  type TapeTx,
  tapeListFromBlockfrost,
  tapeListFromKoios,
  tapeTxFromBlockfrost,
  tapeTxFromKoios,
  tapeUnits,
  type VerdictScripts,
} from "verdict-off-chain";

import { isNotFoundError } from "../../provider/httpError";

export type { TapeCursor, TapeEvent, TapePage } from "verdict-off-chain";

/** Transactions kept per provider. */
export const TAPE_TX_CACHE = 500;
/** How long a list answer is kept (ms). */
export const TAPE_LIST_TTL_MS = 20_000;
/** Transactions read at once from a provider that takes one per request. */
export const TAPE_CONCURRENCY = 4;

/** What the tape needs of a provider: GET, and POST for Koios's tx_info. */
export type TapeProvider = { get(url: string): Promise<unknown>; post?(url: string, body: unknown): Promise<unknown> };
export type TapeProviderKind = "blockfrost" | "koios";

type Kept = { txs: Map<string, TapeTx>; lists: Map<string, { at: number; value: Promise<unknown> }> };
const kept = new WeakMap<object, Kept>();

function keptFor(p: object): Kept {
  let k = kept.get(p);
  if (!k) kept.set(p, (k = { txs: new Map(), lists: new Map() }));
  return k;
}

function remember(k: Kept, tx: TapeTx) {
  k.txs.delete(tx.txHash);
  k.txs.set(tx.txHash, tx);
  while (k.txs.size > TAPE_TX_CACHE) k.txs.delete(k.txs.keys().next().value!);
}

/** `items` in runs whose Koios body stays under the public tier's limit. */
function runs<T>(items: T[], body: (run: T[]) => unknown): T[][] {
  const out: T[][] = [];
  let run: T[] = [];
  for (const item of items) {
    const next = [...run, item];
    if (run.length > 0 && JSON.stringify(body(next)).length > KOIOS_BODY_MAX) {
      out.push(run);
      run = [item];
    } else run = next;
  }
  if (run.length > 0) out.push(run);
  return out;
}

async function pool<T, R>(items: T[], n: number, f: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await f(items[i]!);
      }
    }),
  );
  return out;
}

// Koios answers inline datums (null otherwise) only with both `_scripts` and
// `_bytecode`, which also bring the scripts' bytes: heavier answers, same count.
const koiosTxBody = (hashes: string[]) => ({
  _tx_hashes: hashes,
  _inputs: true,
  _metadata: false,
  _assets: true,
  _withdrawals: false,
  _certs: false,
  _scripts: true,
  _bytecode: true,
});

/**
 * A TapeSource on the provider, keeping what it reads. `units` are the
 * market's (tapeUnits): Blockfrost's transaction answer has no mint, which
 * is worked out for them.
 */
export function tapeSource(provider: TapeProvider, kind: TapeProviderKind, units: string[], now: () => number = Date.now): TapeSource {
  const k = keptFor(provider);
  const list = (url: string): Promise<unknown> => {
    const t = now();
    const hit = k.lists.get(url);
    if (hit && t - hit.at < TAPE_LIST_TTL_MS) return hit.value;
    const value = provider.get(url).catch((e: unknown) => {
      if (isNotFoundError(e)) return [];
      throw e;
    });
    k.lists.set(url, { at: t, value });
    value.catch(() => k.lists.get(url)?.value === value && k.lists.delete(url));
    if (k.lists.size > 200) for (const [key, v] of k.lists) if (t - v.at >= TAPE_LIST_TTL_MS) k.lists.delete(key);
    return value;
  };
  const times = new Map<string, number>();

  if (kind === "koios") {
    // Public Koios answers asset_txs with history slowly, and several at once
    // more slowly still (about 18 s each for three, against 6 s for one), past
    // what the hosted proxy waits for. So the lists are asked one at a time.
    let queue: Promise<unknown> = Promise.resolve();
    const serial = (url: string): Promise<unknown> => {
      const next = queue.then(
        () => list(url),
        () => list(url),
      );
      queue = next.catch(() => undefined);
      return next;
    };
    return {
      async list(unit, page, count) {
        const q = `_asset_policy=${unit.slice(0, 56)}&_asset_name=${unit.slice(56)}&_history=true&order=block_height.desc&limit=${count}&offset=${(page - 1) * count}`;
        return tapeListFromKoios(await serial(`asset_txs?${q}`));
      },
      async txs(hashes) {
        const todo = hashes.filter((h) => !k.txs.has(h));
        const post = provider.post?.bind(provider);
        if (todo.length > 0 && !post) throw new Error("This provider cannot read transactions in batches");
        for (const run of runs(todo, koiosTxBody)) {
          const rows = (await post!("tx_info", koiosTxBody(run))) as unknown[];
          for (const row of Array.isArray(rows) ? rows : []) remember(k, tapeTxFromKoios(row));
        }
        return hashes.map((h) => k.txs.get(h)).filter((t): t is TapeTx => t !== undefined);
      },
    };
  }
  return {
    async list(unit, page, count) {
      // In the order the /chain proxy keeps (page, count, order): any other is sent on again.
      const entries = tapeListFromBlockfrost(await list(`assets/${unit}/transactions?page=${page}&count=${count}&order=desc`));
      for (const e of entries) times.set(e.txHash, e.time);
      return entries;
    },
    async txs(hashes) {
      const todo = hashes.filter((h) => !k.txs.has(h));
      await pool(todo, TAPE_CONCURRENCY, async (h) => {
        const json = await provider.get(`txs/${h}/utxos`);
        remember(k, tapeTxFromBlockfrost(h, times.get(h) ?? 0, json, units));
      });
      return hashes.map((h) => k.txs.get(h)).filter((t): t is TapeTx => t !== undefined);
    },
  };
}

/**
 * Pages one call reads at most. Wallet transfers that move a market's tokens
 * are on its token lists but are not trades: when a page of transactions
 * holds nothing for the tape, the next page is read at once, once.
 */
export const TAPE_PAGES_PER_CALL = 2;

/**
 * A page of a market's tape on the provider (see the budget at the top), or
 * two when the one before holds nothing: at most 6 list requests and 24
 * transactions a call, and `requests` counts them all.
 */
export async function readMarketTape(
  provider: TapeProvider,
  kind: TapeProviderKind,
  scripts: VerdictScripts,
  md: MarketDatum,
  opts: { cursor?: TapeCursor | null; now: number; limits?: Partial<TapeLimits>; pages?: number },
): Promise<TapePage> {
  const units = Object.values(tapeUnits(scripts, md));
  const src = tapeSource(provider, kind, units);
  const pages = Math.max(1, opts.pages ?? TAPE_PAGES_PER_CALL);
  let page = await readTape(src, scripts, md, opts);
  const requests = { ...page.requests };
  for (let n = 1; n < pages && page.events.length === 0 && page.cursor; n++) {
    page = await readTape(src, scripts, md, { ...opts, cursor: page.cursor });
    requests.lists += page.requests.lists;
    requests.txs += page.requests.txs;
  }
  return { ...page, requests };
}
