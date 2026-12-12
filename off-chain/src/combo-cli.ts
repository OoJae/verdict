// CLI commands for combo tickets (src/combo-node.ts). runVerdictCommand hands
// these commands here with its parsed arguments and runtime; their usage and
// help are in src/cli-usage.ts. Stakes are in
// tUSD (6 decimals); a leg is a market id (or a unique prefix of one) and a
// side, as `3f9a…:yes`. Record: deployments/<network>.combo.json.
//
//   combo-deploy [--window 3d] [--ref]    record the combo instance (settle window: how long, after every
//                                          leg is final, a ticket can still be settled by its legs);
//                                          --ref also publishes its reference script
//   combos [marketId]                      every quote and ticket, its legs as they read now, and what is next
//   combo-quote <leg>[,<leg>…] <maker-stake> <taker-stake> [--on-void refund|drop] [--until 1h]
//              [--settle-by 2d] [--as role]   quote "every leg ends on its side": the taker's stake wins the
//                                          pot if every leg does (default --as mm); --until is at most
//                                          the earliest leg cutoff
//   combo-take <txHash#ix> [--as role]     take a whole quote (default --as alice)
//   combo-cancel <txHash#ix>… [--as role]  the maker takes back quotes nobody took (default --as mm)
//   combo-settle [txHash#ix] [--as role] [--all] [--max 10] [--dry-run] [--every 1m]   settle every ticket
//                                          naming the role that its legs decide, and refund those past
//                                          settle_by (the payer is paid nothing); --all: anyone's tickets

import { ALL_ROUND_MAX, type ComboEvent, cancelCombo, comboAt, comboRound, deployCombo, quoteCombo, requireCombo, takeCombo } from "./combo-node.js";
import { usageLine } from "./cli-usage.js";
import { type Role, type VerdictRuntime } from "./deploy-node.js";
import { safeErrorText } from "./node.js";
import {
  comboOutlook,
  type ComboUtxo,
  impliedChance,
  listCombos,
  listMarkets,
  ratioText,
  plutusAddressToBech32,
  potOf,
  readLegs,
  tusdClass,
} from "./verdict/index.js";
import type { CliHelpers } from "./dispute-cli.js";

export const COMBO_COMMANDS = ["combo-deploy", "combos", "combo-quote", "combo-take", "combo-cancel", "combo-settle"] as const;

type Flags = Record<string, string | true>;

const fmtTime = (ms: number) => new Date(ms).toISOString();
const DECIMALS = 6;

/** A positive tUSD amount ("50", "12.5") as base units. */
export function parseStake(s: string): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s.trim());
  if (!m || (m[2] ?? "").length > DECIMALS) throw new Error(`Not a tUSD amount: ${s} (at most ${DECIMALS} decimals, e.g. 50 or 12.5)`);
  const v = BigInt(m[1]!) * 10n ** BigInt(DECIMALS) + BigInt((m[2] ?? "").padEnd(DECIMALS, "0") || "0");
  if (v <= 0n) throw new Error(`A stake must be positive: ${s}`);
  return v;
}

function fmtStake(v: bigint): string {
  const scale = 10n ** BigInt(DECIMALS);
  const frac = (v % scale).toString().padStart(DECIMALS, "0").replace(/0+$/, "");
  return `${v / scale}${frac ? "." + frac : ""}`;
}

/** Resolve a market id or a unique prefix of one. */
async function fullId(rt: VerdictRuntime, id: string): Promise<string> {
  if (/^[0-9a-f]{64}$/.test(id)) return id;
  const hits = (await listMarkets(rt.provider, rt.scripts)).filter((m) => m.datum.marketId.startsWith(id.toLowerCase()));
  if (hits.length !== 1) throw new Error(hits.length === 0 ? `No market starting ${id}` : `${id} matches ${hits.length} markets`);
  return hits[0]!.datum.marketId;
}

/** "3f9a:yes,77c0:no" as legs. */
export async function parseLegs(rt: VerdictRuntime, s: string): Promise<{ marketId: string; side: "Yes" | "No" }[]> {
  const legs = [];
  for (const part of s.split(",")) {
    const m = /^([0-9a-fA-F]+):(yes|no)$/i.exec(part.trim());
    if (!m) throw new Error(`Not a leg: ${part} (a market id or prefix, a colon, and yes or no, e.g. 3f9a:yes)`);
    legs.push({ marketId: await fullId(rt, m[1]!.toLowerCase()), side: m[2]!.toLowerCase() === "yes" ? ("Yes" as const) : ("No" as const) });
  }
  return legs;
}

/** A positive whole number given to `flag`. */
function positiveCount(s: string, flag: string): number {
  if (!/^\d+$/.test(s) || Number(s) < 1) throw new Error(`${flag} must be a positive whole number; got ${s}`);
  return Number(s);
}

const refOf = (c: ComboUtxo) => `${c.utxo.input.txHash}#${c.utxo.input.outputIndex}`;

function printEvents(events: ComboEvent[]): void {
  const stamp = new Date().toISOString().slice(0, 19) + "Z";
  if (events.length === 0) console.log(`${stamp}  combos: nothing to do`);
  for (const e of events) {
    console.log(`${stamp}  combos: ${e.action} ${e.ref}${e.note ? ` (${e.note})` : ""}`);
    if (e.txHash) console.log(`  tx: ${e.txHash}`);
  }
}

export async function runComboCommand(rt: VerdictRuntime, command: string, args: string[], flags: Flags, h: CliHelpers): Promise<void> {
  const as = (fallback: Role) => h.roleOf(flags.as, fallback);
  const ttlMs = typeof flags.ttl === "string" ? h.parseDuration(flags.ttl) : undefined;
  const log = (m: string) => console.log(m);

  switch (command) {
    case "combo-deploy": {
      const settleWindow = typeof flags.window === "string" ? h.parseDuration(flags.window) : undefined;
      const rec = await deployCombo(rt, { settleWindow, ref: flags.ref === true, log });
      console.log(`  combo ${rec.hash}, settle window ${rec.settleWindow / 3_600_000} h${rec.ref ? `, reference script at ${rec.ref.txHash}#${rec.ref.outputIndex}` : ""}`);
      return;
    }

    case "combos": {
      const c = await requireCombo(rt);
      const id = args[0] ? await fullId(rt, args[0]) : undefined;
      const [combos, now] = await Promise.all([listCombos(rt.provider, c, id ? { marketId: id } : {}), rt.now()]);
      if (combos.length === 0) console.log(`No quotes or tickets on ${rt.network}.`);
      const net = rt.ctx.scripts.params.networkId;
      for (const x of combos) {
        const d = x.datum;
        const legs = await readLegs(rt.provider, rt.scripts, d);
        const o = comboOutlook(d, new Map([...legs].map(([k, m]) => [k, m.datum])), now);
        const kind = d.taken ? "ticket" : "quote";
        console.log(`${refOf(x)}  ${kind}: every leg ends on its side, pays ${ratioText(d)}`);
        console.log(`  maker ${fmtStake(d.makerStake)} against taker ${fmtStake(d.takerStake)} (pot ${fmtStake(potOf(d))}); breaks even at ${impliedChance(d).toFixed(2)}%`);
        console.log(`  on a Void leg: ${d.onVoid === "RefundAll" ? "both stakes go back" : "the leg is left out"}`);
        d.legs.forEach((l, i) => console.log(`  leg ${i + 1}  ${l.marketId.slice(0, 16)}…  ${l.side}: ${legs.has(l.marketId) ? o.results[i] : "market retired"}`));
        console.log(`  maker ${plutusAddressToBech32(d.maker, net)}`);
        if (d.taken) console.log(`  taker ${plutusAddressToBech32(d.taken.taker, net)}`);
        const next =
          o.action === "quote"
            ? now > d.takeUntil ? "no longer takeable; the maker can cancel it" : `takeable until ${fmtTime(d.takeUntil)}`
            : o.action === "expire"
              ? "past settle_by: anyone can refund both stakes"
              : o.action === "settle"
                ? `decided (${o.decision}): anyone can settle it now`
                : `waiting for the legs; refunded if not settled by ${fmtTime(d.settleBy)}`;
        console.log(`  ${next}`);
      }
      return;
    }

    case "combo-quote": {
      if (args.length < 3) throw new Error(usageLine(command));
      const c = await requireCombo(rt);
      const onVoid = flags["on-void"] === undefined ? "RefundAll" : flags["on-void"] === "refund" ? "RefundAll" : flags["on-void"] === "drop" ? "DropLeg" : null;
      if (onVoid === null) throw new Error(`--on-void is refund or drop, not ${String(flags["on-void"])}`);
      const now = await rt.now();
      const maker = as("mm");
      const q = await quoteCombo(rt, c, {
        maker,
        legs: await parseLegs(rt, args[0]!),
        stake: tusdClass(rt.scripts),
        makerStake: parseStake(args[1]!),
        takerStake: parseStake(args[2]!),
        onVoid,
        takeUntil: typeof flags.until === "string" ? now + h.parseDuration(flags.until) : undefined,
        settleBy: typeof flags["settle-by"] === "string" ? now + h.parseDuration(flags["settle-by"]) : undefined,
      });
      console.log(`${maker} quoted ${q.datum.legs.length} leg(s) at ${ratioText(q.datum)}: ${q.txHash}#${q.outputIndex}`);
      console.log(`  takeable until ${fmtTime(q.datum.takeUntil)}; settled by its legs until ${fmtTime(q.datum.settleBy)}, refunded after`);
      console.log(`  deposit ${fmtStake(q.datum.deposit)} ADA each, always returned`);
      return;
    }

    case "combo-take": {
      if (!args[0]) throw new Error(usageLine(command));
      const c = await requireCombo(rt);
      const who = as("alice");
      const t = await takeCombo(rt, c, await comboAt(rt, c, args[0]), who, ttlMs);
      console.log(`${who} took the quote, staking ${fmtStake(t.ticket.takerStake)} tUSD for a pot of ${fmtStake(potOf(t.ticket))}: ${t.txHash}#${t.outputIndex}`);
      console.log(`  settled by its legs until ${fmtTime(t.ticket.settleBy)}, refunded after`);
      return;
    }

    case "combo-cancel": {
      if (args.length === 0) throw new Error(usageLine(command));
      const c = await requireCombo(rt);
      const quotes = await Promise.all(args.map((a) => comboAt(rt, c, a)));
      const r = await cancelCombo(rt, c, quotes, as("mm"));
      console.log(`Cancelled ${quotes.length} quote(s): ${r.txHash}`);
      return;
    }

    case "combo-settle": {
      const max = typeof flags.max === "string" ? positiveCount(flags.max, "--max") : undefined;
      const all = flags.all === true;
      if (args[0] && (all || max !== undefined)) throw new Error("--all and --max are for rounds over every ticket; give no out ref with them");
      const c = await requireCombo(rt);
      const only = args[0] ? await comboAt(rt, c, args[0]) : undefined;
      const every = typeof flags.every === "string" ? h.parseDuration(flags.every) : undefined;
      if (only && every !== undefined) throw new Error("--every watches every ticket; give no out ref with it");
      if (all) console.log(`--all: settling anyone's tickets, at most ${max ?? ALL_ROUND_MAX} transactions a round; the payer pays each fee`);
      for (;;) {
        try {
          printEvents(await comboRound(rt, c, { payer: as("mm"), dryRun: flags["dry-run"] === true, ttlMs, only, all, max }));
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
