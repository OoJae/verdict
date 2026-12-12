// Checks the CLI makes before it builds a transaction, so that a common
// mistake is told in the market's own terms: its deadlines, its roles, and
// amounts in tUSD and ADA, with what to do next. Without them the same
// mistakes surface as a validity-bound error, a script failure or a coin
// selection shortfall in base units and hex asset ids.

import { type Role, ROLES, type VerdictRuntime } from "./deploy-node.js";
import { loadAttestorRecord } from "./attestor-node.js";
import {
  type AssetClass,
  assetLabel,
  assetUnit,
  effective,
  isWada,
  listMarkets,
  listOrders,
  type MarketDatum,
  phaseOf,
  positionsOf,
  quantityOf,
  redeemLowerBound,
  sameAssetClass,
  tusdClass,
} from "./verdict/index.js";

const fmtTime = (ms: number) => new Date(ms).toISOString();

/** Base units of a 6-decimal asset (tUSD, ADA) as "2.01". */
export function fmtUnits(n: bigint): string {
  const neg = n < 0n;
  const a = neg ? -n : n;
  const frac = (a % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${a / 1_000_000n}${frac ? "." + frac : ""}`;
}

const short = (id: string) => `${id.slice(0, 16)}…`;

const ID_HINT = "a market id is 64 hex characters; just markets lists them";

/**
 * A market id typed by hand, as the full id: 64 hex characters, or the
 * start of one id, at least 8 characters long (the keepers print 16).
 * `ids` lists the ids to match a start against (default: the live markets).
 */
export async function marketIdOf(rt: VerdictRuntime, typed: string, ids?: () => Promise<string[]>): Promise<string> {
  const id = typed.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(id)) throw new Error(`${typed} is not a market id: ${ID_HINT}`);
  if (id.length === 64) return id;
  if (id.length > 64) {
    const beacon = id.length === 120 && id.startsWith(rt.scripts.outcome.hash) ? " (this is the beacon's unit: the market id is its last 64)" : "";
    throw new Error(`${typed} has ${id.length} characters: ${ID_HINT}${beacon}`);
  }
  if (id.length < 8) throw new Error(`${typed} is too short: give a market id, or its start, 8 characters or more (${ID_HINT})`);
  const all = ids ? await ids() : (await listMarkets(rt.provider, rt.scripts)).map((m) => m.datum.marketId);
  const hits = [...new Set(all.filter((m) => m.startsWith(id)))];
  if (hits.length === 1) return hits[0]!;
  if (hits.length === 0) throw new Error(`No market on ${rt.network} has an id starting ${id} (${ID_HINT})`);
  throw new Error(`${id} starts ${hits.length} market ids: give more of it`);
}

/** Where a market stands and what comes next, by its own deadlines. */
export function whereItStands(md: MarketDatum, now: number): string {
  const st = md.status;
  switch (phaseOf(md, now)) {
    case "Trading":
      return `Trading is open until ${fmtTime(md.cutoff)}; the resolver can propose from ${fmtTime(md.resolveAfter)} until ${fmtTime(md.resolutionTimeout)}.`;
    case "Closed":
      return (
        `Trading closed at ${fmtTime(md.cutoff)}; the resolver can propose until ${fmtTime(md.resolutionTimeout)}. ` +
        "With no proposal by then the market times out, and each token redeems for half the unit."
      );
    case "Challenge":
      return st.kind === "Proposed"
        ? `${st.outcome} is proposed; it is final after ${fmtTime(st.finalizeAfter)} unless it is vetoed or disputed before then.`
        : "A result is proposed.";
    case "Dispute":
      return st.kind === "Disputed"
        ? `The proposed ${st.proposed} is disputed; the guardian decides by ${fmtTime(st.decideBy)}, or else the market resolves Void.`
        : "The proposal is disputed.";
    case "Final": {
      const e = effective(st, md.resolutionTimeout, now);
      const outcome = e.kind === "Final" ? e.outcome : "final";
      return `The result is final (${outcome}); holders redeem until ${fmtTime(md.claimDeadline)}.`;
    }
    case "TimedOut":
      return `No result was proposed by ${fmtTime(md.resolutionTimeout)}: the market timed out, and each token redeems for half the unit until ${fmtTime(md.claimDeadline)}.`;
    case "Expired":
      return `The claim deadline ${fmtTime(md.claimDeadline)} has passed: anyone may sweep what is left (market-sweep), then the creator may retire the market (market-retire).`;
  }
}

export type Step = "mint" | "trade" | "burn" | "propose" | "redeem" | "sweep" | "retire" | "veto" | "arbitrate";

/** Why `step` cannot be taken on the market now, with what comes next; null when it can. */
export function outOfPhase(step: Step, md: MarketDatum, now: number): string | null {
  const st = md.status;
  const id = short(md.marketId);
  const where = whereItStands(md, now);
  switch (step) {
    case "mint":
    case "trade":
      if (st.kind === "Open" && now < md.cutoff) return null;
      return (
        `Trading on ${id} closed at ${fmtTime(md.cutoff)}: ${step === "mint" ? "no more sets can be minted" : "the books are closed"}. ${where}` +
        (now <= md.claimDeadline ? " Complete sets can still be burned (market-burn) until the claim deadline." : "")
      );
    case "burn":
      return now < md.claimDeadline ? null : `Sets of ${id} can no longer be burned for collateral. ${where}`;
    case "propose":
      if (st.kind !== "Open") return `${id} has a proposal already. ${where}`;
      if (now < md.resolveAfter) return `Too early to propose on ${id}. ${where}`;
      if (now >= md.resolutionTimeout) return `Too late to propose on ${id}: its resolution window closed at ${fmtTime(md.resolutionTimeout)}. ${where}`;
      return null;
    case "redeem": {
      if (now > md.claimDeadline) return `Positions of ${id} can no longer be redeemed. ${where}`;
      const from = redeemLowerBound(md);
      if (from === null || now >= from) return null;
      const when =
        st.kind === "Open"
          ? `Redeem once a proposed result is final, or from ${fmtTime(from)} as Void if no one proposes.`
          : st.kind === "Proposed"
            ? `Redeem from ${fmtTime(from)}, if it is not vetoed or disputed before then.`
            : `Redeem once the guardian decides, or from ${fmtTime(from)} as Void if it does not.`;
      return `The result of ${id} is not final yet. ${where} ${when}`;
    }
    case "sweep":
    case "retire":
      if (now > md.claimDeadline) return null;
      return `${step === "sweep" ? "Sweep" : "Retire"} ${id} after its claim deadline, ${fmtTime(md.claimDeadline)}; holders can redeem until then. ${where}`;
    case "veto":
      return st.kind === "Proposed" && now < st.finalizeAfter ? null : `Nothing to veto on ${id}. ${where}`;
    case "arbitrate":
      return st.kind === "Disputed" && now < st.decideBy ? null : `Nothing to decide on ${id}. ${where}`;
  }
}

/** Throw `outOfPhase`'s reason, if there is one. */
export function refuseOutOfPhase(step: Step, md: MarketDatum, now: number): void {
  const why = outOfPhase(step, md, now);
  if (why !== null) throw new Error(why);
}

/** The roles of this mnemonic whose payment key is `hash`. */
export function rolesWithKey(rt: VerdictRuntime, hash: string): Role[] {
  return ROLES.filter((r) => rt.wallets[r].pkh === hash);
}

/** Refuse `who` for a command only the market's resolver key can sign, naming the role that can. */
export function checkResolverKey(rt: VerdictRuntime, md: MarketDatum, who: Role): void {
  const r = md.resolver;
  if (r.kind !== "single" || r.credential.kind !== "key") {
    const attestor = loadAttestorRecord(rt.network)?.hash.toLowerCase();
    const how =
      r.kind === "perOutcome"
        ? "the DAO: its polls propose (dao-poll, dao-vote, dao-advance)"
        : r.credential.hash.toLowerCase() === attestor
          ? "the attestor group: propose with attest-propose or attestor-run"
          : "a script, not a key";
    throw new Error(`The resolver of ${short(md.marketId)} is ${how}.`);
  }
  if (r.credential.hash === rt.wallets[who].pkh) return;
  const match = rolesWithKey(rt, r.credential.hash)[0];
  throw new Error(
    `${who} is not the resolver of ${short(md.marketId)}: ` +
      (match ? `its resolver key is ${match}'s, so pass --as ${match}.` : "its resolver key is no role of this mnemonic, so only that key's holder can propose."),
  );
}

/** Refuse `who` for a command only the market's creator key can sign, naming the role that can. */
export function checkCreatorKey(rt: VerdictRuntime, md: MarketDatum, who: Role): void {
  const pay = md.creator.payment;
  if (pay.kind !== "key") throw new Error(`The creator of ${short(md.marketId)} is a script: the CLI cannot sign for it.`);
  if (pay.hash === rt.wallets[who].pkh) return;
  const match = rolesWithKey(rt, pay.hash)[0];
  throw new Error(
    `${who} is not the creator of ${short(md.marketId)}: ` +
      (match ? `its creator key is ${match}'s, so pass --as ${match}.` : "its creator key is no role of this mnemonic, so only that key's holder can retire it."),
  );
}

/** What `who` would run to get `missing` more tUSD; "" for other collateral. */
function faucetHint(rt: VerdictRuntime, who: Role, c: AssetClass, missing: bigint): string {
  if (!sameAssetClass(c, tusdClass(rt.scripts))) return "";
  const whole = ((missing + 999_999n) / 1_000_000n) * 1_000_000n;
  const max = BigInt(rt.record.params.tusdMaxPerTx);
  const amount = whole > max ? max : whole;
  return ` Mint test tUSD with: just faucet ${amount} --to ${who}${whole > max ? ` (at most ${fmtUnits(max)} tUSD per transaction: run it more than once)` : ""}`;
}

/** `who`'s wallet balance of `unit`. */
async function balance(rt: VerdictRuntime, who: Role, unit: string): Promise<bigint> {
  return (await rt.wallets[who].wallet.getUtxos()).reduce((s, u) => s + quantityOf(u, unit), 0n);
}

/** Refuse when `who` holds less than `need` of the collateral `c`, for `what` ("minting 1 set"). */
export async function needCollateral(rt: VerdictRuntime, who: Role, c: AssetClass, need: bigint, what: string): Promise<void> {
  // On a wADA market the commands wrap the role's ADA in the same transaction (WR1), so it is ADA that must cover it.
  if (isWada(c)) {
    const ada = await balance(rt, who, "lovelace");
    if (ada >= need) return;
    throw new Error(`${who} has ${fmtUnits(ada)} ADA; ${what} needs ${fmtUnits(need)} ADA, wrapped to wADA in the same transaction, plus the fee.`);
  }
  const have = await balance(rt, who, assetUnit(c));
  if (have >= need) return;
  const label = assetLabel(c);
  throw new Error(`${who} has ${fmtUnits(have)} ${label}; ${what} needs ${fmtUnits(need)} ${label}.${faucetHint(rt, who, c, need - have)}`);
}

/** How many of a market's YES or NO `who` has in its open orders. */
async function inOrders(rt: VerdictRuntime, who: Role, md: MarketDatum, side: "Yes" | "No"): Promise<bigint> {
  if (!rt.scripts.order) return 0n;
  const orders = await listOrders(rt.provider, rt.scripts, { marketId: md.marketId, collateral: md.collateral, owner: { kind: "key", hash: rt.wallets[who].pkh } });
  return orders.filter((o) => o.book?.side === side && o.book.kind === "ask").reduce((s, o) => s + o.offered, 0n);
}

/**
 * Refuse when `who` holds fewer than `qty` free YES or NO (`side`), or
 * complete sets ("sets"), of the market, for `what` ("selling 2"). Tokens in
 * the role's open asks are named, since order-cancel returns them.
 */
export async function needPositions(rt: VerdictRuntime, who: Role, md: MarketDatum, side: "Yes" | "No" | "sets", qty: bigint, what: string): Promise<void> {
  const p = positionsOf(await rt.wallets[who].wallet.getUtxos(), rt.scripts, md.marketId);
  const have = side === "sets" ? (p.yes < p.no ? p.yes : p.no) : side === "Yes" ? p.yes : p.no;
  if (have >= qty) return;
  const id = short(md.marketId);
  const held = side === "sets" ? `${have} complete set(s) of ${id} (${p.yes} YES, ${p.no} NO)` : `${have} free ${side.toUpperCase()} of ${id}`;
  const locked = side === "sets" ? 0n : await inOrders(rt, who, md, side);
  const note = locked > 0n ? ` ${locked} more are in its open asks: order-cancel returns them (just orders ${md.marketId} lists them).` : "";
  throw new Error(`${who} holds ${held}; ${what} needs ${qty}.${note}`);
}

/** A unit as people read it: ADA, the collateral's name, or YES/NO of a market. */
function unitText(rt: VerdictRuntime, unit: string): { label: string; amount: (n: bigint) => string } {
  if (unit === "lovelace") return { label: "ADA", amount: fmtUnits };
  if (unit.startsWith(rt.scripts.pool.hash)) {
    // A position token: pool policy, then its side byte (01 YES, 00 NO), then the market id's leading 31 bytes.
    const name = unit.slice(rt.scripts.pool.hash.length);
    return { label: `${name.startsWith("01") ? "YES" : "NO"} of ${name.slice(2, 18)}…`, amount: (n) => n.toString() };
  }
  const c = { policy: unit.slice(0, 56), name: unit.slice(56) };
  return { label: assetLabel(c), amount: fmtUnits };
}

/**
 * A coin selection shortfall (Mesh's INSUFFICIENT_FUNDS) as `who`'s balance
 * against what the transaction needs, in ADA, tUSD or tokens, with where to
 * get more; any other error as it is.
 */
export function plainShortfall(rt: VerdictRuntime, who: Role, e: unknown): unknown {
  const err = e as { code?: unknown; details?: { unit?: unknown; required?: unknown; available?: unknown } } | null;
  const d = err?.details;
  if (err?.code !== "INSUFFICIENT_FUNDS" || !d || typeof d.unit !== "string" || typeof d.required !== "bigint" || typeof d.available !== "bigint") return e;
  const { label, amount } = unitText(rt, d.unit);
  const hint =
    d.unit === "lovelace"
      ? ` Send ${who} test ADA (${rt.wallets[who].address}), from the deployer or a testnet faucet.`
      : d.unit.startsWith(rt.scripts.pool.hash)
        ? " Mint sets with market-mint, or cancel an order holding them (order-cancel)."
        : faucetHint(rt, who, { policy: d.unit.slice(0, 56), name: d.unit.slice(56) }, d.required - d.available);
  return new Error(`${who} has ${amount(d.available)} ${label}; this transaction needs ${amount(d.required)} ${label}, fees and deposits included.${hint}`, { cause: e });
}

/** `rt` whose send states a shortfall as `plainShortfall` does; it calls `rt.send` at each send, so a test's spy on it still sees every call. */
export function withPlainShortfalls(rt: VerdictRuntime): VerdictRuntime {
  return {
    ...rt,
    send: async (payer, actions, signers) => {
      try {
        return await rt.send(payer, actions, signers);
      } catch (e) {
        throw plainShortfall(rt, payer, e);
      }
    },
  };
}
