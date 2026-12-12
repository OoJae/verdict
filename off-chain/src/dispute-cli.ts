// CLI commands for open disputes (src/dispute-node.ts) and results as
// credentials (src/when-verdict-node.ts). runVerdictCommand hands these
// commands here with its parsed arguments and runtime.
//
// Open disputes. Record: deployments/<network>.dispute.json.
//   dispute-deploy [--bond 50] [--min-claim 7d]   operator: register the dispute guardian, then the
//                                          committee (c1 + c2) makes it the guardian of new markets; rerun
//                                          after the apply delay to apply
//   bonds [marketId]                       every dispute bond, its market and what will happen to it
//   market-dispute <id> [--as role]        dispute a proposed result by locking the bond (default --as bob)
//   bond-settle [--as role] [--dry-run] [--every 1m]   let stand the disputes the arbiter left, and settle
//                                          every bond whose dispute is over (the payer keeps the tips)
//
// Results as credentials. Record: deployments/<network>.when-verdict.json.
//   grant-on <id> yes|no|void <ada> [--to role] [--as role] [--vest 1m] [--recover 7d]
//                                          lock a ContractsLibrary vesting grant to `--to` (default alice)
//                                          that vests only if the market resolves that side
//   grants                                 every recorded grant
//   grant-claim <id> [--as role]           the holder claims once the market is final on that side
//   grant-recover <id> [--as role]         the locker takes back a grant after its recovery time

import { type Role, type VerdictRuntime } from "./deploy-node.js";
import { safeErrorText } from "./node.js";
import { DEFAULT_BOND, deployDispute, disputeMarket, disputeRound, requireDispute } from "./dispute-node.js";
import { bondFate, getMarket, listBonds, listMarkets, type Outcome } from "./verdict/index.js";
import { claimOnVerdict, grantOnVerdict, loadWhenVerdictRecord, recoverGrant } from "./when-verdict-node.js";

export const DISPUTE_COMMANDS = ["dispute-deploy", "bonds", "market-dispute", "bond-settle", "grant-on", "grants", "grant-claim", "grant-recover"] as const;

type Flags = Record<string, string | true>;

export type CliHelpers = {
  parseDuration(s: string): number;
  outcomeOf(s: string | undefined): Outcome;
  roleOf(s: string | true | undefined, fallback: Role): Role;
};

const fmtTime = (ms: number) => new Date(ms).toISOString();
const ada = (lovelace: bigint | string) => `${(Number(lovelace) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 })} ADA`;

/** A whole or decimal number of ADA as lovelace. */
export function parseAda(s: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(s.trim());
  if (!m) throw new Error(`Not an ADA amount: ${s} (e.g. 10 or 2.5)`);
  const v = BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
  if (v <= 0n) throw new Error("The amount must be positive");
  return v;
}

/** Resolve a market id or a unique prefix of one. */
async function fullId(rt: VerdictRuntime, id: string): Promise<string> {
  if (/^[0-9a-f]{64}$/.test(id)) return id;
  const hits = (await listMarkets(rt.provider, rt.scripts)).filter((m) => m.datum.marketId.startsWith(id.toLowerCase()));
  if (hits.length !== 1) throw new Error(hits.length === 0 ? `No market starting ${id}` : `${id} matches ${hits.length} markets`);
  return hits[0]!.datum.marketId;
}

export async function runDisputeCommand(rt: VerdictRuntime, command: string, args: string[], flags: Flags, h: CliHelpers): Promise<void> {
  const as = (fallback: Role) => h.roleOf(flags.as, fallback);
  const log = (m: string) => console.log(m);

  switch (command) {
    case "dispute-deploy": {
      const bond = typeof flags.bond === "string" ? parseAda(flags.bond) : DEFAULT_BOND;
      const minClaim = typeof flags["min-claim"] === "string" ? h.parseDuration(flags["min-claim"]) : undefined;
      const r = await deployDispute(rt, { bond, changes: minClaim === undefined ? {} : { minClaimWindow: minClaim }, log });
      if (r.step === "waiting" || r.step === "proposed") console.log(`Rerun after ${fmtTime(r.nextApply!)} to apply.`);
      if (r.step === "done") console.log("New markets are already open to disputes.");
      console.log(`  dispute guardian ${r.record.hash}; bonds of ${ada(r.record.bond)} at ${r.record.address}`);
      return;
    }

    case "bonds": {
      const d = requireDispute(rt);
      const id = args[0] ? await fullId(rt, args[0]) : undefined;
      const [bonds, now] = await Promise.all([listBonds(rt.provider, d, id), rt.now()]);
      if (bonds.length === 0) console.log("No dispute bonds.");
      for (const b of bonds) {
        const m = await getMarket(rt.provider, rt.scripts, b.bond.marketId);
        const fate = bondFate(b.bond, m?.datum ?? null, now);
        console.log(`${b.bond.marketId}  ${ada(b.lovelace)} against ${b.bond.proposed}: ${fate}`);
        console.log(`  at ${b.utxo.input.txHash}#${b.utxo.input.outputIndex}; market ${m ? m.datum.status.kind : "retired"}`);
      }
      return;
    }

    case "market-dispute": {
      if (!args[0]) throw new Error("usage: market-dispute <marketId> [--as role]");
      const d = requireDispute(rt);
      const who = as("bob");
      const r = await disputeMarket(rt, d, await fullId(rt, args[0]), who, typeof flags.ttl === "string" ? h.parseDuration(flags.ttl) : undefined);
      console.log(`${who} disputed the proposal with a bond of ${ada(d.params.bond)}.`);
      console.log(`  tx: ${r.txHash}`);
      console.log(`  the arbiter decides before ${fmtTime(r.decideBy)}; if it has not by ${fmtTime(r.standFrom)}, anyone may let the proposal stand`);
      return;
    }

    case "bond-settle": {
      const d = requireDispute(rt);
      const payer = as("mm");
      const every = typeof flags.every === "string" ? h.parseDuration(flags.every) : undefined;
      for (;;) {
        try {
          const events = await disputeRound(rt, d, { payer, dryRun: flags["dry-run"] === true });
          const stamp = new Date().toISOString().slice(0, 19) + "Z";
          if (events.length === 0) console.log(`${stamp}  disputes: nothing to do`);
          for (const e of events) {
            console.log(`${stamp}  disputes: ${e.action} on ${e.marketId.slice(0, 16)}…${e.note ? ` (${e.note})` : ""}`);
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

    case "grant-on": {
      if (args.length < 3) throw new Error("usage: grant-on <marketId> yes|no|void <ada> [--to role] [--as role] [--vest 1m] [--recover 7d]");
      const holder = h.roleOf(flags.to, "alice");
      const g = await grantOnVerdict(rt, {
        marketId: await fullId(rt, args[0]!),
        side: h.outcomeOf(args[1]),
        holder,
        locker: as("deployer"),
        lovelace: parseAda(args[2]!),
        vestMs: typeof flags.vest === "string" ? h.parseDuration(flags.vest) : 60_000,
        recoverMs: typeof flags.recover === "string" ? h.parseDuration(flags.recover) : 7 * 86_400_000,
        log,
      });
      console.log(`  vests ${fmtTime(g.startTime)} to ${fmtTime(g.endTime)}; the locker may recover it after ${fmtTime(g.recoveryTime)}`);
      return;
    }

    case "grants": {
      const rec = loadWhenVerdictRecord(rt.network);
      if (rec.grants.length === 0) console.log(`No grants recorded for ${rt.network}.`);
      for (const g of rec.grants) {
        const state = g.txs.claim ? "claimed" : g.txs.recover ? "recovered" : g.txs.lock ? "locked" : "not locked";
        console.log(`${g.marketId.slice(0, 16)}…  ${ada(g.lovelace)} if ${g.side}: ${state}  (credential ${g.hash})`);
        for (const [k, v] of Object.entries(g.txs)) console.log(`  ${k}: ${v}`);
      }
      return;
    }

    case "grant-claim": {
      if (!args[0]) throw new Error("usage: grant-claim <marketId> [--as role]");
      await claimOnVerdict(rt, { marketId: await fullId(rt, args[0]), holder: as("alice"), log });
      return;
    }

    case "grant-recover": {
      if (!args[0]) throw new Error("usage: grant-recover <marketId> [--as role]");
      await recoverGrant(rt, { marketId: await fullId(rt, args[0]), locker: as("deployer"), log });
      return;
    }
  }
  throw new Error(`Unknown command ${command}`);
}
