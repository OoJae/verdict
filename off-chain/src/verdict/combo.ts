// Combo tickets (`combo`): a maker quotes "every leg ends on its side" at
// a fixed price, with its stake locked in full; anyone takes the whole quote with
// one signature, locking its own stake; the legs' final results decide who
// gets the pot. Anyone may submit the settlement, which pays both parties at
// their own addresses, so nobody has to claim. Each party also leaves a
// deposit of lovelace, which always goes back to it. See `combo` in
// spec/verdict.md §5.
//
// Builders are pure, like those in parts.ts: the caller passes the UTxOs and
// the chain time. `readLegs` and `listCombos` find them.

import {
  type IFetcher,
  minCoin,
  output,
  type OutputPart,
  type PartEntry,
  type PlutusScript,
  type PlutusScriptInput,
  referenceInput,
  spend,
  type UTxO,
} from "@meshsdk/core";

import {
  comboDatumToData,
  comboPaidToData,
  comboSpendToData,
  decodeComboDatum,
  plutusAddressFromBech32,
  plutusAddressToBech32,
} from "./codec.js";
import {
  type Action,
  authParts,
  type AuthSpec,
  DEFAULT_COINS_PER_UTXO_SIZE,
  DEFAULT_TTL_MS,
  lowerBound,
  upperBound,
  type VerdictContext,
} from "./parts.js";
import { assetUnit, effective, getMarket, type MarketUtxo, quantityOf } from "./readers.js";
import { comboScript, type VerdictScripts } from "./scripts.js";
import type { AssetClass, ComboDatum, ComboLeg, ComboParty, Credential, Effective, MarketDatum, OnVoid, OutRef, PlutusAddress } from "./types.js";

/** The most legs a quote may have (verdict/combo.max_legs). */
export const MAX_LEGS = 8;

/**
 * Three days: the least time, after every leg is final, that a ticket can
 * still be settled by its legs before its refund opens. The keeper settles a
 * decided ticket within a round; the window is for the keeper being down.
 */
export const DEFAULT_SETTLE_WINDOW = 3 * 86_400_000;

export interface ComboParams {
  /** Milliseconds; the instance's one parameter besides the outcome policy. */
  settleWindow: number;
}

export interface ComboScripts {
  params: ComboParams;
  script: PlutusScript;
  hash: string;
  /** Where quotes and tickets sit. */
  address: string;
  /** A UTxO carrying the script as a reference script, when one was published. */
  ref?: UTxO;
}

export type ComboUtxo = { utxo: UTxO; datum: ComboDatum };

export type LegResult = "Hit" | "Miss" | "Void" | "Unknown";

export type ComboDecision = "MakerWins" | "TakerWins" | "Refund";

/** The combo instance for this deployment's outcome policy. */
export function comboScripts(ctx: VerdictContext, params: ComboParams = { settleWindow: DEFAULT_SETTLE_WINDOW }, ref?: UTxO): ComboScripts {
  const s = comboScript(ctx.scripts.outcome.hash, params.settleWindow, ctx.scripts.params.networkId);
  return { params, script: s.script, hash: s.hash, address: s.address, ...(ref ? { ref } : {}) };
}

const src = (c: ComboScripts): PlutusScriptInput => (c.ref ? { reference: c.ref } : c.script);
const refOf = (u: UTxO): OutRef => ({ txHash: u.input.txHash, outputIndex: u.input.outputIndex });
const refText = (r: OutRef) => `${r.txHash}#${r.outputIndex}`;

/** Label of a combo's spend part (its redeemer, in failures). */
export const comboLabel = (u: UTxO) => `combo:${refText(refOf(u))}`;
/** Label of the ticket output a take of this quote pays into. */
export const ticketLabel = (u: UTxO) => `comboTicket:${refText(refOf(u))}`;
/** Label of the settlement output paying `party` of this ticket. */
export const payLabel = (u: UTxO, party: ComboParty) => `comboPay:${party}:${refText(refOf(u))}`;

// ------------------------------------------------------------------ the rule (mirrors verdict/combo)

/** CB8: a leg's result from its market's effective resolution. A timed-out market reads as Void, as the pool pays it. */
export function legResult(e: Effective, side: ComboLeg["side"]): LegResult {
  switch (e.kind) {
    case "Final":
      return e.outcome === "Void" ? "Void" : e.outcome === side ? "Hit" : "Miss";
    case "TimedOut":
      return "Void";
    case "Pending":
      return "Unknown";
  }
}

/** CB9: who the legs say gets the pot, or null while they do not say yet. A miss decides at once. */
export function decideCombo(results: LegResult[], onVoid: OnVoid): ComboDecision | null {
  if (results.length === 0) return null;
  if (results.includes("Miss")) return "MakerWins";
  if (results.includes("Unknown")) return null;
  if (results.every((r) => r === "Hit")) return "TakerWins";
  if (onVoid === "RefundAll") return "Refund";
  return results.includes("Hit") ? "TakerWins" : "Refund";
}

/** CB10: the stake each party is paid under `d`. They add up to the pot. */
export function comboShares(d: ComboDecision, makerStake: bigint, takerStake: bigint): { maker: bigint; taker: bigint } {
  switch (d) {
    case "MakerWins":
      return { maker: makerStake + takerStake, taker: 0n };
    case "TakerWins":
      return { maker: 0n, taker: makerStake + takerStake };
    case "Refund":
      return { maker: makerStake, taker: takerStake };
  }
}

/** By then every market is final or timed out, whatever its resolver and guardian do. */
export const finalBy = (md: MarketDatum): number => md.resolutionTimeout + 2 * md.challengeWindow;

/**
 * CB4: the `settle_by` values these legs allow: no earlier than a settle
 * window after the last leg is final for sure, and no later than the earliest
 * leg claim deadline (after which that market may be retired). Null when
 * the legs leave no such time.
 */
export function settleByRange(c: Pick<ComboScripts, "params">, markets: MarketDatum[]): { earliest: number; latest: number } | null {
  if (markets.length === 0) return null;
  const earliest = Math.max(...markets.map((m) => finalBy(m) + c.params.settleWindow));
  const latest = Math.min(...markets.map((m) => m.claimDeadline));
  return earliest <= latest ? { earliest, latest } : null;
}

/** From when a final leg reads as it does now (it never changes after); null while it is unknown. */
function knownFrom(md: MarketDatum): number {
  switch (md.status.kind) {
    case "Decided":
      return Number.MIN_SAFE_INTEGER;
    case "Proposed":
      return md.status.finalizeAfter;
    case "Disputed":
      return md.status.decideBy;
    case "Open":
      return md.resolutionTimeout + 1;
  }
}

export type ComboOutlook = {
  /** Each leg as a settlement at `now` would read it; Unknown for a market not given. */
  results: LegResult[];
  decision: ComboDecision | null;
  /** The earliest lower bound at which the decision holds. */
  from: number | null;
  /** The legs a settlement reads: the earliest-known miss alone, or every leg. */
  read: string[];
  /** What can be submitted now. */
  action: "quote" | "settle" | "expire" | "wait";
};

/** What the legs say about `d` at `now`, given its leg markets (by id; a missing one reads Unknown). */
export function comboOutlook(d: ComboDatum, markets: ReadonlyMap<string, MarketDatum>, now: number): ComboOutlook {
  const legs = d.legs.map((l) => {
    const md = markets.get(l.marketId.toLowerCase());
    const result = md ? legResult(effective(md.status, md.resolutionTimeout, now), l.side) : "Unknown";
    return { id: l.marketId.toLowerCase(), result, from: md && result !== "Unknown" ? knownFrom(md) : null };
  });
  const results = legs.map((l) => l.result);
  const decision = decideCombo(results, d.onVoid);
  let read: typeof legs = [];
  if (decision === "MakerWins") {
    const misses = legs.filter((l) => l.result === "Miss").sort((a, b) => a.from! - b.from!);
    read = [misses[0]!];
  } else if (decision !== null) {
    read = legs;
  }
  const from = read.length > 0 ? Math.max(...read.map((l) => l.from!)) : null;
  const action = d.taken === null ? "quote" : now > d.settleBy ? "expire" : decision !== null ? "settle" : "wait";
  return { results, decision, from, read: read.map((l) => l.id), action };
}

// ------------------------------------------------------------------ price

/** The pot: both stakes. */
export const potOf = (d: Pick<ComboDatum, "makerStake" | "takerStake">): bigint => d.makerStake + d.takerStake;

/**
 * The chance that every leg hits at which taking the quote breaks even, in
 * percent: the taker's stake over the pot. "Pays 5 to 1" is 16.67%.
 */
export function impliedChance(d: Pick<ComboDatum, "makerStake" | "takerStake">): number {
  return Number((d.takerStake * 1_000_000n) / potOf(d)) / 10_000;
}

/** "5 to 1": the maker's stake per unit of the taker's, to two decimals. */
export function ratioText(d: Pick<ComboDatum, "makerStake" | "takerStake">): string {
  const hundredths = (d.makerStake * 100n + d.takerStake / 2n) / d.takerStake;
  const whole = hundredths / 100n;
  const frac = (hundredths % 100n).toString().padStart(2, "0").replace(/0+$/, "");
  return `${whole}${frac ? "." + frac : ""} to 1`;
}

// ------------------------------------------------------------------ deposits

const cpus = (ctx: VerdictContext) => ctx.coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE;
/** The largest an out ref, an amount and a time encode to, for sizing outputs before they exist. */
const BIG_REF: OutRef = { txHash: "ff".repeat(32), outputIndex: 65_535 };
const BIG_LOVELACE = 4_294_967_295n;
/** A key address with a stake key: as long as any address a taker can give. */
const LONGEST_ADDRESS: PlutusAddress = { payment: { kind: "key", hash: "ff".repeat(28) }, stake: { kind: "key", hash: "ff".repeat(28) } };

function payOutput(ctx: VerdictContext, to: PlutusAddress, stake: AssetClass, amount: bigint, lovelace: bigint, ticket: OutRef, party: ComboParty, label?: string): OutputPart {
  return output({
    ...(label ? { label } : {}),
    address: plutusAddressToBech32(to, ctx.scripts.params.networkId),
    value: { ...(lovelace > 0n ? { lovelace } : {}), ...(amount > 0n ? { [assetUnit(stake)]: amount } : {}) },
    datum: { type: "inline", data: comboPaidToData(ticket, party) },
  });
}

/**
 * The deposit a quote needs so that every output of its life holds at least
 * the ledger's minimum: the quote itself, the ticket (two deposits), and each
 * settlement output with the whole pot. Sized with the longest taker
 * address, so any taker fits.
 */
export function comboDeposit(ctx: VerdictContext, c: Pick<ComboScripts, "address">, d: Omit<ComboDatum, "deposit" | "taken">): bigint {
  const sized: ComboDatum = { ...d, deposit: BIG_LOVELACE, taken: null };
  const min = (o: OutputPart) => minCoin(o, { coinsPerUtxoSize: cpus(ctx) });
  const unit = assetUnit(d.stake);
  const quote = min(output({ address: c.address, value: { [unit]: d.makerStake }, datum: { type: "inline", data: comboDatumToData(sized) } }));
  const ticket = min(
    output({
      address: c.address,
      value: { [unit]: potOf(d) },
      datum: { type: "inline", data: comboDatumToData({ ...sized, taken: { taker: LONGEST_ADDRESS, quote: BIG_REF } }) },
    }),
  );
  const pays = [
    min(payOutput(ctx, d.maker, d.stake, potOf(d), 0n, BIG_REF, "Maker")),
    min(payOutput(ctx, LONGEST_ADDRESS, d.stake, potOf(d), 0n, BIG_REF, "Taker")),
  ];
  return [quote, (ticket + 1n) / 2n, ...pays].reduce((a, b) => (a > b ? a : b));
}

// ------------------------------------------------------------------ readers

const valueOf = (u: UTxO) => u.output.amount.filter((a) => BigInt(a.quantity) !== 0n);

/** The value holds exactly `lovelace` and `amount` of `stake`, nothing else. */
function exactly(u: UTxO, lovelace: bigint, stake: AssetClass, amount: bigint): boolean {
  const v = valueOf(u);
  return v.length === 2 && quantityOf(u, "lovelace") === lovelace && quantityOf(u, assetUnit(stake)) === amount;
}

/**
 * A combo the SDK lists: at the address, with a datum that decodes, terms a
 * take accepts (CB1), and exactly the value its datum states: a quote the
 * deposit and the maker's stake, a ticket two deposits and the pot. Anything
 * else at the address was not made by a quote or a take as the SDK builds
 * them: a quote of another shape can never be taken, and the SDK settles no
 * ticket of another shape.
 */
export function asCombo(utxo: UTxO, c: Pick<ComboScripts, "address">): ComboUtxo | null {
  if (utxo.output.address !== c.address || !utxo.output.plutusData || utxo.output.scriptRef) return null;
  let d: ComboDatum;
  try {
    d = decodeComboDatum(utxo.output.plutusData);
  } catch {
    return null;
  }
  if (termsProblem(d) !== null) return null;
  const ok = d.taken === null ? exactly(utxo, d.deposit, d.stake, d.makerStake) : exactly(utxo, 2n * d.deposit, d.stake, potOf(d));
  return ok ? { utxo, datum: d } : null;
}

/** Every quote and ticket at the combo address, optionally only those with a leg on `marketId`. */
export async function listCombos(fetcher: IFetcher, c: Pick<ComboScripts, "address">, filter: { marketId?: string } = {}): Promise<ComboUtxo[]> {
  const out: ComboUtxo[] = [];
  for (const u of await fetcher.fetchAddressUTxOs(c.address)) {
    const combo = asCombo(u, c);
    if (!combo) continue;
    if (filter.marketId && !combo.datum.legs.some((l) => l.marketId === filter.marketId!.toLowerCase())) continue;
    out.push(combo);
  }
  return out;
}

/** One combo by its out ref; null when it is spent or not a combo the SDK lists. */
export async function readCombo(fetcher: IFetcher, c: Pick<ComboScripts, "address">, ref: OutRef): Promise<ComboUtxo | null> {
  const [u] = await fetcher.fetchUTxOs(ref.txHash, ref.outputIndex);
  return u ? asCombo(u, c) : null;
}

/** The leg markets of `d` still on chain, by market id. A retired market is missing. */
export async function readLegs(fetcher: IFetcher, scripts: VerdictScripts, d: Pick<ComboDatum, "legs">): Promise<Map<string, MarketUtxo>> {
  const found = await Promise.all(d.legs.map((l) => getMarket(fetcher, scripts, l.marketId)));
  return new Map(found.filter((m): m is MarketUtxo => m !== null).map((m) => [m.datum.marketId, m]));
}

// ------------------------------------------------------------------ checks

/** CB1, as the SDK states it; null when the terms are ones a take accepts. */
export function termsProblem(d: Pick<ComboDatum, "legs" | "stake" | "makerStake" | "takerStake" | "deposit" | "maker">): string | null {
  if (d.legs.length < 1 || d.legs.length > MAX_LEGS) return `A combo has 1 to ${MAX_LEGS} legs, not ${d.legs.length}`;
  const ids = d.legs.map((l) => l.marketId.toLowerCase());
  if (new Set(ids).size !== ids.length) return "A market appears twice among the legs";
  for (const l of d.legs) {
    if (l.side !== "Yes" && l.side !== "No") return `A leg is on Yes or No, not ${String(l.side)}`;
    if (!/^[0-9a-f]{64}$/.test(l.marketId.toLowerCase())) return `Not a market id: ${l.marketId}`;
  }
  if (!/^[0-9a-f]{56}$/.test(d.stake.policy.toLowerCase())) return "The stake must be a native asset: lovelace is the deposit, never the stake";
  if (d.makerStake <= 0n || d.takerStake <= 0n) return "Both stakes must be positive";
  if (d.deposit <= 0n) return "The deposit must be positive";
  for (const c of [d.maker.payment, d.maker.stake]) {
    if (c && !/^[0-9a-f]{56}$/.test(c.hash.toLowerCase())) return "The maker's address is malformed";
  }
  return null;
}

/**
 * CB4, as the SDK states it, for one leg's market; null when it is live,
 * still trading at `takeUntil`, and fits `settleBy`.
 */
function legProblem(c: Pick<ComboScripts, "params">, md: MarketDatum, takeUntil: number, settleBy: number): string | null {
  const id = md.marketId.slice(0, 10);
  if (md.status.kind !== "Open") return `Market ${id}… is ${md.status.kind}, no longer open`;
  if (takeUntil > md.cutoff) {
    return (
      `take_until (${new Date(takeUntil).toISOString()}) is after market ${id}…'s cutoff (${new Date(md.cutoff).toISOString()}), ` +
      "when its trading closes: a quote can be taken only while every leg's answer is still unknown"
    );
  }
  if (finalBy(md) + c.params.settleWindow > settleBy) {
    return `Market ${id}… is final for sure only at ${new Date(finalBy(md)).toISOString()}; settle_by must leave the settle window after that`;
  }
  if (settleBy > md.claimDeadline) return `settle_by is after market ${id}…'s claim deadline, when it may be retired`;
  return null;
}

function legMarkets(d: Pick<ComboDatum, "legs">, markets: readonly MarketUtxo[]): MarketUtxo[] {
  return d.legs.map((l) => {
    const m = markets.find((x) => x.datum.marketId === l.marketId.toLowerCase());
    if (!m) throw new Error(`Leg market ${l.marketId.slice(0, 10)}… was not given (or is no longer on chain)`);
    return m;
  });
}

const asAddress = (a: string | PlutusAddress): PlutusAddress => (typeof a === "string" ? plutusAddressFromBech32(a) : a);

const sameCredential = (a: Credential | null, b: Credential | null): boolean =>
  a === null || b === null ? a === b : a.kind === b.kind && a.hash.toLowerCase() === b.hash.toLowerCase();

/**
 * The parties of `d` paid at exactly `address`, stake credential included:
 * none, one, or both when a maker took its own quote. A keeper, or a Settle
 * button, uses it to act only on tickets the wallet is a party to.
 */
export function comboPartiesAt(d: Pick<ComboDatum, "maker" | "taken">, address: string | PlutusAddress): ComboParty[] {
  const a = asAddress(address);
  const at = (b: PlutusAddress) => sameCredential(a.payment, b.payment) && sameCredential(a.stake, b.stake);
  const out: ComboParty[] = [];
  if (at(d.maker)) out.push("Maker");
  if (d.taken !== null && at(d.taken.taker)) out.push("Taker");
  return out;
}

// ------------------------------------------------------------------ parts

/**
 * Post a quote: "every leg ends on its side", `makerStake` against
 * `takerStake` of `stake`. The maker wins the pot unless every leg hits.
 * Takeable until `takeUntil` (default, and latest: the earliest leg cutoff);
 * decided by the legs until `settleBy` (default: the latest the legs allow,
 * the earliest leg claim deadline). Locks the deposit and the maker's stake.
 */
export function quoteComboParts(
  ctx: VerdictContext,
  c: ComboScripts,
  p: {
    maker: string | PlutusAddress;
    legs: { market: MarketUtxo | MarketDatum; side: ComboLeg["side"] }[];
    onVoid?: OnVoid;
    stake: AssetClass;
    makerStake: bigint;
    takerStake: bigint;
    takeUntil?: number;
    settleBy?: number;
    deposit?: bigint;
    now: number;
    /** Lets a script be the maker: only its own withdrawal can cancel the quote. */
    allowScriptMaker?: boolean;
    label?: string;
  },
): Action & { datum: ComboDatum; deposit: bigint } {
  const maker = asAddress(p.maker);
  if (maker.payment.kind === "script" && !p.allowScriptMaker) {
    throw new Error("The maker is a script: pass allowScriptMaker once you know its withdrawal can cancel the quote");
  }
  const mds = p.legs.map((l) => ("datum" in l.market ? l.market.datum : l.market));
  const legs: ComboLeg[] = p.legs.map((l, i) => ({ marketId: mds[i]!.marketId.toLowerCase(), side: l.side }));
  const stake = { policy: p.stake.policy.toLowerCase(), name: p.stake.name.toLowerCase() };
  const terms = { maker, legs, stake, makerStake: p.makerStake, takerStake: p.takerStake, deposit: p.deposit ?? 1n };
  const problem = termsProblem(terms);
  if (problem) throw new Error(problem);
  const range = settleByRange(c, mds);
  if (!range) throw new Error("These legs leave no time to settle: the last one is final for sure only after another may be retired");
  const settleBy = p.settleBy ?? range.latest;
  const takeUntil = p.takeUntil ?? Math.min(...mds.map((m) => m.cutoff));
  if (takeUntil <= p.now) throw new Error(`The quote would stop being takeable at ${new Date(takeUntil).toISOString()}, which has passed`);
  // These also keep take_until before settle_by: a leg's cutoff comes before its resolution timeout, and settle_by after it.
  for (const md of mds) {
    const why = legProblem(c, md, takeUntil, settleBy);
    if (why) throw new Error(why);
  }
  const base = { maker, legs, onVoid: p.onVoid ?? "RefundAll", stake, makerStake: p.makerStake, takerStake: p.takerStake, takeUntil, settleBy } as const;
  const needed = comboDeposit(ctx, c, base);
  const deposit = p.deposit ?? needed;
  if (deposit < needed) throw new Error(`The deposit must be at least ${needed} lovelace, so every output of the ticket's life holds the ledger's minimum`);
  const datum: ComboDatum = { ...base, deposit, taken: null };
  return {
    datum,
    deposit,
    window: {},
    parts: [
      output({
        label: p.label ?? "comboQuote",
        address: c.address,
        value: { lovelace: deposit, [assetUnit(stake)]: p.makerStake },
        datum: { type: "inline", data: comboDatumToData(datum) },
      }),
    ],
  };
}

/**
 * Take a whole quote (CB1-CB5): spend it into a ticket that adds the taker's
 * deposit and stake, reading every leg market by reference. `taker` is where
 * the taker's payouts go. Refuses a quote whose legs are no longer open or no
 * longer fit its `settle_by`, whose `take_until` is after a leg's cutoff,
 * after its `take_until`, or whose deposit would not cover a settlement
 * output.
 */
export function takeComboParts(
  ctx: VerdictContext,
  c: ComboScripts,
  p: { quote: ComboUtxo; markets: readonly MarketUtxo[]; taker: string | PlutusAddress; now: number; ttlMs?: number },
): Action & { ticket: ComboDatum } {
  const u = p.quote.utxo;
  const d = p.quote.datum;
  if (u.output.address !== c.address) throw new Error(`${comboLabel(u)} is not at this deployment's combo address`);
  if (d.taken !== null) throw new Error("That combo was taken already");
  if (!asCombo(u, c)) throw new Error(`${comboLabel(u)} does not hold exactly what its datum states, so it can never be taken`);
  if (p.now > d.takeUntil) throw new Error(`The quote stopped being takeable at ${new Date(d.takeUntil).toISOString()}`);
  const markets = legMarkets(d, p.markets);
  for (const m of markets) {
    const why = legProblem(c, m.datum, d.takeUntil, d.settleBy);
    if (why) throw new Error(why);
  }
  const taker = asAddress(p.taker);
  const needed = comboDeposit(ctx, c, d);
  if (d.deposit < needed) throw new Error(`The quote's deposit (${d.deposit} lovelace) is below the ${needed} its settlement outputs need`);
  const ticket: ComboDatum = { ...d, taken: { taker, quote: refOf(u) } };
  const label = ticketLabel(u);
  return {
    ticket,
    window: { until: upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS, d.takeUntil) },
    parts: [
      spend.plutus({
        utxo: u,
        script: src(c),
        redeemer: { data: (tx) => comboSpendToData({ kind: "Take", outIx: tx.output(label), taker }) },
        datum: "inline",
        label: comboLabel(u),
      }),
      ...markets.map((m) => referenceInput({ utxo: m.utxo })),
      output({
        label,
        address: c.address,
        value: { lovelace: 2n * d.deposit, [assetUnit(d.stake)]: potOf(d) },
        datum: { type: "inline", data: comboDatumToData(ticket) },
      }),
    ],
  };
}

/** The maker's key, as the AuthSpec Cancel needs (key makers). */
export function makerAuth(d: ComboDatum): AuthSpec {
  if (d.maker.payment.kind !== "key") throw new Error("The maker is a script: authorize it with AuthSpec 'parts'");
  return { kind: "key", keyHash: d.maker.payment.hash };
}

/** Cancel (CB6): the maker takes back quotes nobody took, into the payer's change. */
export function cancelComboParts(ctx: VerdictContext, c: ComboScripts, p: { quotes: ComboUtxo | ComboUtxo[]; auth?: AuthSpec }): Action {
  const quotes = [p.quotes].flat();
  if (quotes.length === 0) throw new Error("Nothing to cancel");
  const keys = new Set<string>();
  const auth: PartEntry[] = [];
  for (const q of quotes) {
    if (q.datum.taken !== null) throw new Error(`${comboLabel(q.utxo)} was taken: only its settlement or refund can spend it`);
    if (p.auth) continue;
    const a = makerAuth(q.datum) as { kind: "key"; keyHash: string };
    if (!keys.has(a.keyHash)) auth.push(authParts(ctx, a));
    keys.add(a.keyHash);
  }
  if (p.auth) auth.push(authParts(ctx, p.auth));
  return {
    window: {},
    parts: [
      ...quotes.map((q) =>
        spend.plutus({ utxo: q.utxo, script: src(c), redeemer: { data: comboSpendToData({ kind: "Cancel" }) }, datum: "inline", label: comboLabel(q.utxo) }),
      ),
      ...auth,
    ],
  };
}

/**
 * The two settlement outputs of a ticket, each with its deposit and share.
 * When a deposit is below the ledger's minimum for its output, the SDK
 * refuses unless `topUp` is set, in which case the payer adds the
 * difference. Anyone can pay a ticket-shaped output to the address without
 * a take; without this rule a settler would pay for one with a deposit too
 * small for its payouts. A quote built by `quoteComboParts` never needs it,
 * as long as the ledger's coins per UTxO byte do not rise.
 */
export function comboPayouts(ctx: VerdictContext, t: ComboUtxo, shares: { maker: bigint; taker: bigint }, topUp = false): OutputPart[] {
  const d = t.datum;
  if (d.taken === null) throw new Error("That is a quote nobody took: it has no payouts");
  const ticket = refOf(t.utxo);
  const pay = (party: ComboParty, to: PlutusAddress, amount: bigint) => {
    const draft = payOutput(ctx, to, d.stake, amount, d.deposit, ticket, party, payLabel(t.utxo, party));
    const min = minCoin(draft, { coinsPerUtxoSize: cpus(ctx) });
    if (min <= d.deposit) return draft;
    if (!topUp) {
      throw new Error(
        `${comboLabel(t.utxo)}: its deposit (${d.deposit} lovelace) is below the ${min} a payout needs; the SDK does not pay the difference ` +
          "(a party settling its own ticket can pass topUp)",
      );
    }
    return payOutput(ctx, to, d.stake, amount, min, ticket, party, payLabel(t.utxo, party));
  };
  return [pay("Maker", d.maker, shares.maker), pay("Taker", d.taken.taker, shares.taker)];
}

function checkTicket(c: ComboScripts, t: ComboUtxo): void {
  if (t.utxo.output.address !== c.address) throw new Error(`${comboLabel(t.utxo)} is not at this deployment's combo address`);
  if (t.datum.taken === null) throw new Error("That is a quote nobody took: only its maker can spend it (cancel)");
  if (!asCombo(t.utxo, c)) throw new Error(`${comboLabel(t.utxo)} does not hold exactly two deposits and the pot; the SDK settles no such ticket`);
}

/**
 * Settle a ticket the legs decide (CB7-CB10). Anyone may submit it; both
 * parties are paid at their own addresses. Reads only the legs the decision
 * needs: the earliest-known miss alone, or every leg.
 */
export function settleComboParts(
  ctx: VerdictContext,
  c: ComboScripts,
  p: {
    ticket: ComboUtxo;
    markets: readonly MarketUtxo[];
    now: number;
    ttlMs?: number;
    /** Pay up to the ledger's minimum where a deposit falls short (see comboPayouts); for a party settling its own ticket. */
    topUp?: boolean;
  },
): Action & { decision: ComboDecision; shares: { maker: bigint; taker: bigint } } {
  checkTicket(c, p.ticket);
  const d = p.ticket.datum;
  if (p.now > d.settleBy) throw new Error(`The legs decide this ticket only until ${new Date(d.settleBy).toISOString()}; now both stakes go back (expire)`);
  const byId = new Map(p.markets.map((m) => [m.datum.marketId, m]));
  const o = comboOutlook(d, new Map([...byId].map(([k, m]) => [k, m.datum])), p.now);
  if (o.decision === null) throw new Error("The legs do not decide this ticket yet");
  const shares = comboShares(o.decision, d.makerStake, d.takerStake);
  const [makerOut, takerOut] = comboPayouts(ctx, p.ticket, shares, p.topUp === true);
  const labels = { maker: payLabel(p.ticket.utxo, "Maker"), taker: payLabel(p.ticket.utxo, "Taker") };
  return {
    decision: o.decision,
    shares,
    window: { from: lowerBound(p.now, o.from!), until: upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS, d.settleBy) },
    parts: [
      spend.plutus({
        utxo: p.ticket.utxo,
        script: src(c),
        redeemer: { data: (tx) => comboSpendToData({ kind: "Settle", makerIx: tx.output(labels.maker), takerIx: tx.output(labels.taker) }) },
        datum: "inline",
        label: comboLabel(p.ticket.utxo),
      }),
      ...o.read.map((id) => referenceInput({ utxo: byId.get(id)!.utxo })),
      makerOut,
      takerOut,
    ],
  };
}

/** Expire (CB11): after `settle_by`, anyone returns both stakes and deposits. Reads no market. */
export function expireComboParts(ctx: VerdictContext, c: ComboScripts, p: { ticket: ComboUtxo; now: number; ttlMs?: number; topUp?: boolean }): Action {
  checkTicket(c, p.ticket);
  const d = p.ticket.datum;
  const [makerOut, takerOut] = comboPayouts(ctx, p.ticket, comboShares("Refund", d.makerStake, d.takerStake), p.topUp === true);
  const labels = { maker: payLabel(p.ticket.utxo, "Maker"), taker: payLabel(p.ticket.utxo, "Taker") };
  return {
    window: { from: lowerBound(p.now, d.settleBy + 1), until: upperBound(ctx, p.now, p.ttlMs ?? DEFAULT_TTL_MS) },
    parts: [
      spend.plutus({
        utxo: p.ticket.utxo,
        script: src(c),
        redeemer: { data: (tx) => comboSpendToData({ kind: "Expire", makerIx: tx.output(labels.maker), takerIx: tx.output(labels.taker) }) },
        datum: "inline",
        label: comboLabel(p.ticket.utxo),
      }),
      makerOut,
      takerOut,
    ],
  };
}
