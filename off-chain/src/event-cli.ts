// CLI commands for range events (src/event-node.ts). runVerdictCommand hands
// these commands here with its parsed arguments and runtime. Record:
// deployments/<network>.events.json.
//
//   event-deploy                           publish the event script as a reference script in the
//                                          reference vault (optional: without it, each transaction
//                                          carries the script)
//   events                                 every live event, its outcomes, linked markets and result
//   event-create --ada-usd 0.12,0.125,0.13 [--resolver role | --dao | --attestor] [--trading 1h]
//                [--resolution 10m] [--claim 30m] [--unit N] [--collateral usdcx|<unit>]
//                                          the threshold markets (one per threshold, one observation
//                                          minute), then a range event over them
//   event-create --ranges <id>,<id>,… [<question> | --doc file.json] [--labels a,b,…]
//   event-create --options <id>,<id>,… (<question> | --doc file.json) [--labels a,b,…]
//                                          an event over markets that exist (ascending thresholds
//                                          for --ranges)
//   event-mint <id> <k>                    mint k sets: one token of each outcome per unit
//   event-burn <id> <k>                    burn k complete sets for k units
//   event-redeem <id>                      redeem every position held (only complete sets until the
//                                          result is in)
//   event-sweep <id>                       after the claim deadline: split what is left, return the
//                                          vault's deposit to the creator

import { readFileSync } from "node:fs";

import { type Role, type VerdictRuntime } from "./deploy-node.js";
import {
  createAdaUsdRangeEvent,
  createLinkedEvent,
  deployEventRef,
  eventOf,
  eventRuntime,
  loadEventsRecord,
  redeemHeld,
  type ResolverChoice,
} from "./event-node.js";
import {
  type AssetClass,
  assetLabel,
  eventBurnParts,
  eventMintParts,
  eventPhaseOf,
  eventResultAt,
  eventSweepParts,
  getMarket,
  listEvents,
  listMarkets,
  type MarketUtxo,
  outcomeCount,
  type QuestionDoc,
  readConfig,
} from "./verdict/index.js";

export const EVENT_COMMANDS = ["event-deploy", "events", "event-create", "event-mint", "event-burn", "event-redeem", "event-sweep"] as const;

type Flags = Record<string, string | true>;

export type EventCliHelpers = {
  parseDuration(s: string): number;
  roleOf(s: string | true | undefined, fallback: Role): Role;
  /** The collateral named by `--collateral` (usdcx or a unit), checked against the allowed list. */
  collateralOf(rt: VerdictRuntime, v: string): AssetClass;
  tusd(rt: VerdictRuntime): AssetClass;
  fmtPrice(v: bigint): string;
};

const fmtTime = (ms: number) => new Date(ms).toISOString();

function positive(s: string | undefined, what: string): bigint {
  if (s === undefined || !/^[0-9]+$/.test(s) || BigInt(s) <= 0n) throw new Error(`${what} must be a positive whole number`);
  return BigInt(s);
}

function list(v: string | true | undefined): string[] | undefined {
  return typeof v === "string" ? v.split(",").map((x) => x.trim()).filter((x) => x !== "") : undefined;
}

/** A market id or a unique prefix of one. */
async function fullMarketId(rt: VerdictRuntime, id: string): Promise<string> {
  if (/^[0-9a-f]{64}$/.test(id)) return id;
  const hits = (await listMarkets(rt.provider, rt.scripts)).filter((m) => m.datum.marketId.startsWith(id.toLowerCase()));
  if (hits.length !== 1) throw new Error(hits.length === 0 ? `No market starting ${id}` : `${id} matches ${hits.length} markets`);
  return hits[0]!.datum.marketId;
}

function statusText(m: MarketUtxo | null): string {
  if (!m) return "retired";
  const s = m.datum.status;
  return s.kind === "Open" ? "Open" : s.kind === "Disputed" ? `Disputed (${s.proposed})` : `${s.kind} ${s.outcome}`;
}

export async function runEventCommand(rt: VerdictRuntime, command: string, args: string[], flags: Flags, h: EventCliHelpers): Promise<void> {
  const as = (fallback: Role) => h.roleOf(flags.as, fallback);
  const log = (m: string) => console.log(m);
  const ttlMs = typeof flags.ttl === "string" ? h.parseDuration(flags.ttl) : 120_000;
  const amount = (c: AssetClass, n: bigint) => `${h.fmtPrice(n)} ${assetLabel(c)}`;

  switch (command) {
    case "event-deploy": {
      await deployEventRef(rt, { payer: as("deployer"), log });
      return;
    }

    case "events": {
      const { ev } = await eventRuntime(rt);
      const labelsOf = new Map((loadEventsRecord(rt.network)?.events ?? []).map((e) => [e.eventId, e]));
      const [events, now] = await Promise.all([listEvents(rt.provider, ev), rt.now()]);
      if (events.length === 0) console.log(`No events on ${rt.network}.`);
      for (const e of events) {
        const d = e.datum;
        const known = labelsOf.get(d.eventId);
        const markets = await Promise.all(d.markets.map((id) => getMarket(rt.provider, rt.scripts, id)));
        const live = markets.filter((m): m is MarketUtxo => m !== null);
        const phase = live.length === markets.length ? eventPhaseOf(d, live, now) : now > d.claimDeadline ? "Expired" : "a linked market is gone";
        console.log(`${d.eventId}  ${d.kind}, ${outcomeCount(d)} outcomes  ${phase}`);
        if (known) console.log(`  ${known.title}`);
        console.log(`  unit ${amount(d.collateral, d.unit)}, locked ${amount(d.collateral, e.collateral)}; minting until ${fmtTime(d.cutoff)}, claim by ${fmtTime(d.claimDeadline)}`);
        if (known) console.log(`  outcomes: ${known.labels.map((l, k) => `(${k}) ${l}`).join("; ")}`);
        console.log(`  linked: ${d.markets.map((id, i) => `${id.slice(0, 12)}… ${statusText(markets[i]!)}`).join(", ")}`);
        if (live.length === markets.length) {
          const r = eventResultAt(d, live, now);
          const label = (k: number) => known?.labels[k] ?? `outcome ${k}`;
          console.log(`  result: ${r.kind === "Winner" ? `${label(r.outcome)} won` : r.kind === "Void" ? `Void (every token pays ${amount(d.collateral, d.unit / BigInt(outcomeCount(d)))})` : "not final yet"}`);
        }
      }
      return;
    }

    case "event-create": {
      const usage =
        "event-create --ada-usd <t1>,<t2>,… [--resolver role | --dao | --attestor] | --ranges <id>,<id>,… | --options <id>,<id>,… [<question> | --doc file.json] [--labels a,b,…] [--unit N] [--collateral usdcx|<unit>]";
      const creator = as("creator");
      const unit = typeof flags.unit === "string" ? positive(flags.unit, "--unit") : 2_000_000n;
      const collateral = typeof flags.collateral === "string" ? h.collateralOf(rt, flags.collateral) : h.tusd(rt);
      const adaUsd = list(flags["ada-usd"]);
      if (adaUsd) {
        for (const t of adaUsd) {
          if (!/^[0-9]+(\.[0-9]{1,12})?$/.test(t)) throw new Error(`--ada-usd takes thresholds in USD with at most 12 decimals, like 0.12,0.125,0.13`);
        }
        if (flags.dao === true && flags.attestor === true) throw new Error("A market has one resolver: --dao or --attestor, not both");
        const resolver: ResolverChoice = flags.dao === true ? { kind: "dao" } : flags.attestor === true ? { kind: "attestor" } : { kind: "key", role: h.roleOf(flags.resolver, "resolver") };
        const e = await createAdaUsdRangeEvent(rt, {
          thresholds: adaUsd,
          creator,
          resolver,
          unit,
          collateral,
          // Several markets are created one after another before the event: an hour by default.
          windows: {
            tradingMs: typeof flags.trading === "string" ? h.parseDuration(flags.trading) : 3_600_000,
            resolutionMs: typeof flags.resolution === "string" ? h.parseDuration(flags.resolution) : undefined,
            claimMs: typeof flags.claim === "string" ? h.parseDuration(flags.claim) : undefined,
          },
          ttlMs,
          log,
        });
        console.log(`  outcomes: ${e.labels.map((l, k) => `(${k}) ${l}`).join("; ")}`);
        return;
      }
      const ranges = list(flags.ranges);
      const options = list(flags.options);
      if ((ranges ? 1 : 0) + (options ? 1 : 0) !== 1) throw new Error(`usage: ${usage}`);
      let question: string | QuestionDoc | undefined;
      if (typeof flags.doc === "string") {
        const d = JSON.parse(readFileSync(flags.doc, "utf-8")) as Partial<QuestionDoc>;
        if (typeof d.title !== "string" || d.title === "") throw new Error(`${flags.doc}: a question document needs a title`);
        question = { title: d.title, description: String(d.description ?? ""), sources: Array.isArray(d.sources) ? d.sources.map(String) : [], voidRule: String(d.voidRule ?? "") };
      } else if (args[0] !== undefined) {
        question = args[0];
      }
      const ids = await Promise.all((ranges ?? options)!.map((id) => fullMarketId(rt, id)));
      const e = await createLinkedEvent(rt, { kind: ranges ? "Ranges" : "Options", marketIds: ids, question, labels: list(flags.labels), creator, unit, collateral, ttlMs, log });
      console.log(`  outcomes: ${e.labels.map((l, k) => `(${k}) ${l}`).join("; ")}`);
      return;
    }

    case "event-mint":
    case "event-burn": {
      if (args.length < 2) throw new Error(`usage: ${command} <eventId> <k> [--as role]`);
      const who = as("alice");
      const { ev } = await eventRuntime(rt);
      const e = await eventOf(rt, ev, args[0]!);
      const k = positive(args[1], "k");
      const now = await rt.now();
      if (command === "event-mint") {
        const settings = await readConfig(rt.provider, rt.scripts);
        if (!settings) throw new Error("S_M is not on chain");
        const action = eventMintParts(rt.ctx, ev, { event: e, settings: settings.utxo, k, now, ttlMs });
        const built = await rt.send(who, action);
        console.log(`Minted ${k} set(s) of ${e.datum.eventId} as ${who}, for ${amount(e.datum.collateral, action.deposit)}.`);
        console.log(`  tx: ${built.txHash}`);
      } else {
        const action = eventBurnParts(rt.ctx, ev, { event: e, k, now, ttlMs });
        const built = await rt.send(who, action);
        console.log(`Burned ${k} set(s) of ${e.datum.eventId} as ${who}, for ${amount(e.datum.collateral, action.payout)}.`);
        console.log(`  tx: ${built.txHash}`);
      }
      return;
    }

    case "event-redeem": {
      if (!args[0]) throw new Error("usage: event-redeem <eventId> [--as role]");
      const who = as("alice");
      const { ev } = await eventRuntime(rt);
      const e = await eventOf(rt, ev, args[0]);
      const r = await redeemHeld(rt, ev, e, who, ttlMs);
      if (!r) {
        console.log(`${who} holds no positions of ${e.datum.eventId}.`);
        return;
      }
      const built = await rt.send(who, r.action);
      console.log(`${who} burned ${r.burnt.map((q, k) => `${q} of outcome ${k}`).join(", ")} for ${amount(e.datum.collateral, r.action.payout)}.`);
      console.log(`  tx: ${built.txHash}`);
      if (r.waiting.some((q) => q > 0n)) console.log(`  the rest waits until every linked market is final: ${r.waiting.join(", ")}`);
      return;
    }

    case "event-sweep": {
      if (!args[0]) throw new Error("usage: event-sweep <eventId> [--as role]");
      const { ev } = await eventRuntime(rt);
      const e = await eventOf(rt, ev, args[0]);
      const action = eventSweepParts(rt.ctx, ev, { event: e, now: await rt.now() });
      const built = await rt.send(as("mm"), action);
      console.log(`Swept ${e.datum.eventId}: ${amount(e.datum.collateral, action.protocol)} to the protocol, ${amount(e.datum.collateral, action.creator)} and the vault's deposit to the creator.`);
      console.log(`  tx: ${built.txHash}`);
      return;
    }
  }
  throw new Error(`Unknown command ${command}`);
}
