// Chain readers and the pure market arithmetic (`phase.ak`, `accountant.ak`)
// the builders and frontends share. The arithmetic mirrors the on-chain
// functions exactly, so a quote never disagrees with what a validator accepts.
//
// Browser-safe: every read goes through a Mesh `IFetcher`.

import type { IFetcher, UTxO } from "@meshsdk/core";

import {
  decodeMarketDatum,
  decodeMarketSettingsDatum,
  decodeOrderDatum,
  decodePoolDatum,
  decodeWalletSettingsDatum,
  sameAssetClass,
  sameCredential,
  samePlutusAddress,
} from "./codec.js";
import { noName, TUSD_NAME, type VerdictScripts, yesName } from "./scripts.js";
import type {
  AssetClass,
  Credential,
  Effective,
  MarketDatum,
  MarketSettingsDatum,
  OrderDatum,
  Outcome,
  PlutusAddress,
  PoolDatum,
  Status,
  WalletConfig,
} from "./types.js";

// ------------------------------------------------------------------ arithmetic

/** `phase.effective`: status before the lower bound `lo` (null = unbounded). */
export function effective(status: Status, resolutionTimeout: number, lo: number | null): Effective {
  switch (status.kind) {
    case "Open":
      return lo !== null && lo > resolutionTimeout ? { kind: "TimedOut" } : { kind: "Pending" };
    case "Proposed":
      return lo !== null && lo >= status.finalizeAfter
        ? { kind: "Final", outcome: status.outcome }
        : { kind: "Pending" };
    case "Disputed":
      return lo !== null && lo >= status.decideBy
        ? { kind: "Final", outcome: "Void" }
        : { kind: "Pending" };
    case "Decided":
      return { kind: "Final", outcome: status.outcome };
  }
}

/** `phase.fee`: mint fee for `k` sets of unit `u`, rounded up. */
export function fee(k: bigint, unit: bigint, bps: number): bigint {
  return (k * unit * BigInt(bps) + 9999n) / 10000n;
}

/**
 * `phase.payout`: collateral owed for burning `y` YES and `n` NO under `e`;
 * null when not payable yet (unpaired while pending). Complete sets always
 * pay `unit` each.
 */
export function payoutOf(e: Effective, unit: bigint, y: bigint, n: bigint): bigint | null {
  if (y === n) return y * unit;
  switch (e.kind) {
    case "Final":
      if (e.outcome === "Yes") return y * unit;
      if (e.outcome === "No") return n * unit;
      return ((y + n) * unit) / 2n;
    case "TimedOut":
      return ((y + n) * unit) / 2n;
    case "Pending":
      return null;
  }
}

/** `accountant.sweep_split`: the creator share rounds down; the protocol gets the rest. */
export function sweepSplit(residual: bigint, creatorShareBps: number): { protocol: bigint; creator: bigint } {
  const creator = (residual * BigInt(creatorShareBps)) / 10000n;
  return { protocol: residual - creator, creator };
}

/** `config.max_creator_share_bps`: the CF bound every real market's snapshot was created under. */
export const MAX_CREATOR_SHARE_BPS = 5_000;

/**
 * Whether a pool snapshot could belong to a real market: its creator share is
 * within the config bound, so both sweep cuts fit inside the pools' own
 * collateral. Anyone can pay a pool-address UTxO with any datum, and SWEEP takes
 * its split from that datum; a share outside [0, 50%] would make the sweeper's
 * own wallet top up the payout.
 */
export function saneSnapshot(d: PoolDatum): boolean {
  return Number.isInteger(d.creatorShareBps) && d.creatorShareBps >= 0 && d.creatorShareBps <= MAX_CREATOR_SHARE_BPS;
}

/**
 * The pools of a retired market, which has no MarketDatum left to compare
 * against, grouped by snapshot, largest collateral to smallest. Keeps only clean
 * pools (no reference script, only lovelace plus the snapshot's collateral)
 * whose snapshot is sane and pays the protocol share to `feeAddress`, so a
 * planted look-alike can at most redirect a sweep to pools that pay us.
 */
export function retiredPoolGroups(pools: PoolUtxo[], feeAddress: PlutusAddress): PoolUtxo[][] {
  const groups: PoolUtxo[][] = [];
  for (const p of pools) {
    if (p.utxo.output.scriptRef || !saneSnapshot(p.datum) || !samePlutusAddress(p.datum.feeAddress, feeAddress)) continue;
    const unit = collateralUnit(p.datum.collateral);
    if (!p.utxo.output.amount.every((a) => a.unit === "lovelace" || a.unit === unit)) continue;
    const g = groups.find((x) => samePoolDatum(x[0]!.datum, p.datum));
    if (g) g.push(p);
    else groups.push([p]);
  }
  const total = (g: PoolUtxo[]) => g.reduce((s, x) => s + x.collateral, 0n);
  return groups.sort((a, b) => (total(b) > total(a) ? 1 : total(b) < total(a) ? -1 : 0));
}

/** `pool.canonical`: the PoolDatum every pool of the market must carry. */
export function canonical(md: MarketDatum): PoolDatum {
  return {
    marketId: md.marketId,
    collateral: md.collateral,
    claimDeadline: md.claimDeadline,
    feeAddress: md.feeAddress,
    creator: md.creator,
    creatorShareBps: md.creatorShareBps,
  };
}

/** Total collateral (`k·u + fee`) a mint of `k` sets deposits. */
export function quoteMint(md: MarketDatum, k: bigint): { deposit: bigint; fee: bigint } {
  const f = fee(k, md.unit, md.mintFeeBps);
  return { deposit: k * md.unit + f, fee: f };
}

export type Phase =
  | "Trading"
  | "Closed"
  | "Challenge"
  | "Dispute"
  | "Final"
  | "TimedOut"
  | "Expired";

/**
 * The lifecycle phase of a market at `nowMs` (spec/verdict.md §4), evaluated as a
 * transaction with lower bound `nowMs` would see it.
 */
export function phaseOf(md: MarketDatum, nowMs: number): Phase {
  if (nowMs > md.claimDeadline) return "Expired";
  const e = effective(md.status, md.resolutionTimeout, nowMs);
  if (e.kind === "Final") return "Final";
  if (e.kind === "TimedOut") return "TimedOut";
  switch (md.status.kind) {
    case "Open":
      return nowMs <= md.cutoff ? "Trading" : "Closed";
    case "Proposed":
      return "Challenge";
    case "Disputed":
      return "Dispute";
    default:
      return "Final";
  }
}

export function collateralUnit(c: AssetClass): string {
  return c.policy + c.name;
}

export function quantityOf(utxo: UTxO, unit: string): bigint {
  return utxo.output.amount
    .filter((a) => a.unit === unit)
    .reduce((s, a) => s + BigInt(a.quantity), 0n);
}

// ------------------------------------------------------------------ chain reads

export type MarketUtxo = { utxo: UTxO; datum: MarketDatum };
export type PoolUtxo = { utxo: UTxO; datum: PoolDatum; collateral: bigint; lovelace: bigint };

/** The S_M Settings UTxO with its decoded datum, or null when not launched. */
export async function readConfig(
  fetcher: IFetcher,
  scripts: VerdictScripts,
): Promise<{ utxo: UTxO; datum: MarketSettingsDatum } | null> {
  const utxos = await fetcher.fetchAddressUTxOs(scripts.sm.address, scripts.sm.nftUnit);
  for (const utxo of utxos) {
    if (!utxo.output.plutusData || quantityOf(utxo, scripts.sm.nftUnit) !== 1n) continue;
    return { utxo, datum: decodeMarketSettingsDatum(utxo.output.plutusData) };
  }
  return null;
}

/** The S_C Settings UTxO (committee WalletConfig), or null when not launched. */
export async function readCommittee(
  fetcher: IFetcher,
  scripts: VerdictScripts,
): Promise<{ utxo: UTxO; current: WalletConfig } | null> {
  const utxos = await fetcher.fetchAddressUTxOs(scripts.sc.address, scripts.sc.nftUnit);
  for (const utxo of utxos) {
    if (!utxo.output.plutusData || quantityOf(utxo, scripts.sc.nftUnit) !== 1n) continue;
    return { utxo, current: decodeWalletSettingsDatum(utxo.output.plutusData).current };
  }
  return null;
}

/** A market UTxO is authentic when it holds exactly one beacon named after its own market id. */
function asMarket(utxo: UTxO, scripts: VerdictScripts): MarketUtxo | null {
  if (!utxo.output.plutusData) return null;
  let datum: MarketDatum;
  try {
    datum = decodeMarketDatum(utxo.output.plutusData);
  } catch {
    return null;
  }
  const tokens = utxo.output.amount.filter((a) => a.unit !== "lovelace");
  if (tokens.length !== 1) return null;
  const [t] = tokens;
  if (t!.unit !== scripts.outcome.hash + datum.marketId || t!.quantity !== "1") return null;
  return { utxo, datum };
}

export async function listMarkets(fetcher: IFetcher, scripts: VerdictScripts): Promise<MarketUtxo[]> {
  const utxos = await fetcher.fetchAddressUTxOs(scripts.outcome.address);
  return utxos.map((u) => asMarket(u, scripts)).filter((m): m is MarketUtxo => m !== null);
}

export async function getMarket(
  fetcher: IFetcher,
  scripts: VerdictScripts,
  marketId: string,
): Promise<MarketUtxo | null> {
  const utxos = await fetcher.fetchAddressUTxOs(scripts.outcome.address, scripts.outcome.hash + marketId);
  for (const u of utxos) {
    const m = asMarket(u, scripts);
    if (m && m.datum.marketId === marketId.toLowerCase()) return m;
  }
  return null;
}

function asPool(utxo: UTxO): PoolUtxo | null {
  if (!utxo.output.plutusData) return null;
  try {
    const datum = decodePoolDatum(utxo.output.plutusData);
    return {
      utxo,
      datum,
      collateral: quantityOf(utxo, collateralUnit(datum.collateral)),
      lovelace: quantityOf(utxo, "lovelace"),
    };
  } catch {
    return null;
  }
}

/** Pool UTxOs with a decodable PoolDatum, optionally of one market. Not filtered for canonicity. */
export async function listPools(
  fetcher: IFetcher,
  scripts: VerdictScripts,
  marketId?: string,
): Promise<PoolUtxo[]> {
  const utxos = await fetcher.fetchAddressUTxOs(scripts.pool.address);
  return utxos
    .map(asPool)
    .filter((p): p is PoolUtxo => p !== null)
    .filter((p) => marketId === undefined || p.datum.marketId === marketId.toLowerCase());
}

export function samePoolDatum(a: PoolDatum, b: PoolDatum): boolean {
  return (
    a.marketId === b.marketId &&
    a.collateral.policy === b.collateral.policy &&
    a.collateral.name === b.collateral.name &&
    a.claimDeadline === b.claimDeadline &&
    samePlutusAddress(a.feeAddress, b.feeAddress) &&
    samePlutusAddress(a.creator, b.creator) &&
    a.creatorShareBps === b.creatorShareBps
  );
}

/**
 * Whether a pool UTxO is one the accountant accepts for `md` (AC2, AC3): the
 * exact pool address, the canonical datum, no reference script, and only
 * lovelace plus the market's collateral. Anyone can pay a look-alike to the
 * pool address; builders spend only canonical pools.
 */
export function isCanonicalPool(pool: PoolUtxo, md: MarketDatum, scripts: VerdictScripts): boolean {
  if (pool.utxo.output.address !== scripts.pool.address) return false;
  if (pool.utxo.output.scriptRef) return false;
  if (!samePoolDatum(pool.datum, canonical(md))) return false;
  const unit = collateralUnit(md.collateral);
  return pool.utxo.output.amount.every((a) => a.unit === "lovelace" || a.unit === unit);
}

/** YES/NO held across `utxos` for a market. */
export function positionsOf(
  utxos: readonly UTxO[],
  scripts: VerdictScripts,
  marketId: string,
): { yes: bigint; no: bigint } {
  const yes = scripts.pool.hash + yesName(marketId);
  const no = scripts.pool.hash + noName(marketId);
  let y = 0n;
  let n = 0n;
  for (const u of utxos) {
    y += quantityOf(u, yes);
    n += quantityOf(u, no);
  }
  return { yes: y, no: n };
}

/** Units of a market's YES and NO tokens. */
export function positionUnits(scripts: VerdictScripts, marketId: string): { yes: string; no: string } {
  return { yes: scripts.pool.hash + yesName(marketId), no: scripts.pool.hash + noName(marketId) };
}

/** Human label of an outcome. */
export function outcomeLabel(o: Outcome): string {
  return o === "Void" ? "VoidOutcome" : o;
}

// ------------------------------------------------------------------ the L1 venue

/** A non-negative rational, e.g. a price in collateral base units per token. */
export type Rational = { num: bigint; den: bigint };

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** Units of `ask` owed for taking `take` units of `offer` at the order's price (F3, rounded up). */
export function askFor(d: OrderDatum, take: bigint): bigint {
  return ceilDiv(take * d.priceNum, d.priceDen);
}

/** The most `offer` units that `give` units of `ask` pay for at the order's price (F3, rounded down). */
export function offerFor(d: OrderDatum, give: bigint): bigint {
  return (give * d.priceDen) / d.priceNum;
}

/** Whether `a < b` for rationals with positive denominators. */
export function lessThan(a: Rational, b: Rational): boolean {
  return a.num * b.den < b.num * a.den;
}

/** A rational as a decimal number (display only). */
export function ratioToNumber(r: Rational): number {
  return Number(r.num) / Number(r.den);
}

export type Side = "Yes" | "No";

/**
 * Where an order sits in a market's book: an `ask` sells the position token for
 * the collateral, a `bid` buys it with the collateral.
 */
export type BookEntry = {
  side: Side;
  kind: "ask" | "bid";
  /** The exact position token (pool policy, YES or NO name). */
  token: AssetClass;
  /** The exact collateral on the other side. */
  collateral: AssetClass;
  /** Collateral base units per token. */
  price: Rational;
  /** Whole tokens the order still sells (ask) or can still buy (bid). */
  size: bigint;
};

export type OrderUtxo = {
  utxo: UTxO;
  datum: OrderDatum;
  /** `offer` units left to fill. */
  offered: bigint;
  /** `ask` units collected so far (the owner's proceeds). */
  proceeds: bigint;
  lovelace: bigint;
  /** The order's place in a market book; null when it is not position-for-collateral. */
  book: BookEntry | null;
};

export const assetUnit = (c: AssetClass) => c.policy + c.name;

/** An asset class from a unit (policy id + asset name, hex). */
export function assetClassOf(unit: string): AssetClass {
  if (!/^[0-9a-fA-F]{56}([0-9a-fA-F]{2}){0,32}$/.test(unit)) throw new Error(`Not an asset unit (policy id + asset name in hex): ${unit}`);
  return { policy: unit.slice(0, 56).toLowerCase(), name: unit.slice(56).toLowerCase() };
}

/** An asset's name as text ("tUSD", "USDCx"), or the start of its policy when it is not printable. */
export function assetLabel(c: AssetClass): string {
  const text = String.fromCharCode(...(c.name.match(/../g) ?? []).map((b) => parseInt(b, 16)));
  return /^[A-Za-z0-9._-]{1,16}$/.test(text) ? text : `token ${c.policy.slice(0, 8)}`;
}

/**
 * Circle's USDCx by network, from
 * https://developers.circle.com/xreserve/references/supported-blockchains-and-domains
 * (read 2026-12-12). A plain native token with 6 decimals.
 */
export const USDCX: Partial<Record<string, string>> = {
  preprod: "31dde3db98ad05feb688d4dbb146b3b6054e1246cbcef98c79b0bf665553444378",
  mainnet: "1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e345553444378",
};

/** The deployment's tUSD as an asset class (the default collateral of the venue readers). */
export function tusdClass(scripts: VerdictScripts): AssetClass {
  return { policy: scripts.testUsd.hash, name: TUSD_NAME };
}

function positionSide(scripts: VerdictScripts, a: AssetClass): Side | null {
  if (a.policy !== scripts.pool.hash || a.name.length !== 64) return null;
  if (a.name.startsWith("01")) return "Yes";
  if (a.name.startsWith("00")) return "No";
  return null;
}

/**
 * An order's place in a book: one side is a position token under the exact pool
 * policy, the other the exact `collateral`. Anything else (a look-alike policy on
 * either side, two positions, two collaterals) is not in any market's book.
 */
export function classifyOrder(
  d: OrderDatum,
  offered: bigint,
  scripts: VerdictScripts,
  collateral: AssetClass,
): BookEntry | null {
  if (d.priceNum <= 0n || d.priceDen <= 0n) return null;
  const offerSide = positionSide(scripts, d.offer);
  const askSide = positionSide(scripts, d.ask);
  if (offerSide !== null && askSide === null && sameAssetClass(d.ask, collateral)) {
    return { side: offerSide, kind: "ask", token: d.offer, collateral, price: { num: d.priceNum, den: d.priceDen }, size: offered };
  }
  if (askSide !== null && offerSide === null && sameAssetClass(d.offer, collateral)) {
    // price_num / price_den tokens per collateral unit: den / num collateral per token.
    // Whole tokens the remaining collateral buys at the order's price.
    const size = (offered * d.priceNum) / d.priceDen;
    return { side: askSide, kind: "bid", token: d.ask, collateral, price: { num: d.priceDen, den: d.priceNum }, size };
  }
  return null;
}

/** Whether a book entry trades this market's own YES or NO. */
export function inMarket(b: BookEntry, marketId: string): boolean {
  return b.token.name === (b.side === "Yes" ? yesName(marketId) : noName(marketId));
}

/**
 * An order UTxO the SDK will trade with, or null: an inline datum that decodes
 * as an OrderDatum with native, distinct assets, a positive price and
 * `1 <= min_fill`; a value that still holds the offered asset; and nothing in
 * it but lovelace, the offered and the asked asset (exact asset classes).
 * `allowEmpty` keeps an order whose offer is all taken (its owner can still
 * cancel it for the proceeds).
 */
export function asOrder(
  utxo: UTxO,
  scripts: VerdictScripts,
  collateral: AssetClass = tusdClass(scripts),
  opts: { allowEmpty?: boolean } = {},
): OrderUtxo | null {
  if (utxo.output.address !== scripts.order.address || !utxo.output.plutusData) return null;
  // The venue never places an order carrying a reference script. Address reads
  // mark such a script by its hash, not its bytes, so a fill would be built
  // with too low a fee and refused: leave those orders out of the book.
  if (utxo.output.scriptRef) return null;
  let datum: OrderDatum;
  try {
    datum = decodeOrderDatum(utxo.output.plutusData);
  } catch {
    return null;
  }
  const { offer, ask } = datum;
  if (offer.policy === "" || ask.policy === "" || sameAssetClass(offer, ask)) return null;
  if (datum.priceNum <= 0n || datum.priceDen <= 0n || datum.minFill < 1n) return null;
  const offerUnit = assetUnit(offer);
  const askUnit = assetUnit(ask);
  if (!utxo.output.amount.every((a) => a.unit === "lovelace" || a.unit === offerUnit || a.unit === askUnit)) {
    return null;
  }
  const offered = quantityOf(utxo, offerUnit);
  if (offered <= 0n && !opts.allowEmpty) return null;
  return {
    utxo,
    datum,
    offered,
    proceeds: quantityOf(utxo, askUnit),
    lovelace: quantityOf(utxo, "lovelace"),
    book: classifyOrder(datum, offered, scripts, collateral),
  };
}

export type OrderFilter = {
  /** Only orders that trade this market's exact YES or NO against `collateral`. */
  marketId?: string;
  /** The collateral of the book (default: the deployment's tUSD). */
  collateral?: AssetClass;
  owner?: Credential;
  /** Also list filled-out orders that hold only proceeds (for their owners to collect). */
  allowEmpty?: boolean;
};

/** Whether a failed read only says the indexer has never seen the address (a 404); any other failure is one. */
export function isUnseen(e: unknown): boolean {
  const status = (e as { response?: { status?: number } } | null)?.response?.status;
  if (status !== undefined) return status === 404;
  return /\b404\b|\bnot found\b/i.test(e instanceof Error ? e.message : String(e));
}

/** Well-formed orders at the order address (see `asOrder`), optionally one market's book. */
export async function listOrders(
  fetcher: IFetcher,
  scripts: VerdictScripts,
  filter: OrderFilter = {},
): Promise<OrderUtxo[]> {
  let utxos: UTxO[];
  try {
    utxos = await fetcher.fetchAddressUTxOs(scripts.order.address);
  } catch (e) {
    if (isUnseen(e)) return [];
    throw e;
  }
  const collateral = filter.collateral ?? tusdClass(scripts);
  return utxos
    .map((u) => asOrder(u, scripts, collateral, { allowEmpty: filter.allowEmpty === true }))
    .filter((o): o is OrderUtxo => o !== null)
    .filter((o) => filter.marketId === undefined || (o.book !== null && inMarket(o.book, filter.marketId.toLowerCase())))
    .filter((o) => filter.owner === undefined || sameCredential(o.datum.owner, filter.owner));
}

/**
 * One unspent order by its out ref (null when spent or not a well-formed
 * order); filled-out orders included. Read from the order address, since a
 * transaction's outputs can be served after they are spent.
 */
export async function readOrder(
  fetcher: IFetcher,
  scripts: VerdictScripts,
  ref: { txHash: string; outputIndex: number },
  collateral: AssetClass = tusdClass(scripts),
): Promise<OrderUtxo | null> {
  let utxos: UTxO[];
  try {
    utxos = await fetcher.fetchAddressUTxOs(scripts.order.address);
  } catch (e) {
    if (isUnseen(e)) return null;
    throw e;
  }
  const u = utxos.find((x) => x.input.txHash === ref.txHash && x.input.outputIndex === ref.outputIndex);
  return u ? asOrder(u, scripts, collateral, { allowEmpty: true }) : null;
}

export type BookLevel = { order: OrderUtxo; price: Rational; size: bigint };
export type SideBook = {
  /** Best (highest) bid, or null. */
  bid: BookLevel | null;
  /** Best (lowest) ask, or null. */
  ask: BookLevel | null;
  /** Every bid, best to worst. */
  bids: BookLevel[];
  /** Every ask, best to worst. */
  asks: BookLevel[];
};

/** Orders ranked best to worst: asks by lowest price, bids by highest; then by size. */
export function rankOrders(orders: OrderUtxo[], kind: "ask" | "bid"): OrderUtxo[] {
  return [...orders].sort((a, b) => {
    const pa = a.book!.price;
    const pb = b.book!.price;
    if (lessThan(pa, pb)) return kind === "ask" ? -1 : 1;
    if (lessThan(pb, pa)) return kind === "ask" ? 1 : -1;
    return a.book!.size === b.book!.size ? 0 : a.book!.size > b.book!.size ? -1 : 1;
  });
}

/**
 * The YES and NO books of a market: best bid and ask per side, prices in
 * collateral base units per token. Only orders classified into this market's
 * book are counted (see `listOrders`), so look-alike policies never show.
 */
export function bestBidAsk(orders: OrderUtxo[], marketId: string): { yes: SideBook; no: SideBook } {
  const m = marketId.toLowerCase();
  const side = (s: Side): SideBook => {
    const mine = orders.filter((o) => o.book !== null && o.book.side === s && inMarket(o.book, m) && o.book.size > 0n);
    const level = (o: OrderUtxo): BookLevel => ({ order: o, price: o.book!.price, size: o.book!.size });
    const bids = rankOrders(mine.filter((o) => o.book!.kind === "bid"), "bid").map(level);
    const asks = rankOrders(mine.filter((o) => o.book!.kind === "ask"), "ask").map(level);
    return { bid: bids[0] ?? null, ask: asks[0] ?? null, bids, asks };
  };
  return { yes: side("Yes"), no: side("No") };
}
