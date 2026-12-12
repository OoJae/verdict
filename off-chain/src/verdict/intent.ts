// Build-for-me: a wallet or an agent states an intent (buy, sell, mint, burn,
// redeem, order-place, order-cancel), a server builds the transaction, and
// the caller's wallet signs it. The server is not trusted: `checkIntent`
// decodes the transaction on the caller's side and refuses it unless it
// spends only what the intent allows and pays only the caller and the
// scripts the intent uses (spec §11, rules CI1-CI7).
//
// `intentAction` is the server half: the same builders the app and the CLI
// use (buyParts, sellParts, mintSetParts, ...), chosen by the intent.
// Browser-safe: no Node built-ins and no I/O except through a Mesh IFetcher.

import { core, type IFetcher, minCoin, output, type TxBuilder, type UTxO } from "@meshsdk/core";

import { decodeOrderDatum, decodePoolDatum, orderDatumToData, plutusAddressFromBech32, poolDatumToData, sameAssetClass } from "./codec.js";
import {
  type Action,
  buyParts,
  burnSetParts,
  cancelOrderParts,
  type Clock,
  compose,
  DEFAULT_COINS_PER_UTXO_SIZE,
  DEFAULT_TTL_MS,
  mintSetParts,
  placeOrderParts,
  redeemParts,
  type ScriptRefs,
  sellParts,
  type TradeQuote,
  upperBound,
  type VerdictContext,
} from "./parts.js";
import {
  askFor,
  asOrder,
  assetUnit,
  canonical,
  collateralUnit,
  effective,
  fee,
  getMarket,
  inMarket,
  isCanonicalPool,
  listOrders,
  listPools,
  type MarketUtxo,
  offerFor,
  type OrderUtxo,
  payoutOf,
  type PoolUtxo,
  quantityOf,
  readConfig,
  samePoolDatum,
  type Side,
} from "./readers.js";
import { noName, type VerdictScripts, yesName } from "./scripts.js";
import type { AssetClass, MarketDatum, OrderDatum, OutRef } from "./types.js";

// ------------------------------------------------------------------ intents

export const INTENT_ACTIONS = ["buy", "sell", "mint", "burn", "redeem", "order-place", "order-cancel"] as const;
export type IntentAction = (typeof INTENT_ACTIONS)[number];

/**
 * What the caller wants, and nothing else. Quantities are whole tokens (buy,
 * sell, redeem, order-place) or complete sets (mint, burn). Prices are
 * collateral base units per token: for a buy the most paid on average, for
 * a sell the least received on average, for an order its exact price.
 */
export type Intent = {
  action: IntentAction;
  marketId: string;
  /** buy, sell, redeem, order-place. */
  side?: Side;
  quantity: bigint;
  /** buy and sell: the limit (required); order-place: the order's price (required). */
  price?: bigint;
  /** order-place. */
  kind?: "ask" | "bid";
  /** order-place: the smallest fill, in tokens (default 1). */
  minFill?: bigint;
  /** order-place: last POSIX time (ms) a fill may be valid until; capped at the cutoff. */
  validUntil?: number | null;
  /** order-cancel: the orders to cancel (all of the caller's orders in the market's book when absent). */
  orders?: OutRef[];
  /** buy: "book" or "mint"; sell: "book" or "burn". Absent: the cheaper route. */
  route?: "book" | "mint" | "burn";
  /** The caller's bech32 address: it pays, signs and receives. */
  address: string;
};

/** A refused intent or transaction; the message is safe to show to the caller. */
export class IntentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IntentError";
  }
}

/** Collateral decimals of the assets a market may take today (tUSD, USDCx). Prices on the wire use them. */
export const INTENT_PRICE_DECIMALS = 6;

const HEX64 = /^[0-9a-f]{64}$/;
const BECH32 = /^addr(_test)?1[02-9ac-hj-np-z]{20,200}$/;

function text(v: unknown, what: string, max = 120): string {
  if (v === undefined || v === null) throw new IntentError(`${what} is missing`);
  if (typeof v !== "string" || v.length === 0 || v.length > max) throw new IntentError(`${what} must be a string of 1 to ${max} characters`);
  return v;
}

function whole(v: unknown, what: string): bigint {
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : v;
  if (typeof s !== "string" || !/^[1-9][0-9]{0,17}$/.test(s)) throw new IntentError(`${what} must be a whole number between 1 and 10^18`);
  return BigInt(s);
}

/** A decimal price ("0.37") as collateral base units per token (6 decimals). */
export function parseIntentPrice(v: unknown, what = "price"): bigint {
  const s = typeof v === "number" && Number.isFinite(v) ? String(v) : v;
  if (typeof s !== "string") throw new IntentError(`${what} must be a decimal string such as "0.37"`);
  const m = /^([0-9]{1,12})(?:\.([0-9]{1,6}))?$/.exec(s);
  if (!m) throw new IntentError(`${what} must be a positive decimal with at most ${INTENT_PRICE_DECIMALS} places, such as "0.37"`);
  const v6 = BigInt(m[1]!) * 10n ** BigInt(INTENT_PRICE_DECIMALS) + BigInt((m[2] ?? "").padEnd(INTENT_PRICE_DECIMALS, "0"));
  if (v6 <= 0n) throw new IntentError(`${what} must be positive`);
  return v6;
}

function outRef(v: unknown): OutRef {
  const s = text(v, "an order", 80);
  const m = /^([0-9a-f]{64})#([0-9]{1,5})$/.exec(s);
  if (!m) throw new IntentError(`Order "${s.slice(0, 80)}" must be written txhash#index`);
  return { txHash: m[1]!, outputIndex: Number(m[2]) };
}

const KEYS = new Set(["action", "market", "side", "quantity", "price", "kind", "minFill", "validUntil", "orders", "route", "address"]);

/**
 * An intent from its JSON form (docs/api.md). Strict: unknown fields, a
 * missing field an action needs, or a field it does not take are refused.
 */
export function parseIntent(json: unknown): Intent {
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw new IntentError("The body must be a JSON object");
  const o = json as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!KEYS.has(k)) throw new IntentError(`Unknown field "${k.slice(0, 40)}"`);
  const action = text(o.action, "action", 20) as IntentAction;
  if (!INTENT_ACTIONS.includes(action)) throw new IntentError(`action must be one of ${INTENT_ACTIONS.join(", ")}`);
  const marketId = text(o.market, "market", 64).toLowerCase();
  if (!HEX64.test(marketId)) throw new IntentError("market must be a market id: 64 hex characters");
  const address = text(o.address, "address", 200);
  if (!BECH32.test(address)) throw new IntentError("address must be a bech32 payment address (addr1… or addr_test1…)");
  const takes = (field: string, ok: boolean) => {
    if (!ok && o[field] !== undefined) throw new IntentError(`${action} does not take "${field}"`);
    return ok;
  };
  const intent: Intent = { action, marketId, address, quantity: 0n };

  const sided = takes("side", ["buy", "sell", "redeem", "order-place"].includes(action));
  if (sided) {
    const side = text(o.side, "side", 3).toLowerCase();
    if (side !== "yes" && side !== "no") throw new IntentError('side must be "yes" or "no"');
    intent.side = side === "yes" ? "Yes" : "No";
  }
  if (takes("quantity", action !== "order-cancel")) intent.quantity = whole(o.quantity, "quantity");
  if (takes("price", ["buy", "sell", "order-place"].includes(action))) {
    if (o.price === undefined) {
      throw new IntentError(
        action === "order-place"
          ? "order-place needs a price"
          : `${action} needs a price limit: the ${action === "buy" ? "most" : "least"} collateral per token, on average`,
      );
    }
    intent.price = parseIntentPrice(o.price);
  }
  if (takes("kind", action === "order-place")) {
    if (o.kind !== "ask" && o.kind !== "bid") throw new IntentError('kind must be "ask" or "bid"');
    intent.kind = o.kind;
  }
  if (takes("minFill", action === "order-place") && o.minFill !== undefined) intent.minFill = whole(o.minFill, "minFill");
  if (takes("validUntil", action === "order-place") && o.validUntil !== undefined && o.validUntil !== null) {
    const t = typeof o.validUntil === "string" ? Date.parse(o.validUntil) : o.validUntil;
    if (typeof t !== "number" || !Number.isSafeInteger(t) || t <= 0) throw new IntentError("validUntil must be POSIX milliseconds or an ISO date");
    intent.validUntil = t;
  }
  if (takes("orders", action === "order-cancel") && o.orders !== undefined) {
    if (!Array.isArray(o.orders) || o.orders.length === 0 || o.orders.length > 20) throw new IntentError("orders must list 1 to 20 orders");
    intent.orders = o.orders.map(outRef);
  }
  if (takes("route", action === "buy" || action === "sell") && o.route !== undefined) {
    const ok = action === "buy" ? ["book", "mint"] : ["book", "burn"];
    if (typeof o.route !== "string" || !ok.includes(o.route)) throw new IntentError(`route must be ${ok.join(" or ")}`);
    intent.route = o.route as Intent["route"];
  }
  return intent;
}

/** The intent in its JSON form, as parseIntent reads it. */
export function intentToJson(i: Intent): Record<string, unknown> {
  const price = (v: bigint) => {
    const s = v.toString().padStart(INTENT_PRICE_DECIMALS + 1, "0");
    const frac = s.slice(-INTENT_PRICE_DECIMALS).replace(/0+$/, "");
    return frac ? `${s.slice(0, -INTENT_PRICE_DECIMALS)}.${frac}` : s.slice(0, -INTENT_PRICE_DECIMALS);
  };
  return {
    action: i.action,
    market: i.marketId,
    ...(i.side ? { side: i.side.toLowerCase() } : {}),
    ...(i.action !== "order-cancel" ? { quantity: i.quantity.toString() } : {}),
    ...(i.price !== undefined ? { price: price(i.price) } : {}),
    ...(i.kind ? { kind: i.kind } : {}),
    ...(i.minFill !== undefined ? { minFill: i.minFill.toString() } : {}),
    ...(i.validUntil ? { validUntil: i.validUntil } : {}),
    ...(i.orders ? { orders: i.orders.map((r) => `${r.txHash}#${r.outputIndex}`) } : {}),
    ...(i.route ? { route: i.route } : {}),
    address: i.address,
  };
}

/** The caller's payment key hash; a script address cannot use the API. */
export function callerKey(address: string): string {
  let pay;
  try {
    pay = plutusAddressFromBech32(address).payment;
  } catch {
    throw new IntentError("The address cannot be read");
  }
  if (pay.kind !== "key") throw new IntentError("The address must be paid by a key, not a script");
  return pay.hash;
}

// ------------------------------------------------------------------ the server half

/** What the server read from the chain for an intent. */
export type IntentChain = {
  market: MarketUtxo;
  /** The market's canonical pools. */
  pools: PoolUtxo[];
  /** The market's book (listOrders with its id and collateral). */
  orders: OrderUtxo[];
  /** S_M, for a mint or a buy by the mint route. */
  settings?: UTxO;
  /** order-cancel: the caller's orders at the order address, filled-out ones included. */
  ownOrders?: OrderUtxo[];
};

/** The action an intent asks for, built with the SDK's own builders, and what it trades. */
export function intentAction(
  ctx: VerdictContext,
  i: Intent,
  chain: IntentChain,
  now: number,
): { action: Action; quote: TradeQuote | null; needs: ("pool" | "order")[] } {
  const r = intentActionOpen(ctx, i, chain, now);
  // Every transaction expires: a signed one is worth nothing to whoever holds it after that.
  const until = upperBound(ctx, now, DEFAULT_TTL_MS);
  const window = { ...r.action.window, until: Math.min(r.action.window.until ?? until, until) };
  return { ...r, action: { parts: r.action.parts, window } };
}

function intentActionOpen(
  ctx: VerdictContext,
  i: Intent,
  chain: IntentChain,
  now: number,
): { action: Action; quote: TradeQuote | null; needs: ("pool" | "order")[] } {
  const md = chain.market.datum;
  if (md.marketId !== i.marketId) throw new IntentError("The market read is not the intent's market");
  const owner = { kind: "key" as const, hash: callerKey(i.address) };
  const side = i.side ?? "Yes";
  switch (i.action) {
    case "buy":
    case "sell": {
      const common = { market: chain.market, side, qty: i.quantity, orders: chain.orders, pools: chain.pools, now };
      const limit = { num: i.price!, den: 1n };
      const r =
        i.action === "buy"
          ? buyParts(ctx, { ...common, settings: chain.settings, maxPrice: limit, route: i.route as "book" | "mint" | undefined })
          : sellParts(ctx, { ...common, minPrice: limit, route: i.route as "book" | "burn" | undefined });
      const { parts, window, options: _o, ...quote } = r;
      return { action: { parts, window }, quote, needs: quote.route === "book" ? ["order"] : ["pool", "order"] };
    }
    case "mint":
      if (!chain.settings) throw new IntentError("The market config (S_M) could not be read");
      return {
        action: mintSetParts(ctx, { market: chain.market, settings: chain.settings, pools: chain.pools, k: i.quantity, now }),
        quote: null,
        needs: ["pool"],
      };
    case "burn":
      return { action: burnSetParts(ctx, { market: chain.market, pools: chain.pools, k: i.quantity, now }), quote: null, needs: ["pool"] };
    case "redeem": {
      const yes = side === "Yes" ? i.quantity : 0n;
      const no = side === "No" ? i.quantity : 0n;
      return { action: redeemParts(ctx, { market: chain.market, pools: chain.pools, yes, no, now }), quote: null, needs: ["pool"] };
    }
    case "order-place": {
      const token = { policy: ctx.scripts.pool.hash, name: side === "Yes" ? yesName(md.marketId) : noName(md.marketId) };
      const price = i.price!;
      const minFill = i.minFill ?? 1n;
      const common = { owner, market: md, now, validUntil: i.validUntil ?? undefined };
      const a =
        i.kind === "ask"
          ? placeOrderParts(ctx, { ...common, offer: token, amount: i.quantity, ask: md.collateral, price: { num: price, den: 1n }, minFill })
          : placeOrderParts(ctx, {
              ...common,
              offer: md.collateral,
              amount: i.quantity * price,
              ask: token,
              price: { num: 1n, den: price },
              minFill: minFill * price,
            });
      return { action: { parts: a.parts, window: a.window }, quote: null, needs: [] };
    }
    case "order-cancel": {
      const mine = (chain.ownOrders ?? []).filter((o) => o.datum.owner.kind === "key" && o.datum.owner.hash === owner.hash);
      const inBook = (o: OrderUtxo) => o.book !== null && inMarket(o.book, md.marketId);
      const chosen = i.orders
        ? i.orders.map((r) => {
            const o = mine.find((x) => x.utxo.input.txHash === r.txHash && x.utxo.input.outputIndex === r.outputIndex);
            if (!o) throw new IntentError(`Order ${r.txHash.slice(0, 8)}…#${r.outputIndex} is not an open order of this address`);
            if (!inBook(o)) throw new IntentError(`Order ${r.txHash.slice(0, 8)}…#${r.outputIndex} is not in this market's book`);
            return o;
          })
        : mine.filter(inBook);
      if (chosen.length === 0) throw new IntentError("This address has no open order in this market's book");
      return { action: cancelOrderParts(ctx, { orders: chosen }), quote: null, needs: ["order"] };
    }
  }
}

// ------------------------------------------------------------------ the caller's check

/** Bounds on what a transaction may cost the caller beyond its intent. */
export type IntentLimits = {
  /** The most the transaction fee may be (lovelace). */
  maxFee: bigint;
  /** The most lovelace the transaction may leave, net, in script outputs (min-ADA of a new pool or order). */
  maxLocked: bigint;
  /** The most lovelace the caller may lose if a script fails (collateral at stake). */
  maxCollateral: bigint;
  /** How long after `now` the transaction may still be valid (ms): a server must not hold a signed transaction as an option. */
  maxTtlMs: number;
};

export const DEFAULT_INTENT_LIMITS: IntentLimits = { maxFee: 2_000_000n, maxLocked: 5_000_000n, maxCollateral: 5_000_000n, maxTtlMs: 3_600_000 };

/** What the caller supplies from its own sources: never anything the server sent. */
export type IntentCheckInput = {
  scripts: VerdictScripts;
  /** The market as the caller read it from the chain. */
  market: MarketDatum;
  /** Every input, collateral input and reference input, resolved by the caller (its wallet's UTxOs, its own provider: resolveTxInputs). */
  utxos: readonly UTxO[];
  /** The network's slot clock (a Mesh TxBuilder is one): a redemption's payout depends on the lower bound. */
  clock: Clock;
  limits?: Partial<IntentLimits>;
  /** The caller's time (POSIX ms; default the local clock), for the expiry bound. */
  now?: number;
  /** Lovelace per output byte (protocol parameter); default DEFAULT_COINS_PER_UTXO_SIZE. */
  coinsPerUtxoSize?: number;
};

/** What the transaction does to the caller, by asset unit ("lovelace" for ADA). */
export type CallerFlows = {
  /** Net change of the caller's holdings: positive is received, negative paid. Fee included in lovelace. */
  net: Record<string, bigint>;
  fee: bigint;
  /** Lovelace placed, net, into script outputs (negative when released). */
  locked: bigint;
  /** Lovelace the caller loses if a script fails. */
  collateralAtStake: bigint;
};

export type IntentCheck = { ok: true; flows: CallerFlows; summary: string } | { ok: false; reasons: string[] };

type Asset = { unit: string; quantity: string };
type CoreValue = { coins: bigint; assets?: Map<string, bigint> };
type CoreOutput = {
  address: string;
  value: CoreValue;
  datum?: { cbor?: string };
  datumHash?: string;
  scriptReference?: unknown;
};
type CoreInput = { txId: string; index: number };
type CoreBody = {
  inputs: CoreInput[];
  outputs: CoreOutput[];
  fee: bigint;
  mint?: Map<string, bigint>;
  withdrawals?: { stakeAddress: string; quantity: bigint }[];
  certificates?: unknown[];
  collaterals?: CoreInput[];
  referenceInputs?: CoreInput[];
  collateralReturn?: CoreOutput;
  totalCollateral?: bigint;
  requiredExtraSignatures?: string[];
  validityInterval?: { invalidBefore?: number; invalidHereafter?: number };
  networkId?: number;
  votingProcedures?: unknown[];
  proposalProcedures?: unknown[];
  donation?: bigint;
  treasuryValue?: bigint;
  update?: unknown;
  auxiliaryDataHash?: string;
};

const refKey = (txHash: string, ix: number) => `${txHash.toLowerCase()}#${ix}`;

function valueOf(v: CoreValue): Map<string, bigint> {
  const m = new Map<string, bigint>([["lovelace", v.coins]]);
  for (const [unit, q] of v.assets ?? []) m.set(unit, (m.get(unit) ?? 0n) + q);
  return m;
}

function amountOf(a: readonly Asset[]): Map<string, bigint> {
  const m = new Map<string, bigint>();
  for (const x of a) m.set(x.unit, (m.get(x.unit) ?? 0n) + BigInt(x.quantity));
  return m;
}

function add(into: Map<string, bigint>, from: Map<string, bigint>, sign: 1n | -1n): void {
  for (const [u, q] of from) into.set(u, (into.get(u) ?? 0n) + sign * q);
}

/** The transaction body, decoded, and its is_valid flag; null when the bytes are not a transaction. */
function decodeTx(tx: string): { body: CoreBody; isValid: boolean } | null {
  try {
    const t = core.deserializeTx(tx);
    return { body: t.body().toCore() as unknown as CoreBody, isValid: t.isValid() };
  } catch {
    return null;
  }
}

const decodeBody = (tx: string): CoreBody | null => decodeTx(tx)?.body ?? null;

function networkOf(address: string): number | null {
  try {
    return core.Address.fromBech32(address).getNetworkId();
  } catch {
    return null;
  }
}

/** Inline datum CBOR of a decoded output, or null. */
const datumCbor = (o: CoreOutput): string | null => (typeof o.datum?.cbor === "string" ? o.datum.cbor : null);

/**
 * The UTxOs a transaction spends or reads (inputs, collateral inputs and
 * reference inputs), read through the caller's own fetcher. `known` (the wallet's own UTxOs) are used as
 * given; every other one is read by its transaction. A ref that cannot be
 * read is left out, so checkIntent refuses the transaction.
 */
export async function resolveTxInputs(tx: string, fetcher: IFetcher, known: readonly UTxO[] = []): Promise<UTxO[]> {
  const body = decodeBody(tx);
  if (!body) return [];
  const have = new Map(known.map((u) => [refKey(u.input.txHash, u.input.outputIndex), u]));
  const wanted = [...body.inputs, ...(body.collaterals ?? []), ...(body.referenceInputs ?? [])].map((i) => refKey(i.txId, i.index));
  const missing = [...new Set(wanted.filter((k) => !have.has(k)).map((k) => k.split("#")[0]!))];
  for (const hash of missing) {
    for (const u of await fetcher.fetchUTxOs(hash)) have.set(refKey(u.input.txHash, u.input.outputIndex), u);
  }
  return [...new Set(wanted)].map((k) => have.get(k)).filter((u): u is UTxO => u !== undefined);
}

/** The intent's tokens: the side traded (S), the other side (O), the collateral (C). */
function intentUnits(scripts: VerdictScripts, md: MarketDatum, side: Side) {
  const yes = scripts.pool.hash + yesName(md.marketId);
  const no = scripts.pool.hash + noName(md.marketId);
  return { yes, no, S: side === "Yes" ? yes : no, O: side === "Yes" ? no : yes, C: collateralUnit(md.collateral) };
}

const ORDER_PREV_MAX = { txHash: "ff".repeat(32), outputIndex: 65_535 };
const MAX_QUANTITY = 2n ** 63n - 1n;

/**
 * Whether the transaction `tx` does what `intent` says for `address`, and
 * nothing else (spec §11, CI1-CI7). Every reason is listed when it is refused.
 * Run it before signing anything a build-for-me server returns: the market,
 * the scripts and every input must come from the caller's own reads.
 */
export function checkIntent(tx: string, intent: Intent, address: string, input: IntentCheckInput): IntentCheck {
  const reasons: string[] = [];
  const no = (r: string) => reasons.push(r);
  const lim = { ...DEFAULT_INTENT_LIMITS, ...input.limits };
  const cpus = input.coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE;
  const { scripts, market: md } = input;

  let key: string;
  try {
    key = callerKey(address);
  } catch (e) {
    return { ok: false, reasons: [`CI1: ${(e as Error).message}`] };
  }
  if (intent.address !== address) no("CI1: the intent names another address than the caller's");
  if (intent.marketId.toLowerCase() !== md.marketId) no("CI1: the intent names another market than the one the caller read");
  const decoded = decodeTx(tx);
  if (!decoded) return { ok: false, reasons: [...reasons, "CI1: the bytes are not a Cardano transaction"] };
  const { body } = decoded;
  // CI7: a transaction marked invalid (is_valid false) can only fail: submitted, its scripts fail on purpose and the collateral is taken.
  if (!decoded.isValid) no("CI7: the transaction is marked to fail its scripts (is_valid false): submitted, it would only take the collateral");

  const net = scripts.params.networkId;
  if (networkOf(address) !== net) no("CI1: the caller's address is on another network than the deployment");
  if (body.networkId !== undefined && body.networkId !== net) no(`CI1: the transaction names network ${body.networkId}`);

  // CI2: nothing but moving value.
  if ((body.certificates ?? []).length > 0) no("CI2: the transaction carries a certificate (a delegation, a registration or a vote)");
  if ((body.votingProcedures ?? []).length > 0 || (body.proposalProcedures ?? []).length > 0) no("CI2: the transaction votes or proposes");
  if ((body.donation ?? 0n) > 0n || body.treasuryValue !== undefined) no("CI2: the transaction donates to the treasury");
  if (body.update) no("CI2: the transaction proposes a protocol update");
  if (body.auxiliaryDataHash) no("CI2: the transaction carries metadata or auxiliary scripts");
  for (const s of body.requiredExtraSignatures ?? []) if (s.toLowerCase() !== key) no(`CI2: it asks for the signature of key ${s.slice(0, 16)}…, not the caller's`);

  const side = intent.side ?? "Yes";
  const u = intentUnits(scripts, md, side);
  const q = intent.quantity;

  // CI3: the only tokens minted or burnt are the market's YES and NO, in the intent's amounts.
  const minted = new Map<string, bigint>(body.mint ?? []);
  const yesM = minted.get(u.yes) ?? 0n;
  const noM = minted.get(u.no) ?? 0n;
  for (const [unit, n] of minted) {
    if (n !== 0n && unit !== u.yes && unit !== u.no) no(`CI3: it mints or burns ${unit.slice(0, 16)}…, which is not this market's YES or NO`);
  }
  const sets = (k: bigint) => yesM === k && noM === k;
  const none = yesM === 0n && noM === 0n;
  let touchesPools: boolean;
  switch (intent.action) {
    case "buy":
      if (!none && !sets(q)) no(`CI3: a buy of ${q} mints nothing or exactly ${q} sets`);
      if (intent.route === "book" && !none) no("CI3: the intent buys from the book, and the transaction mints");
      if (intent.route === "mint" && none) no("CI3: the intent buys by the mint route, and the transaction mints nothing");
      touchesPools = !none;
      break;
    case "sell":
      if (!none && !sets(-q)) no(`CI3: a sell of ${q} burns nothing or exactly ${q} sets`);
      if (intent.route === "book" && !none) no("CI3: the intent sells into the book, and the transaction burns");
      if (intent.route === "burn" && none) no("CI3: the intent sells by the burn route, and the transaction burns nothing");
      touchesPools = !none;
      break;
    case "mint":
      if (!sets(q)) no(`CI3: a mint of ${q} sets mints exactly ${q} YES and ${q} NO`);
      touchesPools = true;
      break;
    case "burn":
      if (!sets(-q)) no(`CI3: a burn of ${q} sets burns exactly ${q} YES and ${q} NO`);
      touchesPools = true;
      break;
    case "redeem": {
      const s = side === "Yes" ? yesM : noM;
      const o = side === "Yes" ? noM : yesM;
      if (s !== -q || o !== 0n) no(`CI3: a redemption of ${q} ${side.toUpperCase()} burns exactly that`);
      touchesPools = true;
      break;
    }
    default:
      if (!none) no("CI3: an order placement or cancel mints nothing");
      touchesPools = false;
  }

  // CI2 (withdrawals): only the pool's accountant, and only when pools are touched.
  for (const w of body.withdrawals ?? []) {
    if (w.stakeAddress !== scripts.pool.rewardAddress) no(`CI2: it withdraws from ${w.stakeAddress.slice(0, 24)}…, which is not the pool's accountant`);
    else if (!touchesPools) no("CI2: it runs the pool's accountant for an intent that touches no pool");
  }

  // CI4: inputs.
  const byRef = new Map(input.utxos.map((x) => [refKey(x.input.txHash, x.input.outputIndex), x]));
  const callerIn = new Map<string, bigint>();
  const scriptLovelaceIn = { pool: 0n, order: 0n };
  let poolCollateralIn = 0n;
  const poolInputs: PoolUtxo[] = [];
  const orderInputs: OrderUtxo[] = [];
  for (const i of body.inputs) {
    const k = refKey(i.txId, i.index);
    const x = byRef.get(k);
    if (!x) {
      no(`CI1: input ${i.txId.slice(0, 8)}…#${i.index} was not resolved by the caller`);
      continue;
    }
    const addr = x.output.address;
    if (addr === address) {
      add(callerIn, amountOf(x.output.amount), 1n);
    } else if (addr === scripts.pool.address) {
      let pool: PoolUtxo | null = null;
      try {
        const datum = decodePoolDatum(x.output.plutusData ?? "");
        pool = { utxo: x, datum, collateral: quantityOf(x, collateralUnit(datum.collateral)), lovelace: quantityOf(x, "lovelace") };
      } catch {
        pool = null;
      }
      if (!touchesPools) no(`CI4: it spends a pool for an intent that touches no pool`);
      else if (!pool || !isCanonicalPool(pool, md, scripts)) no(`CI4: it spends ${k.slice(0, 10)}…, which is not a canonical pool of this market`);
      else {
        poolInputs.push(pool);
        scriptLovelaceIn.pool += pool.lovelace;
        poolCollateralIn += pool.collateral;
      }
    } else if (addr === scripts.order.address) {
      const o = asOrder(x, scripts, md.collateral, { allowEmpty: true });
      if (!o) {
        no(`CI4: it spends ${k.slice(0, 10)}…, which is not a well-formed order`);
        continue;
      }
      orderInputs.push(o);
      scriptLovelaceIn.order += o.lovelace;
    } else if (plutusAddressFromBech32Safe(addr)?.payment.hash === key) {
      no(`CI4: it spends a UTxO of the caller's key at another address (${addr.slice(0, 20)}…); the intent pays from ${address.slice(0, 20)}… only`);
    } else {
      no(`CI4: it spends an input at ${addr.slice(0, 24)}…, which the intent does not allow`);
    }
  }

  // Orders spent must suit the intent.
  const spentRefs = new Set(orderInputs.map((o) => refKey(o.utxo.input.txHash, o.utxo.input.outputIndex)));
  for (const o of orderInputs) {
    const label = `${o.utxo.input.txHash.slice(0, 8)}…#${o.utxo.input.outputIndex}`;
    if (intent.action === "order-cancel") {
      if (o.datum.owner.kind !== "key" || o.datum.owner.hash !== key) no(`CI4: it cancels order ${label}, which the caller does not own`);
      if (!o.book || !inMarket(o.book, md.marketId)) no(`CI4: it cancels order ${label}, which is not in this market's book`);
      if (intent.orders && !intent.orders.some((r) => r.txHash === o.utxo.input.txHash && r.outputIndex === o.utxo.input.outputIndex)) {
        no(`CI4: it cancels order ${label}, which the intent does not name`);
      }
      continue;
    }
    if (intent.action !== "buy" && intent.action !== "sell") {
      no(`CI4: it spends order ${label}, which a ${intent.action} does not touch`);
      continue;
    }
    const entry = o.book;
    if (!entry || !inMarket(entry, md.marketId)) {
      no(`CI4: it fills order ${label}, which is not in this market's book`);
      continue;
    }
    const other = side === "Yes" ? "No" : "Yes";
    const fits =
      intent.action === "buy"
        ? (entry.side === side && entry.kind === "ask") || (!none && entry.side === other && entry.kind === "bid")
        : (entry.side === side && entry.kind === "bid") || (!none && entry.side === other && entry.kind === "ask");
    if (!fits) no(`CI4: it fills order ${label} (a ${entry.side.toUpperCase()} ${entry.kind}), which no route of this ${intent.action} takes`);
  }
  if (intent.action === "order-cancel" && orderInputs.length === 0) no("CI4: a cancel spends at least one of the caller's orders");
  if (intent.action === "order-cancel" && intent.orders) {
    for (const r of intent.orders) {
      if (!spentRefs.has(refKey(r.txHash, r.outputIndex))) no(`CI4: it does not cancel order ${r.txHash.slice(0, 8)}…#${r.outputIndex}, which the intent names`);
    }
  }

  // CI4 (reference inputs): what the scripts read besides what is spent. Only the market itself (its
  // beacon at the outcome address), S_M, and the deployment's reference scripts: anything else could
  // change what a script sees.
  const beacon = scripts.outcome.hash + md.marketId;
  for (const r of body.referenceInputs ?? []) {
    const k = refKey(r.txId, r.index);
    const x = byRef.get(k);
    if (!x) {
      no(`CI1: reference input ${r.txId.slice(0, 8)}…#${r.index} was not resolved by the caller`);
      continue;
    }
    const held = amountOf(x.output.amount);
    const isMarket = x.output.address === scripts.outcome.address && held.get(beacon) === 1n;
    const isSettings = x.output.address === scripts.sm.address && held.get(scripts.sm.nftUnit) === 1n;
    const isScriptRef = x.output.address === scripts.referenceVault.address && !!(x.output.scriptRef || x.output.scriptHash);
    if (!isMarket && !isSettings && !isScriptRef) {
      no(`CI4: it reads reference input ${r.txId.slice(0, 8)}…#${r.index} at ${x.output.address.slice(0, 24)}…, which is neither this market, S_M nor one of the deployment's reference scripts`);
    }
  }

  // CI5: outputs.
  const callerOut = new Map<string, bigint>();
  const scriptLovelaceOut = { pool: 0n, order: 0n };
  const continued = new Set<string>();
  let placed = 0;
  let poolOuts = 0;
  let poolCollateralOut = 0n;
  const maxPoolLovelace = poolInputs.reduce((m, p) => (p.lovelace > m ? p.lovelace : m), 0n);
  body.outputs.forEach((o, ix) => {
    const where = `output ${ix}`;
    const value = valueOf(o.value);
    const lovelace = o.value.coins;
    if (o.scriptReference) no(`CI5: ${where} carries a reference script`);
    if (o.address === address) {
      if (o.datum || o.datumHash) no(`CI5: ${where} pays the caller with a datum attached`);
      add(callerOut, value, 1n);
      return;
    }
    if (o.address === scripts.pool.address) {
      poolOuts++;
      scriptLovelaceOut.pool += lovelace;
      poolCollateralOut += value.get(u.C) ?? 0n;
      if (!touchesPools) return void no(`CI5: ${where} pays the pool address for an intent that touches no pool`);
      let ok = false;
      try {
        ok = samePoolDatum(decodePoolDatum(datumCbor(o) ?? ""), canonical(md));
      } catch {
        ok = false;
      }
      if (!ok) return void no(`CI5: ${where} pays the pool address without this market's canonical pool datum`);
      for (const unit of value.keys()) if (unit !== "lovelace" && unit !== u.C) no(`CI5: ${where} puts ${unit.slice(0, 16)}… in a pool`);
      const min = minCoin(
        output({
          address: o.address,
          value: { [u.C]: value.get(u.C) ?? 0n },
          datum: { type: "inline", data: poolDatumToData(canonical(md)) },
        }),
        { coinsPerUtxoSize: cpus },
      );
      const cap = maxPoolLovelace > min ? maxPoolLovelace : min;
      if (lovelace > cap) no(`CI5: ${where} locks ${lovelace} lovelace in a pool, more than the ${cap} it needs`);
      return;
    }
    if (o.address === scripts.order.address) {
      scriptLovelaceOut.order += lovelace;
      let d: OrderDatum | null = null;
      try {
        d = decodeOrderDatum(datumCbor(o) ?? "");
      } catch {
        d = null;
      }
      if (!d) return void no(`CI5: ${where} pays the order address without an order datum`);
      if (d.prevInput) {
        const k = refKey(d.prevInput.txHash, d.prevInput.outputIndex);
        const from = orderInputs.find((x) => refKey(x.utxo.input.txHash, x.utxo.input.outputIndex) === k);
        if (!from || intent.action === "order-cancel") return void no(`CI5: ${where} continues an order this transaction does not fill`);
        if (continued.has(k)) return void no(`CI5: ${where} is a second continuation of one order`);
        continued.add(k);
        if (!sameOrder(d, from.datum)) return void no(`CI5: ${where} changes the terms of the order it continues`);
        // Paid at the order's price and no more: the least its price allows for what it gives,
        // or the most it gives for what it is paid (the two differ only by rounding).
        const taken = from.offered - (value.get(assetUnit(d.offer)) ?? 0n);
        const given = (value.get(assetUnit(d.ask)) ?? 0n) - from.proceeds;
        if (taken <= 0n) {
          // F3 refuses it on chain too; a payment for nothing would pass the caller's collateral to the order's owner.
          no(`CI6: ${where} continues an order without taking anything from it (it pays the order ${given})`);
        } else if (given !== askFor(d, taken) && taken !== offerFor(d, given)) {
          no(`CI6: ${where} pays the order ${given} for ${taken}, above its own price (it asks ${askFor(d, taken)})`);
        }
        const min = minCoin(
          output({ address: o.address, value: Object.fromEntries([...value].filter(([unit]) => unit !== "lovelace")), datum: { type: "inline", data: orderDatumToData(d) } }),
          { coinsPerUtxoSize: cpus },
        );
        const cap = from.lovelace > min ? from.lovelace : min;
        if (lovelace > cap) no(`CI5: ${where} adds lovelace to an order it fills, beyond what the order needs`);
        return;
      }
      if (intent.action !== "order-place") return void no(`CI5: ${where} places a new order, which a ${intent.action} does not`);
      placed++;
      const why = placementProblem(d, value, intent, md, scripts, key, cpus);
      if (why) no(`CI5: ${where} ${why}`);
      return;
    }
    const pay = plutusAddressFromBech32Safe(o.address);
    if (pay && pay.payment.kind === "key" && pay.payment.hash === key) {
      no(`CI5: ${where} pays the caller's key under another stake credential (${o.address.slice(0, 24)}…)`);
    } else {
      no(`CI5: ${where} pays ${o.address.slice(0, 24)}…, which is neither the caller nor a script this intent uses`);
    }
  });
  if (poolOuts > 1) no("CI5: it pays more than one pool output");
  for (const k of spentRefs) {
    if ((intent.action === "buy" || intent.action === "sell") && !continued.has(k)) no(`CI5: it spends order ${k.slice(0, 10)}… without paying it its continuation`);
  }
  if (intent.action === "order-place" && placed !== 1) no(`CI5: an order placement places exactly one order (it places ${placed})`);

  // CI7: collateral.
  let collateralAtStake = 0n;
  const collIn = new Map<string, bigint>();
  for (const c of body.collaterals ?? []) {
    const x = byRef.get(refKey(c.txId, c.index));
    if (!x) {
      no(`CI1: collateral input ${c.txId.slice(0, 8)}…#${c.index} was not resolved by the caller`);
      continue;
    }
    if (x.output.address !== address) no(`CI7: collateral input ${c.txId.slice(0, 8)}…#${c.index} is not the caller's`);
    add(collIn, amountOf(x.output.amount), 1n);
  }
  if (body.collateralReturn) {
    const r = body.collateralReturn;
    if (r.address !== address) no(`CI7: the collateral return goes to ${r.address.slice(0, 24)}…, not the caller`);
    if (r.datum || r.datumHash || r.scriptReference) no("CI7: the collateral return carries a datum or a script");
    const back = valueOf(r.value);
    for (const [unit, n] of collIn) {
      if (unit !== "lovelace" && (back.get(unit) ?? 0n) < n) no(`CI7: tokens ${unit.slice(0, 16)}… in the collateral would be lost if a script failed`);
    }
    collateralAtStake = (collIn.get("lovelace") ?? 0n) - r.value.coins;
  } else {
    for (const [unit, n] of collIn) if (unit !== "lovelace" && n > 0n) no(`CI7: tokens ${unit.slice(0, 16)}… in the collateral would be lost if a script failed`);
    collateralAtStake = collIn.get("lovelace") ?? 0n;
  }
  if (body.totalCollateral !== undefined && body.totalCollateral > collateralAtStake) collateralAtStake = body.totalCollateral;
  if (collateralAtStake > lim.maxCollateral) no(`CI7: ${collateralAtStake} lovelace of collateral is at stake, more than ${lim.maxCollateral}`);

  // CI6: the caller's value.
  const netFlow = new Map<string, bigint>();
  add(netFlow, callerOut, 1n);
  add(netFlow, callerIn, -1n);
  const delta = (unit: string) => netFlow.get(unit) ?? 0n;
  const bounded = new Set<string>(["lovelace"]);
  const atLeast = (unit: string, min: bigint, what: string) => {
    bounded.add(unit);
    if (delta(unit) < min) no(`CI6: ${what} (the caller's net change is ${delta(unit)})`);
  };
  const unitOf = md.unit;
  switch (intent.action) {
    case "buy": {
      const limit = intent.price ?? 0n;
      if (intent.price === undefined) no("CI6: a buy needs a price limit");
      atLeast(u.S, q, `a buy of ${q} gets the caller at least ${q} ${side.toUpperCase()}`);
      atLeast(u.O, 0n, "a buy spends none of the caller's other side");
      atLeast(u.C, -(q * limit), `a buy of ${q} at most ${limit} per token pays at most ${q * limit}`);
      break;
    }
    case "sell": {
      const limit = intent.price ?? 0n;
      if (intent.price === undefined) no("CI6: a sell needs a price limit");
      atLeast(u.S, -q, `a sell of ${q} spends at most ${q} ${side.toUpperCase()}`);
      atLeast(u.O, 0n, "a sell spends none of the caller's other side");
      atLeast(u.C, q * limit, `a sell of ${q} at least ${limit} per token receives at least ${q * limit}`);
      break;
    }
    case "mint":
      atLeast(u.yes, q, `a mint of ${q} sets gets the caller ${q} YES`);
      atLeast(u.no, q, `a mint of ${q} sets gets the caller ${q} NO`);
      atLeast(u.C, -(q * unitOf + fee(q, unitOf, md.mintFeeBps)), `a mint of ${q} sets deposits exactly ${q * unitOf} plus the fee`);
      break;
    case "burn":
      atLeast(u.yes, -q, `a burn of ${q} sets spends at most ${q} YES`);
      atLeast(u.no, -q, `a burn of ${q} sets spends at most ${q} NO`);
      atLeast(u.C, q * unitOf, `a burn of ${q} sets pays the caller ${q * unitOf}`);
      break;
    case "redeem": {
      const lo = body.validityInterval?.invalidBefore;
      const from = lo === undefined ? null : input.clock.timeAt(lo);
      const e = effective(md.status, md.resolutionTimeout, from);
      const y = side === "Yes" ? q : 0n;
      const n = side === "No" ? q : 0n;
      const payout = payoutOf(e, unitOf, y, n);
      if (payout === null) no("CI6: the market is not final at the transaction's lower bound, so nothing can be redeemed");
      atLeast(u.S, -q, `a redemption spends at most ${q} ${side.toUpperCase()}`);
      atLeast(u.O, 0n, "a redemption spends none of the caller's other side");
      atLeast(u.C, payout ?? 0n, `the redemption pays the caller ${payout ?? 0n}, all it is owed`);
      break;
    }
    case "order-place":
      if (intent.kind === "ask") {
        atLeast(u.S, -q, `an ask of ${q} locks at most ${q} ${side.toUpperCase()}`);
        atLeast(u.C, 0n, "an ask spends none of the caller's collateral");
      } else {
        atLeast(u.C, -(q * (intent.price ?? 0n)), `a bid for ${q} locks at most ${q * (intent.price ?? 0n)} collateral`);
        atLeast(u.S, 0n, "a bid spends none of the caller's tokens");
      }
      break;
    case "order-cancel":
      break;
  }
  for (const [unit, d] of netFlow) {
    if (!bounded.has(unit) && d < 0n) no(`CI6: the caller loses ${-d} of ${unit.slice(0, 16)}…, which the intent does not spend`);
  }

  // CI6: pools move exactly what the accountant owes, so nothing is left behind for the sweep.
  if (touchesPools && reasons.length === 0) {
    const moved = poolCollateralOut - poolCollateralIn;
    let owed: bigint | null = null;
    if (yesM > 0n && yesM === noM) owed = yesM * unitOf + fee(yesM, unitOf, md.mintFeeBps);
    else if (yesM < 0n && yesM === noM) owed = yesM * unitOf;
    else if (intent.action === "redeem") {
      const lo = body.validityInterval?.invalidBefore;
      const e = effective(md.status, md.resolutionTimeout, lo === undefined ? null : input.clock.timeAt(lo));
      const p = payoutOf(e, unitOf, side === "Yes" ? q : 0n, side === "No" ? q : 0n);
      owed = p === null ? null : -p;
    }
    if (owed !== null && moved !== owed) {
      no(`CI6: the pools ${moved >= 0n ? "take" : "pay"} ${moved >= 0n ? moved : -moved} where the accountant's rule is ${owed >= 0n ? owed : -owed}`);
    }
  }

  // CI2 (expiry): a transaction that never expires could be held and submitted when it suits its holder.
  const hi = body.validityInterval?.invalidHereafter;
  const now = input.now ?? Date.now();
  if (hi === undefined) no("CI2: the transaction never expires");
  else if (input.clock.timeAt(hi) > now + lim.maxTtlMs) no(`CI2: the transaction stays valid until ${new Date(input.clock.timeAt(hi)).toISOString()}, more than ${lim.maxTtlMs / 60_000} minutes from now`);

  // CI7: fee and lovelace.
  const locked = scriptLovelaceOut.pool + scriptLovelaceOut.order - scriptLovelaceIn.pool - scriptLovelaceIn.order;
  if (body.fee > lim.maxFee) no(`CI7: the fee is ${body.fee} lovelace, more than ${lim.maxFee}`);
  if (locked > lim.maxLocked) no(`CI7: ${locked} lovelace is left in script outputs, more than ${lim.maxLocked}`);
  if (delta("lovelace") < -(lim.maxFee + lim.maxLocked)) no(`CI7: the caller loses ${-delta("lovelace")} lovelace, more than the fee and deposits allow`);

  if (reasons.length > 0) return { ok: false, reasons };
  const flows: CallerFlows = { net: Object.fromEntries([...netFlow].filter(([, v]) => v !== 0n)), fee: body.fee, locked, collateralAtStake };
  return { ok: true, flows, summary: describeFlows(flows, intent, md, scripts) };
}

function plutusAddressFromBech32Safe(a: string) {
  try {
    return plutusAddressFromBech32(a);
  } catch {
    return null;
  }
}

/** Same order terms, ignoring prev_input. */
function sameOrder(a: OrderDatum, b: OrderDatum): boolean {
  return (
    a.owner.kind === b.owner.kind &&
    a.owner.hash.toLowerCase() === b.owner.hash.toLowerCase() &&
    sameAssetClass(a.offer, b.offer) &&
    sameAssetClass(a.ask, b.ask) &&
    a.priceNum === b.priceNum &&
    a.priceDen === b.priceDen &&
    a.minFill === b.minFill &&
    a.validUntil === b.validUntil
  );
}

/** Why a new order is not the one the intent asked for, or null. */
function placementProblem(
  d: OrderDatum,
  value: Map<string, bigint>,
  i: Intent,
  md: MarketDatum,
  scripts: VerdictScripts,
  key: string,
  cpus: number,
): string | null {
  if (d.owner.kind !== "key" || d.owner.hash.toLowerCase() !== key) return "places an order owned by someone other than the caller";
  if (d.prevInput !== null) return "places an order that names a previous input";
  const token: AssetClass = { policy: scripts.pool.hash, name: (i.side ?? "Yes") === "Yes" ? yesName(md.marketId) : noName(md.marketId) };
  const price = i.price ?? 0n;
  const q = i.quantity;
  const ask = i.kind === "ask";
  const offer = ask ? token : md.collateral;
  const wants = ask ? md.collateral : token;
  if (!sameAssetClass(d.offer, offer) || !sameAssetClass(d.ask, wants)) return "places an order on other assets than the intent's";
  // ask: price_num / price_den collateral per token; bid: tokens per collateral unit, the inverse.
  const priceOk = ask ? d.priceNum === price * d.priceDen : d.priceNum * price === d.priceDen;
  if (!priceOk || d.priceNum <= 0n || d.priceDen <= 0n) return "places the order at another price than the intent's";
  const amount = ask ? q : q * price;
  for (const [unit, n] of value) {
    if (unit === "lovelace") continue;
    if (unit !== assetUnit(offer)) return `puts ${unit.slice(0, 16)}… in the order`;
    if (n !== amount) return `offers ${n} where the intent offers ${amount}`;
  }
  if ((value.get(assetUnit(offer)) ?? 0n) !== amount) return `offers ${value.get(assetUnit(offer)) ?? 0n} where the intent offers ${amount}`;
  const minFill = (i.minFill ?? 1n) * (ask ? 1n : price);
  if (d.minFill !== minFill) return `sets a minimum fill of ${d.minFill}, not ${minFill}`;
  const cap = i.validUntil ? Math.min(i.validUntil, md.cutoff) : md.cutoff;
  if (d.validUntil === null || d.validUntil > cap) return "lets the order be filled after the intent's expiry or the market's cutoff";
  // Exactly the intent's expiry: an earlier one leaves the caller's tokens in an order nobody can fill until it is cancelled.
  if (d.validUntil !== cap) return `lets the order expire at ${new Date(d.validUntil).toISOString()}, not at ${new Date(cap).toISOString()} as the intent says`;
  const fullest = minCoin(
    output({
      address: scripts.order.address,
      value: { [assetUnit(offer)]: amount, [assetUnit(wants)]: MAX_QUANTITY },
      datum: { type: "inline", data: orderDatumToData({ ...d, prevInput: ORDER_PREV_MAX }) },
    }),
    { coinsPerUtxoSize: cpus },
  );
  if ((value.get("lovelace") ?? 0n) > fullest) return `locks ${value.get("lovelace")} lovelace in the order, more than the ${fullest} it needs`;
  return null;
}

const fmt6 = (v: bigint) => {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const s = a.toString().padStart(7, "0");
  return `${neg ? "-" : ""}${s.slice(0, -6)}.${s.slice(-6).replace(/0{1,4}$/, "")}`;
};

/** A plain sentence of what the transaction does to the caller. */
export function describeFlows(f: CallerFlows, i: Intent, md: MarketDatum, scripts: VerdictScripts): string {
  const u = intentUnits(scripts, md, i.side ?? "Yes");
  const name = (unit: string) =>
    unit === "lovelace" ? "ADA" : unit === u.yes ? "YES" : unit === u.no ? "NO" : unit === u.C ? "collateral" : `${unit.slice(0, 12)}…`;
  const amount = (unit: string, v: bigint) => (unit === "lovelace" || unit === u.C ? fmt6(v) : v.toString());
  const paid: string[] = [];
  const got: string[] = [];
  for (const [unit, v] of Object.entries(f.net)) {
    if (v < 0n) paid.push(`${amount(unit, -v)} ${name(unit)}`);
    else got.push(`${amount(unit, v)} ${name(unit)}`);
  }
  const parts = [
    `${i.action} on market ${md.marketId.slice(0, 10)}…`,
    paid.length ? `you pay ${paid.join(", ")} (fee included)` : "you pay nothing but the fee",
    got.length ? `you receive ${got.join(", ")}` : "you receive nothing",
    `fee ${fmt6(f.fee)} ADA`,
  ];
  if (f.locked > 0n) parts.push(`${fmt6(f.locked)} ADA stays with the script outputs`);
  if (f.collateralAtStake > 0n) parts.push(`${fmt6(f.collateralAtStake)} ADA collateral at stake only if a script fails`);
  return parts.join("; ") + ".";
}

// ------------------------------------------------------------------ a build server

/** What a build server reads and builds with. */
export type IntentServer = {
  scripts: VerdictScripts;
  /** Reads of the market, its pools, its book and S_M. A host may cache these for a few seconds. */
  fetcher: IFetcher;
  /** The caller's UTxOs, read fresh: a cached answer would spend outputs the caller has already spent. */
  callerUtxos(address: string): Promise<UTxO[]>;
  /** Clock and builder; its provider gives the protocol parameters. */
  builder: TxBuilder;
  /** The deployment's reference scripts (read once by the host). */
  refs(): Promise<ScriptRefs>;
  /** The chain's time (POSIX ms). */
  now(): Promise<number>;
};

/** An unsigned transaction for an intent, and what it does. */
export type BuiltIntent = {
  /** The unsigned transaction (CBOR hex). The caller checks it, signs it and submits it. */
  tx: string;
  txHash: string;
  fee: bigint;
  /** The last moment (POSIX ms) the transaction is valid. */
  validUntil: number;
  quote: TradeQuote | null;
  /** The server's own reading of the transaction (describeFlows); the caller must not rely on it. */
  summary: string;
};

/** A read the chain provider did not answer. Its message never carries the provider's address. */
export class IntentReadError extends Error {
  constructor(what: string) {
    super(`The chain provider did not answer while reading ${what}. Try again in a minute.`);
    this.name = "IntentReadError";
  }
}

async function read<T>(what: string, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    // A refusal the host words itself (an address too crowded to read) goes through as it is.
    if (e instanceof IntentError) throw e;
    throw new IntentReadError(what);
  }
}

/**
 * Read what an intent needs, build its transaction with the caller as payer
 * (inputs from its address, change and collateral return to it), and run
 * checkIntent on the result before handing it out. Throws IntentError for an
 * intent the chain cannot serve, IntentReadError when a read fails.
 */
export async function buildIntent(s: IntentServer, i: Intent): Promise<BuiltIntent> {
  const { scripts, fetcher } = s;
  const owner = { kind: "key" as const, hash: callerKey(i.address) };
  const m = await read("the market", () => getMarket(fetcher, scripts, i.marketId));
  if (!m) throw new IntentError("There is no market with this id on chain");
  const md = m.datum;
  const trades = i.action === "buy" || i.action === "sell";
  const settles = ["buy", "sell", "mint", "burn", "redeem"].includes(i.action);
  const [pools, orders, settings, ownOrders, utxos, refs, now] = await Promise.all([
    settles ? read("the market's pools", () => listPools(fetcher, scripts, md.marketId)) : [],
    trades ? read("the order book", () => listOrders(fetcher, scripts, { marketId: md.marketId, collateral: md.collateral })) : [],
    i.action === "mint" || i.action === "buy" ? read("the market config", () => readConfig(fetcher, scripts)) : null,
    i.action === "order-cancel"
      ? read("the caller's orders", () => listOrders(fetcher, scripts, { owner, collateral: md.collateral, allowEmpty: true }))
      : [],
    read("the caller's address", () => s.callerUtxos(i.address)),
    read("the reference scripts", () => s.refs()),
    read("the chain tip", () => s.now()),
  ]);
  if (utxos.length === 0) throw new IntentError("The address holds no UTxO to pay with");
  const chain: IntentChain = {
    market: m,
    pools: pools.filter((p) => isCanonicalPool(p, md, scripts)),
    orders,
    settings: settings?.utxo,
    ownOrders,
  };
  const ctx: VerdictContext = { scripts, clock: s.builder, refs };
  const { action, quote } = intentAction(ctx, i, chain, now);
  let built;
  try {
    built = await s.builder.build(compose(action), { payer: { changeAddress: i.address, utxos } });
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    if (code === "INSUFFICIENT_FUNDS" || code === "INSUFFICIENT_COLLATERAL") {
      throw new IntentError("The address does not hold enough to pay for this transaction, its fee and its collateral");
    }
    if (code === "MISSING_PARAMETER" || code === "UTXO_NOT_FOUND") throw new IntentReadError("the protocol parameters");
    throw e;
  }
  const known = [
    ...utxos,
    m.utxo,
    ...(settings ? [settings.utxo] : []),
    ...Object.values(refs).filter((u): u is UTxO => u !== undefined),
    ...chain.pools.map((p) => p.utxo),
    ...orders.map((o) => o.utxo),
    ...ownOrders.map((o) => o.utxo),
  ];
  const r = checkIntent(built.tx, i, i.address, { scripts, market: md, utxos: known, clock: s.builder, now });
  if (!r.ok) throw new Error(`The built transaction fails its own check: ${r.reasons.join("; ")}`);
  return {
    tx: built.tx,
    txHash: built.txHash,
    fee: built.fee,
    validUntil: action.window.until!,
    quote,
    summary: r.summary,
  };
}
