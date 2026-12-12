// CLI commands for range events (src/event-node.ts): event-deploy, events,
// event-create, event-mint, event-burn, event-redeem and event-sweep.
// runVerdictCommand hands these commands here with its parsed arguments and
// runtime; their usage is in src/cli-usage.ts, and checkArity there refuses
// an event-create whose options do not go together. Record:
// deployments/<network>.events.json.

import { readFileSync } from "node:fs";

import { marketIdOf } from "./cli-checks.js";
import { usageLine } from "./cli-usage.js";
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
      const creator = as("creator");
      const unit = typeof flags.unit === "string" ? positive(flags.unit, "--unit") : 2_000_000n;
      const collateral = typeof flags.collateral === "string" ? h.collateralOf(rt, flags.collateral) : h.tusd(rt);
      const adaUsd = list(flags["ada-usd"]);
      if (adaUsd) {
        for (const t of adaUsd) {
          if (!/^[0-9]+(\.[0-9]{1,12})?$/.test(t)) throw new Error(`--ada-usd takes thresholds in USD with at most 12 decimals, like 0.12,0.125,0.13`);
        }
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
      if ((ranges ? 1 : 0) + (options ? 1 : 0) !== 1) throw new Error(usageLine(command));
      let question: string | QuestionDoc | undefined;
      if (typeof flags.doc === "string") {
        const d = JSON.parse(readFileSync(flags.doc, "utf-8")) as Partial<QuestionDoc>;
        if (typeof d.title !== "string" || d.title === "") throw new Error(`${flags.doc}: a question document needs a title`);
        question = { title: d.title, description: String(d.description ?? ""), sources: Array.isArray(d.sources) ? d.sources.map(String) : [], voidRule: String(d.voidRule ?? "") };
      } else if (args[0] !== undefined) {
        question = args[0];
      }
      const ids: string[] = [];
      for (const id of (ranges ?? options)!) ids.push(await marketIdOf(rt, id));
      const e = await createLinkedEvent(rt, { kind: ranges ? "Ranges" : "Options", marketIds: ids, question, labels: list(flags.labels), creator, unit, collateral, ttlMs, log });
      console.log(`  outcomes: ${e.labels.map((l, k) => `(${k}) ${l}`).join("; ")}`);
      return;
    }

    case "event-mint":
    case "event-burn": {
      if (args.length < 2) throw new Error(usageLine(command));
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
      if (!args[0]) throw new Error(usageLine(command));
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
      if (r.waiting.some((q) => q > 0n)) {
        const from = r.finalFrom ? ` (from ${fmtTime(r.finalFrom)}, unless a proposal is vetoed or disputed before then)` : "";
        console.log(`  the rest waits until every linked market is final${from}: ${r.waiting.map((q, k) => `${q} of outcome ${k}`).join(", ")}`);
      }
      return;
    }

    case "event-sweep": {
      if (!args[0]) throw new Error(usageLine(command));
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
