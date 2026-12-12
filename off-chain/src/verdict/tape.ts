// The trade tape: a market's history read from the chain, with no indexer.
//
// Every transaction that moves one of the market's three tokens (its beacon,
// YES, NO) is listed by the provider (Blockfrost's assets/{unit}/transactions,
// Koios's asset_txs). Reading those transactions gives every order fill, mint,
// burn and redemption, and every proposal, dispute and decision; finality
// reached by time (a challenge window that passed, a dispute nobody decided,
// a timeout) is added from the market's own datum. Spec §12.
//
// Requests are budgeted: a page reads at most `maxLists` lists and `pageTxs`
// transactions, and older pages are read only when asked for (`readTape`
// with the previous page's cursor). Transaction contents never change, so a
// source should keep them for the session.
//
// Only fills of orders in the market's book count (OB1): a look-alike order,
// whose tokens or collateral sit under another policy, never reaches the tape.
// Browser-safe.

import type { UTxO } from "@meshsdk/core";

import { decodeMarketDatum, decodePoolDatum } from "./codec.js";
import { asOrder, canonical, collateralUnit, inMarket, samePoolDatum, type Side } from "./readers.js";
import { noName, type VerdictScripts, yesName } from "./scripts.js";
import type { MarketDatum, Outcome, OutRef } from "./types.js";

/** An output a tape transaction spends or creates; `datum` is inline datum CBOR. */
export type TapeUtxo = { txHash: string; outputIndex: number; address: string; amount: Record<string, bigint>; datum: string | null };

/** A transaction as the tape reads it. `mint` holds only what changed supply (negative: burnt). */
export type TapeTx = { txHash: string; time: number; inputs: TapeUtxo[]; outputs: TapeUtxo[]; mint: Record<string, bigint> };

export type TapeEventKind = "create" | "fill" | "mint" | "burn" | "redeem" | "propose" | "dispute" | "decide" | "final" | "timeout" | "retire";

export type TapeEvent = {
  kind: TapeEventKind;
  /** Block time (POSIX ms); for `final` and `timeout`, the moment the market reached it. */
  time: number;
  /** Null for `final` and `timeout`: no transaction makes them, time does. */
  txHash: string | null;
  /** fill: the token traded; redeem: the side burnt (absent when both were). */
  side?: Side;
  /** fill: "buy" when the taker bought `side` from an ask, "sell" when it sold into a bid. */
  taker?: "buy" | "sell";
  /** fill and redeem: tokens; mint and burn: complete sets. */
  qty?: bigint;
  /** fill: the order's own price, collateral base units per token of `side` (a taker may pay more; `collateral` is what moved). */
  price?: bigint;
  /** fill: `price` as a percentage of the market's unit, two decimals. */
  pct?: number;
  /** fill: the YES price it implies, as a percentage (100 − pct for a NO fill). */
  yesPct?: number;
  /** fill: collateral paid; mint: collateral deposited (fee included); burn and redeem: collateral paid out. */
  collateral?: bigint;
  /** propose, decide, final: the result; dispute: the result disputed. */
  outcome?: Outcome;
  /** fill: the order filled. */
  order?: OutRef;
};

/** The market's units: beacon, YES, NO and collateral. */
export function tapeUnits(scripts: VerdictScripts, md: MarketDatum) {
  return {
    beacon: scripts.outcome.hash + md.marketId,
    yes: scripts.pool.hash + yesName(md.marketId),
    no: scripts.pool.hash + noName(md.marketId),
    collateral: collateralUnit(md.collateral),
  };
}

const meshUtxo = (u: TapeUtxo): UTxO => ({
  input: { txHash: u.txHash, outputIndex: u.outputIndex },
  output: {
    address: u.address,
    amount: Object.entries(u.amount).map(([unit, q]) => ({ unit, quantity: q.toString() })),
    ...(u.datum ? { plutusData: u.datum } : {}),
  },
});

const pctOf = (price: bigint, unit: bigint) => Number((price * 10_000n + unit / 2n) / unit) / 100;

/** The events one transaction makes in the market's history, in a fixed order. */
export function tapeEventsOf(tx: TapeTx, scripts: VerdictScripts, md: MarketDatum): TapeEvent[] {
  const u = tapeUnits(scripts, md);
  const at = { time: tx.time, txHash: tx.txHash };
  const events: TapeEvent[] = [];
  const minted = (unit: string) => tx.mint[unit] ?? 0n;

  // The beacon: created, moved through a status change, or retired.
  const beaconMint = minted(u.beacon);
  if (beaconMint > 0n) events.push({ kind: "create", ...at });
  const spendsBeacon = tx.inputs.some((i) => i.address === scripts.outcome.address && (i.amount[u.beacon] ?? 0n) === 1n);
  if (spendsBeacon) {
    for (const o of tx.outputs) {
      if (o.address !== scripts.outcome.address || (o.amount[u.beacon] ?? 0n) !== 1n || !o.datum) continue;
      let next: MarketDatum;
      try {
        next = decodeMarketDatum(o.datum);
      } catch {
        continue;
      }
      if (next.marketId !== md.marketId) continue;
      const s = next.status;
      if (s.kind === "Proposed") events.push({ kind: "propose", ...at, outcome: s.outcome });
      else if (s.kind === "Disputed") events.push({ kind: "dispute", ...at, outcome: s.proposed });
      else if (s.kind === "Decided") events.push({ kind: "decide", ...at, outcome: s.outcome });
    }
  }

  // Positions: complete sets minted or burnt, single sides redeemed.
  // Only this market's canonical pools count: one market per accountant transaction, and a stray UTxO at the
  // pool address, even one whose datum names this market, is not one of its pools.
  const ownPool = (x: TapeUtxo) => {
    if (x.address !== scripts.pool.address || !x.datum) return false;
    try {
      return samePoolDatum(decodePoolDatum(x.datum), canonical(md));
    } catch {
      return false;
    }
  };
  const poolC = (list: TapeUtxo[]) => list.filter(ownPool).reduce((n, x) => n + (x.amount[u.collateral] ?? 0n), 0n);
  const intoPools = poolC(tx.outputs) - poolC(tx.inputs);
  const y = minted(u.yes);
  const n = minted(u.no);
  if (y > 0n && y === n) events.push({ kind: "mint", ...at, qty: y, collateral: intoPools });
  else if (y < 0n && y === n) events.push({ kind: "burn", ...at, qty: -y, collateral: -intoPools });
  else if (y <= 0n && n <= 0n && (y < 0n || n < 0n)) {
    events.push({ kind: "redeem", ...at, ...(n === 0n ? { side: "Yes" as const } : y === 0n ? { side: "No" as const } : {}), qty: -(y + n), collateral: -intoPools });
  }

  // Fills: an order of the market's book spent with its continuation.
  for (const i of tx.inputs) {
    if (i.address !== scripts.order.address) continue;
    const from = asOrder(meshUtxo(i), scripts, md.collateral, { allowEmpty: true });
    if (!from?.book || !inMarket(from.book, md.marketId)) continue;
    const next = tx.outputs
      .map((o) => (o.address === scripts.order.address ? asOrder(meshUtxo(o), scripts, md.collateral, { allowEmpty: true }) : null))
      .find((o) => o?.datum.prevInput?.txHash === i.txHash && o.datum.prevInput.outputIndex === i.outputIndex);
    if (!next) continue; // a cancel
    const taken = from.offered - next.offered;
    const given = next.proceeds - from.proceeds;
    if (taken <= 0n || given <= 0n) continue;
    const side = from.book.side;
    const ask = from.book.kind === "ask";
    const qty = ask ? taken : given;
    const collateral = ask ? given : taken;
    // The order's own price (TP1), rounded to a base unit: an ask states collateral per token, a bid
    // tokens per collateral unit. A taker may pay an ask more than it asks (F3); that sets no price.
    const { priceNum: pn, priceDen: pd } = from.datum;
    const price = ask ? (pn + pd / 2n) / pd : (pd + pn / 2n) / pn;
    const pct = pctOf(price, md.unit);
    events.push({
      kind: "fill",
      ...at,
      side,
      taker: ask ? "buy" : "sell",
      qty,
      price,
      pct,
      yesPct: side === "Yes" ? pct : Math.round((100 - pct) * 100) / 100,
      collateral,
      order: { txHash: i.txHash, outputIndex: i.outputIndex },
    });
  }

  if (beaconMint < 0n) events.push({ kind: "retire", ...at });
  return events;
}

/** How the market became final with no transaction, if it has by `now`: a passed challenge window, an undecided dispute, a timeout. */
export function finalityByTime(md: MarketDatum, now: number): TapeEvent | null {
  const s = md.status;
  if (s.kind === "Proposed" && now >= s.finalizeAfter) return { kind: "final", time: s.finalizeAfter, txHash: null, outcome: s.outcome };
  if (s.kind === "Disputed" && now >= s.decideBy) return { kind: "final", time: s.decideBy, txHash: null, outcome: "Void" };
  if (s.kind === "Open" && now > md.resolutionTimeout) return { kind: "timeout", time: md.resolutionTimeout, txHash: null };
  return null;
}

// ------------------------------------------------------------------ reading pages

/** A transaction in a provider's list: its hash and block time (POSIX ms). */
export type TapeListEntry = { txHash: string; time: number };

/** Where the tape reads from. Each call is one request, except `txs`, which a source may batch. */
export type TapeSource = {
  /** Page `page` (from 1) of the transactions that moved `unit`, newest to oldest, `count` per page. Empty when the unit never existed. */
  list(unit: string, page: number, count: number): Promise<TapeListEntry[]>;
  /** The contents of these transactions, in any order. */
  txs(hashes: string[]): Promise<TapeTx[]>;
};

export type TapeLimits = {
  /** Transactions read per page. */
  pageTxs: number;
  /** Entries per list request. */
  listCount: number;
  /** List requests per page. */
  maxLists: number;
};

/** A page: 12 transactions, from lists of 20, with at most 3 list requests (15 requests on Blockfrost, about 5 on Koios). */
export const DEFAULT_TAPE_LIMITS: TapeLimits = { pageTxs: 12, listCount: 20, maxLists: 3 };

type UnitState = { unit: string; page: number; entries: TapeListEntry[]; done: boolean };

/** Where the next page starts. Opaque to callers; pass it back to `readTape`. */
export type TapeCursor = { units: UnitState[]; shown: string[]; finalityShown: boolean };

export type TapePage = {
  /** Newest to oldest. */
  events: TapeEvent[];
  /** Null when there is nothing older. */
  cursor: TapeCursor | null;
  /** Requests this page made: list requests, and transactions asked of the source. */
  requests: { lists: number; txs: number };
};

/**
 * One page of the market's tape, newest to oldest. Without a cursor it is the
 * newest page. The market's finality by time, when it has one, is on the page
 * whose transactions reach back past it. Only transactions older than every list's last entry read so far are
 * certain to be in order, so a page waits for another list page (within
 * `maxLists`) before showing anything older.
 */
export async function readTape(
  src: TapeSource,
  scripts: VerdictScripts,
  md: MarketDatum,
  opts: { cursor?: TapeCursor | null; now: number; limits?: Partial<TapeLimits> },
): Promise<TapePage> {
  const lim = { ...DEFAULT_TAPE_LIMITS, ...opts.limits };
  const u = tapeUnits(scripts, md);
  const units: UnitState[] = opts.cursor
    ? opts.cursor.units.map((s) => ({ ...s, entries: [...s.entries] }))
    : [u.beacon, u.yes, u.no].map((unit) => ({ unit, page: 0, entries: [], done: false }));
  const shown = new Set(opts.cursor?.shown ?? []);
  let lists = 0;

  const frontier = () => {
    let f = -Infinity;
    for (const s of units) if (!s.done) f = Math.max(f, s.entries.length > 0 ? s.entries[s.entries.length - 1]!.time : Infinity);
    return f;
  };
  const pending = () => {
    const best = new Map<string, TapeListEntry>();
    for (const s of units) for (const e of s.entries) if (!shown.has(e.txHash) && !best.has(e.txHash)) best.set(e.txHash, e);
    return [...best.values()].sort((a, b) => b.time - a.time || (a.txHash < b.txHash ? -1 : 1));
  };
  const safe = () => {
    const f = frontier();
    return pending().filter((e) => e.time >= f);
  };

  while (lists < lim.maxLists && safe().length < lim.pageTxs) {
    const open = units.filter((s) => !s.done);
    if (open.length === 0) break;
    // Lists not read yet go ahead, then the one whose last entry is newest: it holds the frontier.
    const next =
      open.find((s) => s.page === 0) ??
      open.reduce((a, b) => (a.entries[a.entries.length - 1]!.time >= b.entries[b.entries.length - 1]!.time ? a : b));
    const got = await src.list(next.unit, next.page + 1, lim.listCount);
    lists++;
    next.page++;
    next.entries.push(...got);
    if (got.length < lim.listCount) next.done = true;
  }

  const take = safe().slice(0, lim.pageTxs);
  const times = new Map(take.map((e) => [e.txHash, e.time]));
  const txs = take.length > 0 ? await src.txs(take.map((e) => e.txHash)) : [];
  const byHash = new Map(txs.map((t) => [t.txHash, t]));
  const events: TapeEvent[] = [];
  for (const e of take) {
    const tx = byHash.get(e.txHash);
    if (!tx) throw new Error(`The provider did not return transaction ${e.txHash.slice(0, 12)}…`);
    events.push(...tapeEventsOf({ ...tx, time: times.get(e.txHash) ?? tx.time }, scripts, md));
    shown.add(e.txHash);
  }
  // Finality by time goes where its time puts it: on the page that reaches back past it, or the last page.
  const more = pending().length > 0 || units.some((s) => !s.done);
  let finalityShown = opts.cursor?.finalityShown ?? false;
  const f = finalityShown ? null : finalityByTime(md, opts.now);
  if (f && (!more || take.some((e) => e.time < f.time))) {
    events.push(f);
    finalityShown = true;
  }
  // Newest to oldest; a transaction's own events keep their order, and finality comes after a transaction of the same second.
  const ordered = events.map((e, ix) => ({ e, ix })).sort((a, b) => b.e.time - a.e.time || a.ix - b.ix).map((x) => x.e);
  return {
    events: ordered,
    cursor: more ? { units, shown: [...shown], finalityShown } : null,
    requests: { lists, txs: take.length },
  };
}

// ------------------------------------------------------------------ provider answers

const big = (v: unknown): bigint => {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
  throw new Error(`Not a quantity: ${String(v).slice(0, 40)}`);
};

const hex = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !/^[0-9a-f]*$/i.test(v)) throw new Error(`Not hex: ${what}`);
  return v.toLowerCase();
};

const bfAmount = (rows: unknown): Record<string, bigint> => {
  const out: Record<string, bigint> = {};
  for (const r of Array.isArray(rows) ? (rows as { unit?: unknown; quantity?: unknown }[]) : []) {
    if (typeof r.unit !== "string") continue;
    out[r.unit] = (out[r.unit] ?? 0n) + big(r.quantity);
  }
  return out;
};

/** Blockfrost's assets/{unit}/transactions page as list entries. */
export function tapeListFromBlockfrost(rows: unknown): TapeListEntry[] {
  if (!Array.isArray(rows)) throw new Error("The provider's transaction list is not a list");
  return (rows as { tx_hash?: unknown; block_time?: unknown }[]).map((r) => ({
    txHash: hex(r.tx_hash, "tx_hash"),
    time: Number(big(r.block_time)) * 1000,
  }));
}

/**
 * Blockfrost's txs/{hash}/utxos answer as a tape transaction. Blockfrost
 * states no mint here, so supply changes of `units` are worked out from the
 * value spent and created (collateral and reference inputs left out).
 */
export function tapeTxFromBlockfrost(txHash: string, time: number, json: unknown, units: readonly string[]): TapeTx {
  const j = (json ?? {}) as { inputs?: unknown; outputs?: unknown };
  type Row = { address?: unknown; amount?: unknown; tx_hash?: unknown; output_index?: unknown; inline_datum?: unknown; collateral?: unknown; reference?: unknown };
  const rows = (v: unknown) => (Array.isArray(v) ? (v as Row[]) : []);
  const utxo = (r: Row, hash: string): TapeUtxo => ({
    txHash: hash,
    outputIndex: Number(r.output_index),
    address: String(r.address),
    amount: bfAmount(r.amount),
    datum: typeof r.inline_datum === "string" ? r.inline_datum : null,
  });
  const inputs = rows(j.inputs)
    .filter((r) => r.collateral !== true && r.reference !== true)
    .map((r) => utxo(r, hex(r.tx_hash, "input tx_hash")));
  const outputs = rows(j.outputs)
    .filter((r) => r.collateral !== true)
    .map((r) => utxo(r, txHash));
  const mint: Record<string, bigint> = {};
  for (const unit of units) {
    const sum = (l: TapeUtxo[]) => l.reduce((n, x) => n + (x.amount[unit] ?? 0n), 0n);
    const d = sum(outputs) - sum(inputs);
    if (d !== 0n) mint[unit] = d;
  }
  return { txHash, time, inputs, outputs, mint };
}

/** Koios's asset_txs rows as list entries. */
export function tapeListFromKoios(rows: unknown): TapeListEntry[] {
  if (!Array.isArray(rows)) throw new Error("The provider's transaction list is not a list");
  return (rows as { tx_hash?: unknown; block_time?: unknown }[]).map((r) => ({
    txHash: hex(r.tx_hash, "tx_hash"),
    time: Number(big(r.block_time)) * 1000,
  }));
}

/**
 * One row of Koios's tx_info as a tape transaction. Ask with `_inputs`,
 * `_assets`, `_scripts` and `_bytecode`: without the last two, Koios answers
 * every inline datum as null, and no order, pool or market could be read.
 */
export function tapeTxFromKoios(row: unknown): TapeTx {
  type Asset = { policy_id?: unknown; asset_name?: unknown; quantity?: unknown };
  type Out = { payment_addr?: { bech32?: unknown }; tx_hash?: unknown; tx_index?: unknown; value?: unknown; inline_datum?: { bytes?: unknown } | null; asset_list?: unknown };
  const r = (row ?? {}) as { tx_hash?: unknown; tx_timestamp?: unknown; inputs?: unknown; outputs?: unknown; assets_minted?: unknown };
  const txHash = hex(r.tx_hash, "tx_hash");
  const amount = (o: Out) => {
    const out: Record<string, bigint> = { lovelace: big(o.value ?? "0") };
    for (const a of Array.isArray(o.asset_list) ? (o.asset_list as Asset[]) : []) {
      const unit = hex(a.policy_id, "policy_id") + hex(a.asset_name ?? "", "asset_name");
      out[unit] = (out[unit] ?? 0n) + big(a.quantity);
    }
    return out;
  };
  const utxo = (o: Out, hash: string): TapeUtxo => ({
    txHash: hash,
    outputIndex: Number(o.tx_index),
    address: String(o.payment_addr?.bech32 ?? ""),
    amount: amount(o),
    datum: typeof o.inline_datum?.bytes === "string" ? o.inline_datum.bytes : null,
  });
  const list = (v: unknown) => (Array.isArray(v) ? (v as Out[]) : []);
  const mint: Record<string, bigint> = {};
  for (const a of Array.isArray(r.assets_minted) ? (r.assets_minted as Asset[]) : []) {
    const unit = hex(a.policy_id, "policy_id") + hex(a.asset_name ?? "", "asset_name");
    mint[unit] = (mint[unit] ?? 0n) + big(a.quantity);
  }
  return {
    txHash,
    time: Number(big(r.tx_timestamp ?? 0)) * 1000,
    inputs: list(r.inputs).map((o) => utxo(o, hex(o.tx_hash, "input tx_hash"))),
    outputs: list(r.outputs).map((o) => utxo(o, txHash)),
    mint,
  };
}
