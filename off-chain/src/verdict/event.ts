// Range events (`event`): one question split into N outcomes, ranges of a
// price or a list of options, priced as one market and settled from linked
// Verdict markets. One unit of collateral mints one token of each outcome; a
// complete set burns back for the unit until the claim deadline; the winning
// outcome pays the unit; a Void event pays a floor of 1/N of the unit per
// token. The event has no resolver of its own: each linked market keeps its
// resolver, challenge window, guardian and timeout, and the event reads their
// results (ER1-ER5). See `event` in spec/verdict.md §5.
//
// Browser-safe. The arithmetic mirrors on-chain/lib/verdict/events.ak, so a
// quote never disagrees with what the vault accepts.

import {
  type Data,
  type IFetcher,
  mConStr,
  mConStr0,
  mConStr1,
  minCoin,
  mint,
  output,
  type OutputPart,
  type PartEntry,
  type PlutusScript,
  type PlutusScriptInput,
  referenceInput,
  spend,
  type UTxO,
} from "@meshsdk/core";
import { nftNameFromRef } from "@contracts-library/meshjs";
import { blake2b } from "@noble/hashes/blake2.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

import {
  assetClassToData,
  DecodeError,
  decodeAssetClass,
  decodePlutusAddress,
  outRefToData,
  plutusAddressFromBech32,
  plutusAddressToBech32,
  plutusAddressToData,
  type PlutusJson,
  plutusJson,
  sameAssetClass,
  tagToData,
} from "./codec.js";
import {
  type Action,
  DEFAULT_COINS_PER_UTXO_SIZE,
  DEFAULT_TTL_MS,
  lowerBound,
  redeemLowerBound,
  upperBound,
  type VerdictContext,
} from "./parts.js";
import type { QuestionDoc } from "./question.js";
import {
  collateralUnit,
  effective,
  fee,
  getMarket,
  MAX_CREATOR_SHARE_BPS,
  type MarketUtxo,
  quantityOf,
  sweepSplit,
} from "./readers.js";
import { SOURCES, VOID_RULE } from "./resolution.js";
import { eventScript, type VerdictScripts } from "./scripts.js";
import type { AssetClass, Effective, MarketDatum, MarketSettingsDatum, OutRef, PlutusAddress } from "./types.js";

// ------------------------------------------------------------------ types

/** How the linked markets map to outcomes (`events.EventKind`). */
export type EventKind = "Ranges" | "Options";

/** The vault's inline datum (`events.EventDatum`): an event's immutable terms. */
export type EventDatum = {
  eventId: string;
  questionHash: string;
  kind: EventKind;
  /** Linked market ids, in order: N - 1 ascending thresholds (Ranges), or N options. */
  markets: string[];
  collateral: AssetClass;
  unit: bigint;
  cutoff: number;
  claimDeadline: number;
  mintFeeBps: number;
  creatorShareBps: number;
  feeAddress: PlutusAddress;
  creator: PlutusAddress;
};

export type EventMint = { kind: "CreateEvent"; seed: OutRef; outIx: number } | { kind: "Positions"; eventId: string };

export type EventSpend = { kind: "EventAccount"; outIx: number } | { kind: "EventSweep" };

/** The event's result (`events.EventResult`). */
export type EventResult = { kind: "Winner"; outcome: number } | { kind: "Void" } | { kind: "Pending" };

/** `events.max_outcomes`. */
export const MAX_OUTCOMES = 8;
/** `events.event_domain`: prefixed to the seed's hash, so an event id is never a market id. */
export const EVENT_DOMAIN = "verdict/event";

// ------------------------------------------------------------------ data

const KIND_INDEX: Record<EventKind, number> = { Ranges: 0, Options: 1 };
const KINDS: EventKind[] = ["Ranges", "Options"];

export function eventDatumToData(d: EventDatum): Data {
  return mConStr0([
    d.eventId,
    d.questionHash,
    mConStr(KIND_INDEX[d.kind], []),
    d.markets,
    assetClassToData(d.collateral),
    d.unit,
    d.cutoff,
    d.claimDeadline,
    d.mintFeeBps,
    d.creatorShareBps,
    plutusAddressToData(d.feeAddress),
    plutusAddressToData(d.creator),
  ]);
}

export function eventMintToData(r: EventMint): Data {
  return r.kind === "CreateEvent" ? mConStr0([outRefToData(r.seed), r.outIx]) : mConStr1([r.eventId]);
}

export function eventSpendToData(r: EventSpend): Data {
  return r.kind === "EventAccount" ? mConStr0([r.outIx]) : mConStr1([]);
}

export function decodeEventDatum(v: PlutusJson | string): EventDatum {
  const { toJson, constr, int, num, bytes, list } = plutusJson;
  const what = "EventDatum";
  const { index, fields: f } = constr(toJson(v), what, 12);
  if (index !== 0) throw new DecodeError(what);
  const kind = KINDS[constr(f[2]!, "EventKind", 0).index];
  if (kind === undefined) throw new DecodeError("EventKind");
  return {
    eventId: bytes(f[0]!, "event_id"),
    questionHash: bytes(f[1]!, "question_hash"),
    kind,
    markets: list(f[3]!, "markets").map((m) => bytes(m, "markets")),
    collateral: decodeAssetClass(f[4]!),
    unit: int(f[5]!, "unit"),
    cutoff: num(f[6]!, "cutoff"),
    claimDeadline: num(f[7]!, "claim_deadline"),
    mintFeeBps: num(f[8]!, "mint_fee_bps"),
    creatorShareBps: num(f[9]!, "creator_share_bps"),
    feeAddress: decodePlutusAddress(f[10]!, "fee_address"),
    creator: decodePlutusAddress(f[11]!, "creator"),
  };
}

// ------------------------------------------------------------------ script

export type EventScripts = {
  script: PlutusScript;
  /** The policy of beacons and positions, and the vault address's script hash. */
  hash: string;
  address: string;
  /** A UTxO carrying the script as a reference script, when one was published. */
  ref?: UTxO;
};

/** The deployment's `event` script; `ref` is its reference-script UTxO, if published. */
export function eventScripts(ctx: VerdictContext, ref?: UTxO): EventScripts {
  const s = eventScript(ctx.scripts.outcome.hash, ctx.scripts.sm.hash, ctx.scripts.params.networkId);
  return { script: s.script, hash: s.hash, address: s.address, ...(ref ? { ref } : {}) };
}

const src = (ev: EventScripts): PlutusScriptInput => (ev.ref ? { reference: ev.ref } : ev.script);

/** Publish the event script as a reference script at `address` (the deployment's `reference_vault`, where it stays for good). */
export function publishEventRefParts(ev: Pick<EventScripts, "script">, address: string): Action {
  return { window: {}, parts: [output({ label: "ref:event", address, value: {}, scriptRef: ev.script })] };
}

// ------------------------------------------------------------------ kernel

/** `events.event_id_of`: blake2b-256 of the domain and the seed's market-style name. */
export function eventIdOf(seed: OutRef): string {
  const name = nftNameFromRef({ txHash: seed.txHash, outputIndex: seed.outputIndex });
  return bytesToHex(blake2b(concatBytes(utf8ToBytes(EVENT_DOMAIN), hexToBytes(name)), { dkLen: 32 }));
}

/** N, the number of outcomes (`events.outcome_count`). */
export function outcomeCount(d: Pick<EventDatum, "kind" | "markets">): number {
  return d.kind === "Ranges" ? d.markets.length + 1 : d.markets.length;
}

/** `events.outcome_name`: byte k, then the leading 30 bytes of the event id (31 bytes). */
export function outcomeName(eventId: string, k: number): string {
  if (!Number.isInteger(k) || k < 0 || k > 255) throw new Error(`No outcome ${k}`);
  return k.toString(16).padStart(2, "0") + eventId.toLowerCase().slice(0, 60);
}

/** The position names of an event, in outcome order. */
export function outcomeNames(eventId: string, n: number): string[] {
  return Array.from({ length: n }, (_, k) => outcomeName(eventId, k));
}

const isYes = (e: Effective) => e.kind === "Final" && e.outcome === "Yes";

/** `events.result_of`: the event's result from its linked markets' effective resolutions, in order (ER2-ER5). */
export function eventResult(kind: EventKind, linked: Effective[]): EventResult {
  if (linked.some((e) => e.kind === "Pending")) return { kind: "Pending" };
  if (linked.some((e) => e.kind === "TimedOut" || (e.kind === "Final" && e.outcome === "Void"))) return { kind: "Void" };
  const yes = linked.map(isYes);
  if (kind === "Ranges") {
    const k = yes.findIndex((b) => !b);
    const lead = k === -1 ? yes.length : k;
    return yes.slice(lead).every((b) => !b) ? { kind: "Winner", outcome: lead } : { kind: "Void" };
  }
  const hits = yes.flatMap((b, i) => (b ? [i] : []));
  return hits.length === 1 ? { kind: "Winner", outcome: hits[0]! } : { kind: "Void" };
}

/**
 * `events.payout`: collateral owed for burning `burnt` (per outcome, each at
 * least 0) under `r`; null while not payable. Complete sets pay `unit` each
 * whatever the result; otherwise the winner pays `unit` per token and Void
 * pays the floor of the total over N.
 */
export function eventPayout(r: EventResult, unit: bigint, burnt: bigint[]): bigint | null {
  if (burnt.length === 0) return null;
  if (burnt.every((b) => b === burnt[0])) return burnt[0]! * unit;
  switch (r.kind) {
    case "Winner":
      return r.outcome < burnt.length ? burnt[r.outcome]! * unit : null;
    case "Void":
      return (burnt.reduce((s, b) => s + b, 0n) * unit) / BigInt(burnt.length);
    case "Pending":
      return null;
  }
}

/** Collateral a mint of `k` sets deposits: `k·unit` plus the fee, rounded up (EK4). */
export function quoteEventMint(d: Pick<EventDatum, "unit" | "mintFeeBps">, k: bigint): { deposit: bigint; fee: bigint } {
  const f = fee(k, d.unit, d.mintFeeBps);
  return { deposit: k * d.unit + f, fee: f };
}

/** The linked markets' datums, in the event's order. Throws when one is missing or out of place. */
function inOrder(d: EventDatum, markets: readonly MarketUtxo[]): MarketDatum[] {
  return d.markets.map((id) => {
    const m = markets.find((x) => x.datum.marketId === id);
    if (!m) throw new Error(`Linked market ${id} is missing (retired, or not read)`);
    return m.datum;
  });
}

/** The lower bound a redeem needs for every linked market to be final; null when none is needed. */
export function eventRedeemLowerBound(markets: readonly MarketDatum[]): number | null {
  const bounds = markets.map(redeemLowerBound).filter((b): b is number => b !== null);
  return bounds.length === 0 ? null : Math.max(...bounds);
}

/** The result a transaction with lower bound `lo` sees. */
export function eventResultAt(d: EventDatum, markets: readonly MarketUtxo[], lo: number | null): EventResult {
  return eventResult(d.kind, inOrder(d, markets).map((md) => effective(md.status, md.resolutionTimeout, lo)));
}

export type EventPhase = "Trading" | "Closed" | "Final" | "Expired";

/** Where an event stands at `now`: minting until the cutoff, then waiting, then final, then past its claim deadline. */
export function eventPhaseOf(d: EventDatum, markets: readonly MarketUtxo[], now: number): EventPhase {
  if (now > d.claimDeadline) return "Expired";
  if (eventResultAt(d, markets, now).kind !== "Pending") return "Final";
  return now <= d.cutoff ? "Trading" : "Closed";
}

// ------------------------------------------------------------------ questions

const DECIMALS = 12;

function scaled(t: string): bigint {
  const m = /^([0-9]+)(?:\.([0-9]{1,12}))?$/.exec(t);
  if (!m) throw new Error(`Not a threshold: ${t} (a decimal with at most ${DECIMALS} places)`);
  return BigInt(m[1]!) * 10n ** BigInt(DECIMALS) + BigInt((m[2] ?? "").padEnd(DECIMALS, "0"));
}

/** Thresholds of a Ranges event must be decimals that strictly ascend. */
export function checkThresholds(thresholds: readonly string[]): void {
  if (thresholds.length < 1 || thresholds.length > MAX_OUTCOMES - 1) {
    throw new Error(`A range event takes 1 to ${MAX_OUTCOMES - 1} thresholds, got ${thresholds.length}`);
  }
  const v = thresholds.map(scaled);
  for (let i = 1; i < v.length; i++) {
    if (v[i]! <= v[i - 1]!) throw new Error(`Thresholds must ascend: ${thresholds[i - 1]} then ${thresholds[i]}`);
  }
}

/** The outcomes of a Ranges event, by threshold: below the lowest, between each pair, at or above the highest. */
export function rangeLabels(thresholds: readonly string[], unit = ""): string[] {
  checkThresholds(thresholds);
  const u = unit ? ` ${unit}` : "";
  return [
    `below ${thresholds[0]}${u}`,
    ...thresholds.slice(1).map((t, i) => `${thresholds[i]} to below ${t}${u}`),
    `${thresholds.at(-1)}${u} or above`,
  ];
}

/**
 * The question of an ADA/USD range event at `observeAt` (POSIX ms, on a
 * minute). Its linked markets are the ADA/USD threshold questions at the
 * same minute (`adaUsdQuestion(t, observeAt)` for each threshold, ascending).
 */
export function adaUsdRangeQuestion(thresholds: readonly string[], observeAt: number): QuestionDoc {
  const when = new Date(observeAt).toISOString().replace(":00.000Z", " UTC").replace("T", " ");
  const labels = rangeLabels(thresholds, "USD");
  return {
    title: `Where will ADA/USD be at ${when}?`,
    description:
      `One of ${labels.length} ranges wins: ${labels.map((l, i) => `(${i}) ${l}`).join("; ")}. ` +
      `It settles from the linked ADA/USD threshold markets at ${when}, one per threshold, ascending: ` +
      `range k wins when the k lowest thresholds resolve Yes and the rest No. Any other pattern, or a linked market ` +
      `that is Void or times out, makes the event Void, and every token then pays the unit divided by ${labels.length}, rounded down.`,
    sources: SOURCES,
    voidRule: VOID_RULE,
  };
}

// ------------------------------------------------------------------ readers

export type EventUtxo = { utxo: UTxO; datum: EventDatum; collateral: bigint; lovelace: bigint };

/** A vault is genuine when it sits at the event address and holds its own beacon: only CreateEvent makes one. */
function asEvent(utxo: UTxO, ev: Pick<EventScripts, "address" | "hash">): EventUtxo | null {
  if (utxo.output.address !== ev.address || !utxo.output.plutusData) return null;
  let datum: EventDatum;
  try {
    datum = decodeEventDatum(utxo.output.plutusData);
  } catch {
    return null;
  }
  if (quantityOf(utxo, ev.hash + datum.eventId) !== 1n) return null;
  return { utxo, datum, collateral: quantityOf(utxo, collateralUnit(datum.collateral)), lovelace: quantityOf(utxo, "lovelace") };
}

/** Every live event (its vault holds its beacon). */
export async function listEvents(fetcher: IFetcher, ev: Pick<EventScripts, "address" | "hash">): Promise<EventUtxo[]> {
  return (await fetcher.fetchAddressUTxOs(ev.address)).map((u) => asEvent(u, ev)).filter((e): e is EventUtxo => e !== null);
}

export async function getEvent(fetcher: IFetcher, ev: Pick<EventScripts, "address" | "hash">, eventId: string): Promise<EventUtxo | null> {
  const id = eventId.toLowerCase();
  for (const u of await fetcher.fetchAddressUTxOs(ev.address, ev.hash + id)) {
    const e = asEvent(u, ev);
    if (e && e.datum.eventId === id) return e;
  }
  return null;
}

/** The event's linked markets, in its order. Throws when one has been retired. */
export async function linkedMarkets(fetcher: IFetcher, scripts: VerdictScripts, d: EventDatum): Promise<MarketUtxo[]> {
  const out: MarketUtxo[] = [];
  for (const id of d.markets) {
    const m = await getMarket(fetcher, scripts, id);
    if (!m) throw new Error(`Linked market ${id} is not on chain`);
    out.push(m);
  }
  return out;
}

/** Positions of each outcome held across `utxos`. */
export function eventPositionsOf(utxos: readonly UTxO[], ev: Pick<EventScripts, "hash">, d: Pick<EventDatum, "eventId" | "kind" | "markets">): bigint[] {
  return outcomeNames(d.eventId, outcomeCount(d)).map((name) => utxos.reduce((s, u) => s + quantityOf(u, ev.hash + name), 0n));
}

// ------------------------------------------------------------------ parts

const VAULT_IN = "eventVault";
const VAULT_OUT = "eventVaultOut";

/** The largest quantity a token can have: a vault sized for it never needs more lovelace as collateral grows. */
const MAX_QUANTITY = 2n ** 63n - 1n;

/** Lovelace locked with a new vault: at least this, and at least the vault's minimum at any collateral. */
export const DEFAULT_EVENT_LOVELACE = 3_000_000n;

const cpus = (ctx: VerdictContext) => ctx.coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE;

function vaultOutput(ev: EventScripts, d: EventDatum, collateral: bigint, lovelace?: bigint): OutputPart {
  return output({
    label: VAULT_OUT,
    address: ev.address,
    value: {
      ...(lovelace !== undefined ? { lovelace } : {}),
      [ev.hash + d.eventId]: 1n,
      ...(collateral > 0n ? { [collateralUnit(d.collateral)]: collateral } : {}),
    },
    datum: { type: "inline", data: eventDatumToData(d) },
  });
}

/** The continuation keeps the vault's lovelace (EV4), topped up only when the new output needs more. */
function continuation(ctx: VerdictContext, ev: EventScripts, e: EventUtxo, collateral: bigint): { part: OutputPart; added: bigint } {
  const min = minCoin(vaultOutput(ev, e.datum, collateral), { coinsPerUtxoSize: cpus(ctx) });
  const lovelace = e.lovelace >= min ? e.lovelace : min;
  return { part: vaultOutput(ev, e.datum, collateral, lovelace), added: lovelace - e.lovelace };
}

function spendVault(ev: EventScripts, e: EventUtxo, mode: "account" | "sweep"): PartEntry {
  return spend.plutus({
    utxo: e.utxo,
    script: src(ev),
    redeemer: {
      data:
        mode === "sweep"
          ? eventSpendToData({ kind: "EventSweep" })
          : (tx) => eventSpendToData({ kind: "EventAccount", outIx: tx.output(VAULT_OUT) }),
    },
    datum: "inline",
    label: VAULT_IN,
  });
}

/** One mint part for every name under the event policy (one redeemer per policy). */
function eventMint(ev: EventScripts, eventId: string, assets: Record<string, bigint>): PartEntry {
  const nonZero = Object.fromEntries(Object.entries(assets).filter(([, q]) => q !== 0n));
  if (Object.keys(nonZero).length === 0) return false;
  return mint.plutus({ script: src(ev), redeemer: { data: eventMintToData({ kind: "Positions", eventId }) }, assets: nonZero, label: "eventPositions" });
}

function byOutcome(d: EventDatum, amounts: readonly bigint[]): Record<string, bigint> {
  const names = outcomeNames(d.eventId, outcomeCount(d));
  if (amounts.length !== names.length) throw new Error(`The event has ${names.length} outcomes, got ${amounts.length} amounts`);
  return Object.fromEntries(names.map((n, k) => [n, amounts[k]!]));
}

export type EventTerms = {
  kind: EventKind;
  /** The linked markets, in order: ascending thresholds (Ranges), or the options. */
  markets: MarketUtxo[];
  questionHash: string;
  collateral: AssetClass;
  unit: bigint;
  /** Bech32 address, or its Plutus form. */
  creator: string | PlutusAddress;
  /** Default: the earliest `resolve_after` among the linked markets. */
  cutoff?: number;
  /** Default: the earliest claim deadline among the linked markets. */
  claimDeadline?: number;
  /** For Ranges, the thresholds the markets ask about, checked to ascend. */
  thresholds?: string[];
};

/**
 * CreateEvent (EC1-EC11): spend `seed`, mint the beacon, lock the vault with
 * the event's terms, pay the tagged creation fee, and read S_M and every
 * linked market by reference. Refuses what the chain would refuse, plus
 * thresholds that do not ascend.
 */
export function createEventParts(
  ctx: VerdictContext,
  ev: EventScripts,
  p: { seed: UTxO; settings: { utxo: UTxO; datum: MarketSettingsDatum }; terms: EventTerms; now: number; ttlMs?: number; vaultLovelace?: bigint },
): Action & { eventId: string; datum: EventDatum } {
  const cfg = p.settings.datum.current;
  const t = p.terms;
  if (cfg.paused) throw new Error("The protocol is paused: no new events");
  if (!cfg.allowedCollateral.some((c) => sameAssetClass(c, t.collateral))) throw new Error("Collateral is not in the allowed list");
  const ids = t.markets.map((m) => m.datum.marketId);
  const n = outcomeCount({ kind: t.kind, markets: ids });
  if (n < 2 || n > MAX_OUTCOMES) throw new Error(`An event has 2 to ${MAX_OUTCOMES} outcomes; these markets give ${n}`);
  if (new Set(ids).size !== ids.length) throw new Error("A market is linked twice");
  if (t.unit < cfg.minUnit || t.unit < BigInt(n)) throw new Error(`unit must be at least ${cfg.minUnit} and at least ${n}`);
  if (t.thresholds !== undefined) {
    if (t.kind !== "Ranges") throw new Error("Only a Ranges event has thresholds");
    checkThresholds(t.thresholds);
    if (t.thresholds.length !== ids.length) throw new Error(`${t.thresholds.length} thresholds for ${ids.length} markets`);
  }
  for (const m of t.markets) {
    if (m.datum.status.kind !== "Open") throw new Error(`Linked market ${m.datum.marketId} is not Open`);
  }
  const cutoff = t.cutoff ?? Math.min(...t.markets.map((m) => m.datum.resolveAfter));
  const claimDeadline = t.claimDeadline ?? Math.min(...t.markets.map((m) => m.datum.claimDeadline));
  for (const { datum: md } of t.markets) {
    if (cutoff > md.resolveAfter) throw new Error(`The cutoff is after market ${md.marketId} can take a proposal`);
    if (claimDeadline > md.claimDeadline) throw new Error(`The claim deadline is after market ${md.marketId}'s own`);
    if (claimDeadline < md.resolutionTimeout + 2 * md.challengeWindow + cfg.minClaimWindow) {
      throw new Error(`The claim deadline leaves less than the claim window after market ${md.marketId} can be final`);
    }
  }
  const until = upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS, cutoff - cfg.minTradingWindow);
  const creator = typeof t.creator === "string" ? plutusAddressFromBech32(t.creator) : t.creator;
  if (creator.payment.kind === "script" && creator.payment.hash === ev.hash) throw new Error("The creator may not be the event script");

  const eventId = eventIdOf(p.seed.input);
  const datum: EventDatum = {
    eventId,
    questionHash: t.questionHash.toLowerCase(),
    kind: t.kind,
    markets: ids,
    collateral: t.collateral,
    unit: t.unit,
    cutoff,
    claimDeadline,
    mintFeeBps: cfg.mintFeeBps,
    creatorShareBps: cfg.creatorShareBps,
    feeAddress: cfg.feeAddress,
    creator,
  };
  const atMax = minCoin(vaultOutput(ev, datum, MAX_QUANTITY), { coinsPerUtxoSize: cpus(ctx) });
  const lovelace = [p.vaultLovelace ?? DEFAULT_EVENT_LOVELACE, atMax].reduce((a, b) => (a > b ? a : b));
  const seed = { txHash: p.seed.input.txHash, outputIndex: p.seed.input.outputIndex };
  return {
    eventId,
    datum,
    window: { until },
    parts: [
      spend.pubKey({ utxo: p.seed, label: "seed" }),
      mint.plutus({
        script: src(ev),
        redeemer: { data: (tx) => eventMintToData({ kind: "CreateEvent", seed, outIx: tx.output(VAULT_OUT) }) },
        assets: { [eventId]: 1n },
        label: "eventBeacon",
      }),
      output({
        label: VAULT_OUT,
        address: ev.address,
        value: { lovelace, [ev.hash + eventId]: 1n },
        datum: { type: "inline", data: eventDatumToData(datum) },
      }),
      cfg.creationFeeLovelace > 0n &&
        output({
          label: "creationFee",
          address: plutusAddressToBech32(cfg.feeAddress, ctx.scripts.params.networkId),
          value: { lovelace: cfg.creationFeeLovelace },
          datum: { type: "inline", data: tagToData({ kind: "CreationFee", marketId: eventId }) },
        }),
      referenceInput({ utxo: p.settings.utxo, label: "settings" }),
      ...t.markets.map((m) => referenceInput({ utxo: m.utxo, label: "linkedMarket" })),
    ],
  };
}

/**
 * Mint `k` complete sets (EK4): one of each outcome per unit, for `k·unit`
 * plus the fee into the vault. Reads S_M; valid until the cutoff.
 * `lovelaceAdded`: lovelace the vault needed beyond what it held.
 */
export function eventMintParts(
  ctx: VerdictContext,
  ev: EventScripts,
  p: { event: EventUtxo; settings: UTxO; k: bigint; now: number; ttlMs?: number },
): Action & { deposit: bigint; lovelaceAdded: bigint } {
  const d = p.event.datum;
  if (p.k <= 0n) throw new Error("k must be positive");
  const until = upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS, Math.min(d.cutoff, d.claimDeadline));
  const { deposit } = quoteEventMint(d, p.k);
  const next = continuation(ctx, ev, p.event, p.event.collateral + deposit);
  return {
    deposit,
    lovelaceAdded: next.added,
    window: { until },
    parts: [
      referenceInput({ utxo: p.settings, label: "settings" }),
      spendVault(ev, p.event, "account"),
      eventMint(ev, d.eventId, byOutcome(d, Array.from({ length: outcomeCount(d) }, () => p.k))),
      next.part,
    ],
  };
}

/** Burn `k` complete sets (EK6) for `k·unit`, at any time up to the claim deadline. Reads no market and no Settings. */
export function eventBurnParts(
  ctx: VerdictContext,
  ev: EventScripts,
  p: { event: EventUtxo; k: bigint; now: number; ttlMs?: number },
): Action & { payout: bigint } {
  const d = p.event.datum;
  if (p.k <= 0n) throw new Error("k must be positive");
  const payout = p.k * d.unit;
  if (payout > p.event.collateral) throw new Error(`The vault holds ${p.event.collateral}, short of the ${payout} owed`);
  const until = upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS, d.claimDeadline);
  return {
    payout,
    window: { until },
    parts: [
      spendVault(ev, p.event, "account"),
      eventMint(ev, d.eventId, byOutcome(d, Array.from({ length: outcomeCount(d) }, () => -p.k))),
      continuation(ctx, ev, p.event, p.event.collateral - payout).part,
    ],
  };
}

/**
 * Thrown by eventRedeemParts when the event has no result yet, so unpaired
 * positions must wait (EK8). `finalFrom`: when every linked market is final
 * unless a proposal is vetoed or disputed before then; null when that is not known.
 */
export class EventPendingError extends Error {
  constructor(readonly finalFrom: number | null) {
    super(
      finalFrom === null
        ? "The event is not final yet: unpaired positions wait for every linked market"
        : `Not valid yet: the event is not final before ${new Date(finalFrom).toISOString()}; unpaired positions wait for every linked market`,
    );
    this.name = "EventPendingError";
  }
}

/**
 * Redeem (EK7): burn `burn[k]` of each outcome k once every linked market is
 * final, and take what the result pays. Equal amounts are complete sets
 * (EK6), which need no market (`result` is then null). The linked markets
 * are read by reference, with a lower bound from which each is final.
 */
export function eventRedeemParts(
  ctx: VerdictContext,
  ev: EventScripts,
  p: { event: EventUtxo; markets: MarketUtxo[]; burn: bigint[]; now: number; ttlMs?: number },
): Action & { payout: bigint; result: EventResult | null } {
  const d = p.event.datum;
  const amounts = byOutcome(d, p.burn);
  if (p.burn.some((b) => b < 0n) || p.burn.every((b) => b === 0n)) throw new Error("Burn a positive amount of some outcome");
  if (p.burn.every((b) => b === p.burn[0])) {
    const sets = eventBurnParts(ctx, ev, { event: p.event, k: p.burn[0]!, now: p.now, ttlMs: p.ttlMs });
    return { ...sets, result: null };
  }
  const mds = inOrder(d, p.markets);
  const min = eventRedeemLowerBound(mds);
  if (min !== null && min > p.now) throw new EventPendingError(min);
  const from = lowerBound(p.now, min ?? undefined);
  const result = eventResult(d.kind, mds.map((md) => effective(md.status, md.resolutionTimeout, from)));
  const payout = eventPayout(result, d.unit, p.burn);
  if (payout === null) throw new EventPendingError(null);
  if (payout > p.event.collateral) throw new Error(`The vault holds ${p.event.collateral}, short of the ${payout} owed`);
  const until = upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS, d.claimDeadline);
  return {
    payout,
    result,
    window: { from, until },
    parts: [
      ...p.markets.filter((m) => d.markets.includes(m.datum.marketId)).map((m) => referenceInput({ utxo: m.utxo, label: "linkedMarket" })),
      spendVault(ev, p.event, "account"),
      eventMint(ev, d.eventId, Object.fromEntries(Object.entries(amounts).map(([k, q]) => [k, -q]))),
      continuation(ctx, ev, p.event, p.event.collateral - payout).part,
    ],
  };
}

/** Pure burn (EM1): destroy positions without the vault, at any time. Pays nothing. */
export function eventPureBurnParts(ev: EventScripts, p: { eventId: string; burn: Record<number, bigint> }): Action {
  const assets: Record<string, bigint> = {};
  for (const [k, q] of Object.entries(p.burn)) {
    if (q < 0n) throw new Error("Burn amounts are positive");
    if (q > 0n) assets[outcomeName(p.eventId, Number(k))] = -q;
  }
  if (Object.keys(assets).length === 0) throw new Error("Burn a positive amount");
  return { window: {}, parts: [eventMint(ev, p.eventId.toLowerCase(), assets)] };
}

/**
 * EventSweep (ES1-ES3): after the claim deadline, burn the beacon, split the
 * vault's collateral by the event's snapshot into tagged protocol and
 * creator outputs, and give the vault's lovelace back to the creator.
 * Anyone may sweep. `burn`: the sweeper's own positions to destroy too.
 */
export function eventSweepParts(
  ctx: VerdictContext,
  ev: EventScripts,
  p: { event: EventUtxo; now: number; burn?: bigint[] },
): Action & { protocol: bigint; creator: bigint } {
  const d = p.event.datum;
  if (!Number.isInteger(d.creatorShareBps) || d.creatorShareBps < 0 || d.creatorShareBps > MAX_CREATOR_SHARE_BPS) {
    throw new Error(`Refusing to sweep: creator share ${d.creatorShareBps} bps is outside 0..${MAX_CREATOR_SHARE_BPS}`);
  }
  const from = lowerBound(p.now, d.claimDeadline + 1);
  const { protocol, creator } = sweepSplit(p.event.collateral, d.creatorShareBps);
  const unit = collateralUnit(d.collateral);
  const net = ctx.scripts.params.networkId;
  const burns = p.burn ? byOutcome(d, p.burn.map((b) => -b)) : {};
  return {
    protocol,
    creator,
    window: { from },
    parts: [
      spendVault(ev, p.event, "sweep"),
      eventMint(ev, d.eventId, { ...burns, [d.eventId]: -1n }),
      protocol > 0n &&
        output({
          label: "sweepProtocol",
          address: plutusAddressToBech32(d.feeAddress, net),
          value: { [unit]: protocol },
          datum: { type: "inline", data: tagToData({ kind: "SweepTag", marketId: d.eventId, role: "Protocol" }) },
        }),
      output({
        label: "sweepCreator",
        address: plutusAddressToBech32(d.creator, net),
        value: { lovelace: p.event.lovelace, ...(creator > 0n ? { [unit]: creator } : {}) },
        datum: { type: "inline", data: tagToData({ kind: "SweepTag", marketId: d.eventId, role: "Creator" }) },
      }),
    ],
  };
}
