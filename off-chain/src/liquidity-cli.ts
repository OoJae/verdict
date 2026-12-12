// CLI commands for curves, wrapped ADA and collect orders (spec §5: curve,
// wrapped_ada, "Collect orders" under order). runVerdictCommand hands these
// commands here with its parsed arguments and runtime. `buy` and `sell`
// route through curves on their own (src/verdict-cli.ts), and every market
// command on a wADA market wraps or unwraps ADA in the same transaction.
//
// Curves: one UTxO of YES and NO that quotes both sides at every size.
//   curves [marketId]                      every curve (of one market): reserves, prices, fee, owner
//   curve-open <id> <sets> [--price 0.5] [--fee 30] [--replace <txHash#ix>]   (default --as mm) open a
//                                          curve from `sets` complete sets with YES at --price of the unit
//                                          (minting what the maker lacks in the same transaction); --replace
//                                          closes that curve of the maker's in the same transaction (re-price)
//   curve-close <txHash#ix>                the owner takes a curve back
//
// Wrapped ADA: wADA, one per lovelace, for markets priced in ADA.
//   wrap <ada> [--as role]                 lock ADA at the vault and mint as much wADA
//   unwrap <ada> [--as role]               burn wADA and take as much ADA back
//   vault                                  the vault's ADA, which backs every wADA
//
// Collect orders: winnings that a keeper collects for the holder.
//   collect-order <id> yes|no [qty] [--tip 100]   (default --as alice) ask for 0.99 of the unit (a 1% tip),
//                                          valid until the claim deadline; qty defaults to all held
//   collect-run [--dry-run] [--every 1m] [--min-profit n]   (default --as mm) fill every collect order of a
//                                          final market whose payout beats its price, and redeem

import { type Role, type VerdictRuntime } from "./deploy-node.js";
import { collectRound } from "./keepers/collect.js";
import { safeErrorText } from "./node.js";
import {
  type Action,
  assetLabel,
  closeCurveParts,
  collectOrderParts,
  collectPrice,
  curvePrice,
  type CurveUtxo,
  DEFAULT_COLLECT_TIP_BPS,
  getMarket,
  inAda,
  isCanonicalPool,
  isWada,
  listCurves,
  listMarkets,
  listPools,
  listVault,
  type MarketUtxo,
  MAX_CURVE_FEE_BPS,
  mintSetParts,
  openCurveParts,
  openingReserves,
  positionsOf,
  quoteMint,
  readConfig,
  type Side,
  unwrapParts,
  upperBound,
  vaultMinimum,
  vaultTotal,
  wrapParts,
} from "./verdict/index.js";

export const LIQUIDITY_COMMANDS = ["curves", "curve-open", "curve-close", "wrap", "unwrap", "vault", "collect-order", "collect-run"] as const;

/** The liquidity commands that only read. */
export const LIQUIDITY_READ_ONLY = ["curves", "vault"];

type Flags = Record<string, string | true>;

export type LiquidityHelpers = {
  parseDuration(s: string): number;
  roleOf(s: string | true | undefined, fallback: Role): Role;
  parseOutRef(s: string): { txHash: string; outputIndex: number };
  fmtPrice(v: bigint | { num: bigint; den: bigint }): string;
};

const fmtTime = (ms: number) => new Date(ms).toISOString();
const ada = (lovelace: bigint) => `${(Number(lovelace) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 })} ADA`;
const refText = (u: { input: { txHash: string; outputIndex: number } }) => `${u.input.txHash}#${u.input.outputIndex}`;

/** A whole or decimal number of ADA as lovelace. */
export function parseAdaAmount(s: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(s.trim());
  if (!m) throw new Error(`Not an ADA amount: ${s} (e.g. 10 or 2.5)`);
  const v = BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
  if (v <= 0n) throw new Error("The amount must be positive");
  return v;
}

/** "--price 0.6": YES's share of the unit, as basis points within 1..9999. */
export function parseShare(s: string): number {
  const m = /^0?\.(\d{1,4})$/.exec(s.trim());
  const bps = m ? Number(m[1]!.padEnd(4, "0")) : NaN;
  if (!(bps >= 1 && bps <= 9_999)) throw new Error(`--price is YES's share of the unit, above 0 and below 1, at most 4 decimals (e.g. 0.6); got ${s}`);
  return bps;
}

function sideOf(s: string | undefined): Side {
  switch ((s ?? "").toLowerCase()) {
    case "yes":
      return "Yes";
    case "no":
      return "No";
    default:
      throw new Error("The side must be yes or no");
  }
}

function wholeNumber(s: string | undefined, what: string, min = 1n): bigint {
  if (s === undefined || !/^\d+$/.test(s) || BigInt(s) < min) throw new Error(`${what} must be a whole number of at least ${min}`);
  return BigInt(s);
}

/** Resolve a market id or a unique prefix of one. */
async function marketOf(rt: VerdictRuntime, id: string): Promise<MarketUtxo> {
  if (!/^[0-9a-f]{64}$/.test(id)) {
    const hits = (await listMarkets(rt.provider, rt.scripts)).filter((m) => m.datum.marketId.startsWith(id.toLowerCase()));
    if (hits.length !== 1) throw new Error(hits.length === 0 ? `No market starting ${id}` : `${id} matches ${hits.length} markets`);
    return hits[0]!;
  }
  const m = await getMarket(rt.provider, rt.scripts, id);
  if (!m) throw new Error(`No market ${id} on ${rt.network}`);
  return m;
}

/** Who a credential is, as a role of this runtime when it is one. */
function ownerText(rt: VerdictRuntime, c: CurveUtxo): string {
  const o = c.datum.owner;
  const role = o.kind === "key" ? (Object.keys(rt.wallets) as Role[]).find((r) => rt.wallets[r].pkh === o.hash) : undefined;
  return role ?? `${o.kind}:${o.hash.slice(0, 12)}…`;
}

function expiring(rt: VerdictRuntime, a: Action, now: number, ttlMs: number): Action {
  const until = upperBound(rt.ctx, now, ttlMs);
  return { ...a, window: { ...a.window, until: a.window.until === undefined ? until : Math.min(a.window.until, until) } };
}

export async function runLiquidityCommand(rt: VerdictRuntime, command: string, args: string[], flags: Flags, h: LiquidityHelpers): Promise<void> {
  const as = (fallback: Role) => h.roleOf(flags.as, fallback);
  const ttlMs = typeof flags.ttl === "string" ? h.parseDuration(flags.ttl) : 120_000;
  const tx = (label: string, hash: string) => console.log(`${label}\n  tx: ${hash}`);

  switch (command) {
    case "curves": {
      const m = args[0] ? await marketOf(rt, args[0]) : undefined;
      const curves = await listCurves(rt.provider, rt.scripts, { marketId: m?.datum.marketId });
      if (curves.length === 0) console.log(m ? `No curves on ${m.datum.marketId}.` : `No curves on ${rt.network}.`);
      for (const c of curves) {
        const share = (side: Side) => h.fmtPrice({ num: curvePrice(c, side).num * 1_000_000n, den: curvePrice(c, side).den });
        console.log(`${c.datum.marketId}  YES ${share("Yes")} / NO ${share("No")} of the unit; fee ${c.datum.feeBps / 100}%`);
        console.log(`  ${c.yes} YES + ${c.no} NO, ${ada(c.lovelace)}; owner ${ownerText(rt, c)}; ${refText(c.utxo)}`);
      }
      return;
    }

    case "curve-open": {
      const usage = "curve-open <marketId> <sets> [--price 0.5] [--fee 30] [--replace <txHash#ix>] [--as role]";
      if (args.length < 2) throw new Error(`usage: ${usage}`);
      const who = as("mm");
      const m = await marketOf(rt, args[0]!);
      const md = m.datum;
      const sets = wholeNumber(args[1], "The number of sets");
      const priceBps = typeof flags.price === "string" ? parseShare(flags.price) : 5_000;
      const feeBps = typeof flags.fee === "string" ? Number(wholeNumber(flags.fee, "--fee", 0n)) : 30;
      if (feeBps > MAX_CURVE_FEE_BPS) throw new Error(`--fee is in basis points, at most ${MAX_CURVE_FEE_BPS} (10%)`);
      const { yes, no } = openingReserves(sets, priceBps);
      const now = await rt.now();
      const owner = { kind: "key" as const, hash: rt.wallets[who].pkh };
      const actions: Action[] = [];
      let freed = { yes: 0n, no: 0n };
      if (typeof flags.replace === "string") {
        const ref = h.parseOutRef(flags.replace);
        const old = (await listCurves(rt.provider, rt.scripts, { marketId: md.marketId, owner })).find(
          (c) => c.utxo.input.txHash === ref.txHash && c.utxo.input.outputIndex === ref.outputIndex,
        );
        if (!old) throw new Error(`${flags.replace} is not a curve of ${who} on ${md.marketId}`);
        actions.push(closeCurveParts(rt.ctx, { curves: old }));
        freed = { yes: old.yes, no: old.no };
      }
      const held = positionsOf(await rt.wallets[who].wallet.getUtxos(), rt.scripts, md.marketId);
      const short = [yes - held.yes - freed.yes, no - held.no - freed.no, 0n].reduce((a, b) => (b > a ? b : a));
      if (short > 0n) {
        const settings = await readConfig(rt.provider, rt.scripts);
        if (!settings) throw new Error("S_M is not on chain");
        const pools = (await listPools(rt.provider, rt.scripts, md.marketId)).filter((p) => isCanonicalPool(p, md, rt.scripts));
        actions.push(mintSetParts(rt.ctx, { market: m, settings: settings.utxo, pools, k: short, now, ttlMs }));
        // On a wADA market the sets are paid in ADA, wrapped in the same transaction.
        if (isWada(md.collateral)) {
          const vault = await listVault(rt.provider, rt.scripts.params.networkId);
          actions.push(...inAda(rt.ctx, md.collateral, { pay: quoteMint(md, short).deposit, vault }));
        }
      }
      const open = openCurveParts(rt.ctx, { owner, market: md, yes, no, feeBps, now });
      actions.push(expiring(rt, open, now, ttlMs));
      const built = await rt.send(who, actions);
      const ix = built.outputs.findIndex((o) => o.label === "curve");
      tx(`Opened a curve on ${md.marketId} as ${who}${short > 0n ? ` (minted ${short} set(s))` : ""}: curve ${built.txHash}#${ix}.`, built.txHash);
      console.log(`  ${yes} YES + ${no} NO; YES at ${priceBps / 10_000} of the unit, NO at ${(10_000 - priceBps) / 10_000}; fee ${feeBps / 100}%; ${ada(open.lovelace)} locked`);
      console.log(`  trading stops at the cutoff, ${fmtTime(md.cutoff)}; close it with curve-close ${built.txHash}#${ix}`);
      return;
    }

    case "curve-close": {
      if (!args[0]) throw new Error("usage: curve-close <txHash#ix> [--as role]");
      const who = as("mm");
      const ref = h.parseOutRef(args[0]);
      const owner = { kind: "key" as const, hash: rt.wallets[who].pkh };
      const c = (await listCurves(rt.provider, rt.scripts, { owner })).find((x) => x.utxo.input.txHash === ref.txHash && x.utxo.input.outputIndex === ref.outputIndex);
      if (!c) throw new Error(`${args[0]} is not an open curve of ${who} on ${rt.network}`);
      const built = await rt.send(who, expiring(rt, closeCurveParts(rt.ctx, { curves: c }), await rt.now(), ttlMs));
      tx(`Closed ${args[0]} as ${who}: ${c.yes} YES, ${c.no} NO and ${ada(c.lovelace)} returned.`, built.txHash);
      return;
    }

    case "wrap":
    case "unwrap": {
      if (!args[0]) throw new Error(`usage: ${command} <ada> [--as role]`);
      const who = as("alice");
      const amount = parseAdaAmount(args[0]);
      const vault = await listVault(rt.provider, rt.scripts.params.networkId);
      const now = await rt.now();
      const action = command === "wrap" ? wrapParts(rt.ctx, { amount, vault }) : unwrapParts(rt.ctx, { amount, vault });
      const built = await rt.send(who, expiring(rt, action, now, ttlMs));
      tx(`${command === "wrap" ? "Wrapped" : "Unwrapped"} ${ada(amount)} as ${who}.`, built.txHash);
      return;
    }

    case "vault": {
      const vault = await listVault(rt.provider, rt.scripts.params.networkId);
      console.log(`The vault holds ${ada(vaultTotal(vault))} in ${vault.length} UTxO(s); each output keeps at least ${ada(vaultMinimum(rt.ctx))}.`);
      for (const v of vault) console.log(`  ${ada(v.lovelace).padEnd(18)} ${refText(v.utxo)}`);
      return;
    }

    case "collect-order": {
      const usage = "collect-order <marketId> yes|no [qty] [--tip 100] [--as role]";
      if (args.length < 2) throw new Error(`usage: ${usage}`);
      const who = as("alice");
      const m = await marketOf(rt, args[0]!);
      const md = m.datum;
      const side = sideOf(args[1]);
      const held = positionsOf(await rt.wallets[who].wallet.getUtxos(), rt.scripts, md.marketId);
      const have = side === "Yes" ? held.yes : held.no;
      const qty = args[2] === undefined ? have : wholeNumber(args[2], "The quantity");
      if (qty <= 0n || qty > have) throw new Error(`${who} holds ${have} ${side} of ${md.marketId}${args[2] === undefined ? "" : `, not ${qty}`}`);
      const tipBps = typeof flags.tip === "string" ? Number(wholeNumber(flags.tip, "--tip")) : DEFAULT_COLLECT_TIP_BPS;
      const now = await rt.now();
      const action = collectOrderParts(rt.ctx, { owner: { kind: "key", hash: rt.wallets[who].pkh }, market: md, side, qty, tipBps, now });
      const built = await rt.send(who, expiring(rt, action, now, ttlMs));
      const ix = built.outputs.findIndex((o) => o.label === `collect-${side}`);
      const symbol = assetLabel(md.collateral);
      tx(`Left a collect order of ${qty} ${side} at ${h.fmtPrice(collectPrice(md, tipBps))} ${symbol} per token as ${who} (order ${built.txHash}#${ix}).`, built.txHash);
      console.log(`  valid until the claim deadline, ${fmtTime(md.claimDeadline)}; anyone may fill it, before or after the result`);
      console.log(`  the proceeds stay in the order: order-cancel ${built.txHash}#${ix} --as ${who} takes them (and anything unfilled) back`);
      return;
    }

    case "collect-run": {
      const payer = as("mm");
      const every = typeof flags.every === "string" ? h.parseDuration(flags.every) : undefined;
      const minProfit = typeof flags["min-profit"] === "string" ? wholeNumber(flags["min-profit"], "--min-profit") : undefined;
      for (;;) {
        try {
          const events = await collectRound(rt, payer, { dryRun: flags["dry-run"] === true, minProfit, ttlMs });
          const stamp = new Date().toISOString().slice(0, 19) + "Z";
          if (events.length === 0) console.log(`${stamp}  collect: nothing to do`);
          for (const e of events) {
            console.log(`${stamp}  collect: ${e.action} on ${e.marketId.slice(0, 16)}…${e.note ? ` (${e.note})` : ""}`);
            if (e.txHash) console.log(`  tx: ${e.txHash}`);
          }
        } catch (e) {
          if (every === undefined) throw e;
          console.log(`round failed: ${safeErrorText(e)}`);
        }
        if (every === undefined) return;
        await new Promise((r) => setTimeout(r, every));
      }
    }
  }
  throw new Error(`Unknown command ${command}`);
}
