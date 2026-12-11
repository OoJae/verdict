// The Verdict commands of src/cli.ts. Every command takes `--network
// devnet|preview|preprod` (default: devnet when ../.env has INDEXER_URL, else
// CARDANO_NETWORK) and acts as a role of MNEMONIC (see ROLE_ACCOUNTS in
// ./deploy-node.ts) chosen with `--as <role>`.
//
//   deploy [--vault]                       deploy or resume; writes deployments/<network>.json
//   faucet [amount] [--to role|addr]       mint tUSD (base units, 6 decimals)
//   markets                                list markets with their phase
//   market-create <question> [--trading 10m] [--resolution 10m] [--claim 30m] [--unit 2000000] [--resolver role]
//   market-create --doc question.json …    the same, for a question document (title, description, sources, voidRule)
//   market-mint <id> <k>                   mint k complete sets
//   market-burn <id> <k>                   burn k complete sets
//   market-propose <id> yes|no|void        the resolver proposes
//   market-veto <id>                       the guardian (g1 + g2) vetoes
//   market-arbitrate <id> yes|no|void      the guardian decides a disputed market
//   market-redeem <id>                     redeem every position held
//   market-merge <id>                      merge the market's pools into one
//   market-sweep <id>                      split the residual after the claim deadline
//   market-retire <id>                     the creator burns the beacon after the claim deadline
//   stage-demo                             stage the demo markets (see src/stage-demo.ts); rerun to resume

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  type Role,
  ROLES,
  deployFromEnv,
  deploymentPath,
  questionsPath,
  recordQuestion,
  runtimeFromEnv,
  type VerdictRuntime,
} from "./deploy-node.js";
import {
  arbitrateParts,
  burnSetParts,
  createMarketParts,
  creatorAuth,
  faucetParts,
  getMarket,
  guardianAuth,
  isCanonicalPool,
  listMarkets,
  listPools,
  marketTimeline,
  type MarketUtxo,
  mergePoolsParts,
  mintSetParts,
  type Outcome,
  phaseOf,
  type PoolUtxo,
  positionsOf,
  proposeResolutionParts,
  type QuestionDoc,
  questionText,
  readConfig,
  redeemParts,
  retireParts,
  sweepParts,
  vetoParts,
} from "./verdict/index.js";
import { nodeStageDeps, stageDemo, stagePath, stageProfileFor } from "./stage-demo.js";

export const VERDICT_COMMANDS = [
  "deploy",
  "faucet",
  "markets",
  "market-create",
  "market-mint",
  "market-burn",
  "market-propose",
  "market-veto",
  "market-arbitrate",
  "market-redeem",
  "market-merge",
  "market-sweep",
  "market-retire",
  "stage-demo",
] as const;

type Flags = Record<string, string | true>;

/** Split argv into positionals and `--flag value` / `--flag` options. */
export function parseArgs(argv: string[]): { args: string[]; flags: Flags } {
  const args: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[a.slice(2)] = next;
        i++;
      } else {
        flags[a.slice(2)] = true;
      }
    } else {
      args.push(a);
    }
  }
  return { args, flags };
}

/** "90s", "10m", "2h", "1d" or plain milliseconds. */
export function parseDuration(s: string): number {
  const m = /^(\d+)(ms|s|m|h|d)?$/.exec(s.trim());
  if (!m) throw new Error(`Not a duration: ${s} (e.g. 90s, 10m, 2h, 1d)`);
  const n = Number(m[1]);
  const mult = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[(m[2] ?? "ms") as "ms"];
  return n * mult;
}

function outcomeOf(s: string | undefined): Outcome {
  switch ((s ?? "").toLowerCase()) {
    case "yes":
      return "Yes";
    case "no":
      return "No";
    case "void":
      return "Void";
    default:
      throw new Error("Outcome must be yes, no or void");
  }
}

function roleOf(s: string | true | undefined, fallback: Role): Role {
  if (s === undefined || s === true) return fallback;
  if (!(ROLES as string[]).includes(s)) throw new Error(`Unknown role "${s}" (one of ${ROLES.join(", ")})`);
  return s as Role;
}

function need(args: string[], n: number, usage: string): void {
  if (args.length < n) throw new Error(`usage: ${usage}`);
}

async function marketOf(rt: VerdictRuntime, id: string): Promise<MarketUtxo> {
  const m = await getMarket(rt.provider, rt.scripts, id);
  if (!m) throw new Error(`No market ${id} on ${rt.network}`);
  return m;
}

async function canonicalPools(rt: VerdictRuntime, m: MarketUtxo): Promise<PoolUtxo[]> {
  const pools = await listPools(rt.provider, rt.scripts, m.datum.marketId);
  return pools.filter((p) => isCanonicalPool(p, m.datum, rt.scripts)).sort((a, b) => (b.collateral > a.collateral ? 1 : -1));
}

const fmtTime = (ms: number) => new Date(ms).toISOString();

function printTx(label: string, txHash: string): void {
  console.log(`${label}`);
  console.log(`  tx: ${txHash}`);
}

export async function runVerdictCommand(command: string, argv: string[]): Promise<void> {
  const { args, flags } = parseArgs(argv);
  const network = typeof flags.network === "string" ? flags.network : undefined;
  const log = (msg: string) => console.log(msg);

  if (command === "deploy") {
    const record = await deployFromEnv({ network, vault: flags.vault === true, log });
    console.log(`Deployed Verdict on ${record.network}; record: ${deploymentPath(record.network)}`);
    console.log(`  outcome policy: ${record.policyIds.outcome}`);
    console.log(`  pool policy:    ${record.policyIds.pool}`);
    console.log(`  tUSD unit:      ${record.tusdUnit}`);
    return;
  }

  const rt = await runtimeFromEnv(network, log);
  const as = (fallback: Role) => roleOf(flags.as, fallback);
  const ttlMs = typeof flags.ttl === "string" ? parseDuration(flags.ttl) : 120_000;

  switch (command) {
    case "faucet": {
      const amount = BigInt(args[0] ?? "1000000000");
      const payer = as("deployer");
      const to = flags.to === undefined || flags.to === true
        ? undefined
        : (ROLES as string[]).includes(flags.to)
          ? rt.wallets[flags.to as Role].address
          : flags.to;
      const built = await rt.send(payer, faucetParts(rt.ctx, { amount, to }));
      printTx(`Minted ${amount} tUSD base units to ${to ?? rt.wallets[payer].address}.`, built.txHash);
      return;
    }

    case "markets": {
      const now = await rt.now();
      const markets = await listMarkets(rt.provider, rt.scripts);
      if (markets.length === 0) console.log(`No markets on ${rt.network}.`);
      for (const m of markets) {
        const md = m.datum;
        const pools = await canonicalPools(rt, m);
        const locked = pools.reduce((s, p) => s + p.collateral, 0n);
        console.log(`${md.marketId}  ${phaseOf(md, now)}  (${md.status.kind})`);
        console.log(`  unit ${md.unit}, locked ${locked} in ${pools.length} pool(s)`);
        console.log(`  cutoff ${fmtTime(md.cutoff)}, timeout ${fmtTime(md.resolutionTimeout)}, claim by ${fmtTime(md.claimDeadline)}`);
      }
      return;
    }

    case "market-create": {
      const usage = "market-create <question> | --doc <file.json> [--trading 10m] [--resolution 10m] [--claim 30m] [--unit N] [--resolver role]";
      let question: string | QuestionDoc;
      if (typeof flags.doc === "string") {
        const d = JSON.parse(readFileSync(flags.doc, "utf-8")) as Partial<QuestionDoc>;
        if (typeof d.title !== "string" || d.title === "") throw new Error(`${flags.doc}: a question document needs a title`);
        question = {
          title: d.title,
          description: String(d.description ?? ""),
          sources: Array.isArray(d.sources) ? d.sources.map(String) : [],
          voidRule: String(d.voidRule ?? ""),
        };
      } else {
        need(args, 1, usage);
        question = args[0]!;
      }
      const creator = as("creator");
      const resolver = roleOf(flags.resolver, "resolver");
      const settings = await readConfig(rt.provider, rt.scripts);
      if (!settings) throw new Error("S_M is not on chain: deploy first");
      const now = await rt.now();
      const timeline = marketTimeline(settings.datum.current, now, {
        ttlMs,
        tradingMs: typeof flags.trading === "string" ? parseDuration(flags.trading) : undefined,
        resolutionMs: typeof flags.resolution === "string" ? parseDuration(flags.resolution) : undefined,
        claimMs: typeof flags.claim === "string" ? parseDuration(flags.claim) : undefined,
      });
      const utxos = await rt.wallets[creator].wallet.getUtxos();
      const seed = utxos.find((u) => u.output.amount.length === 1 && !u.output.scriptRef);
      if (!seed) throw new Error(`${creator} has no ADA-only UTxO to use as the market seed`);
      // The question hash is SHA-256 of the question text (32 bytes, C4); a
      // document is hashed as its canonical JSON (see questionText).
      const questionHash = createHash("sha256").update(questionText(question)).digest("hex");
      const action = createMarketParts(rt.ctx, {
        seed,
        settings,
        terms: {
          questionHash,
          collateral: { policy: rt.scripts.testUsd.hash, name: "74555344" },
          unit: BigInt(typeof flags.unit === "string" ? flags.unit : "2000000"),
          ...timeline,
          resolver: { kind: "single", credential: { kind: "key", hash: rt.wallets[resolver].pkh } },
          creator: rt.wallets[creator].address,
        },
        now,
        ttlMs,
      });
      const built = await rt.send(creator, action, [resolver]);
      recordQuestion(rt.network, question);
      printTx(`Created market ${action.marketId}.`, built.txHash);
      console.log(`  question hash ${questionHash} (text in ${questionsPath(rt.network)})`);
      console.log(`  trading until ${fmtTime(timeline.cutoff)}; claim by ${fmtTime(timeline.claimDeadline)}`);
      return;
    }

    case "market-mint":
    case "market-burn": {
      need(args, 2, `${command} <marketId> <k> [--as role]`);
      const who = as("alice");
      const m = await marketOf(rt, args[0]!);
      const k = BigInt(args[1]!);
      const pools = await canonicalPools(rt, m);
      const now = await rt.now();
      let action;
      if (command === "market-mint") {
        const settings = await readConfig(rt.provider, rt.scripts);
        if (!settings) throw new Error("S_M is not on chain");
        action = mintSetParts(rt.ctx, { market: m, settings: settings.utxo, pools, k, now, ttlMs });
      } else {
        action = burnSetParts(rt.ctx, { market: m, pools, k, now, ttlMs });
      }
      const built = await rt.send(who, action);
      printTx(`${command === "market-mint" ? "Minted" : "Burned"} ${k} set(s) of ${m.datum.marketId} as ${who}.`, built.txHash);
      return;
    }

    case "market-propose": {
      need(args, 2, "market-propose <marketId> yes|no|void [--as resolver]");
      const who = as("resolver");
      const m = await marketOf(rt, args[0]!);
      const action = proposeResolutionParts(rt.ctx, {
        market: m,
        outcome: outcomeOf(args[1]),
        auth: { kind: "key", keyHash: rt.wallets[who].pkh },
        now: await rt.now(),
        ttlMs,
      });
      const built = await rt.send(who, action);
      printTx(`Proposed ${args[1]} for ${m.datum.marketId}; final after ${fmtTime(action.finalizeAfter)}.`, built.txHash);
      return;
    }

    case "market-veto":
    case "market-arbitrate": {
      need(args, command === "market-veto" ? 1 : 2, `${command} <marketId>${command === "market-arbitrate" ? " yes|no|void" : ""}`);
      const m = await marketOf(rt, args[0]!);
      const auth = guardianAuth(rt.ctx, [rt.wallets.g1.pkh, rt.wallets.g2.pkh]);
      const now = await rt.now();
      if (command === "market-veto") {
        const action = vetoParts(rt.ctx, { market: m, auth, now, ttlMs });
        const built = await rt.send(as("g1"), action, ["g1", "g2"]);
        printTx(`Vetoed ${m.datum.marketId}; the guardian decides by ${fmtTime(action.decideBy)}.`, built.txHash);
      } else {
        const action = arbitrateParts(rt.ctx, { market: m, outcome: outcomeOf(args[1]), auth, now, ttlMs });
        const built = await rt.send(as("g1"), action, ["g1", "g2"]);
        printTx(`Decided ${m.datum.marketId}: ${args[1]}.`, built.txHash);
      }
      return;
    }

    case "market-redeem": {
      need(args, 1, "market-redeem <marketId> [--as role]");
      const who = as("alice");
      const m = await marketOf(rt, args[0]!);
      const held = positionsOf(await rt.wallets[who].wallet.getUtxos(), rt.scripts, m.datum.marketId);
      if (held.yes + held.no === 0n) throw new Error(`${who} holds no positions of ${m.datum.marketId}`);
      const action = redeemParts(rt.ctx, {
        market: m,
        pools: await canonicalPools(rt, m),
        yes: held.yes,
        no: held.no,
        now: await rt.now(),
        ttlMs,
      });
      const built = await rt.send(who, action);
      printTx(`Redeemed ${held.yes} YES + ${held.no} NO for ${action.payout} as ${who}.`, built.txHash);
      return;
    }

    case "market-merge": {
      need(args, 1, "market-merge <marketId>");
      const m = await marketOf(rt, args[0]!);
      const pools = await canonicalPools(rt, m);
      const built = await rt.send(as("deployer"), mergePoolsParts(rt.ctx, { market: m, pools, now: await rt.now(), ttlMs }));
      printTx(`Merged ${pools.length} pools of ${m.datum.marketId}.`, built.txHash);
      return;
    }

    case "market-sweep": {
      need(args, 1, "market-sweep <marketId>");
      const id = args[0]!.toLowerCase();
      const m = await getMarket(rt.provider, rt.scripts, id);
      let pools = await listPools(rt.provider, rt.scripts, id);
      if (m) {
        pools = pools.filter((p) => isCanonicalPool(p, m.datum, rt.scripts));
      } else {
        // Retired: keep the pools whose datum matches the first one's snapshot.
        const first = pools.find((p) => !p.utxo.output.scriptRef);
        const key = first ? JSON.stringify(first.datum, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) : "";
        pools = pools.filter(
          (p) => !p.utxo.output.scriptRef && JSON.stringify(p.datum, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) === key,
        );
      }
      const action = sweepParts(rt.ctx, { pools, now: await rt.now() });
      const built = await rt.send(as("deployer"), action);
      printTx(`Swept ${id}: ${action.protocol} to the protocol, ${action.creator} to the creator.`, built.txHash);
      return;
    }

    case "market-retire": {
      need(args, 1, "market-retire <marketId> [--as creator]");
      const who = as("creator");
      const m = await marketOf(rt, args[0]!);
      const built = await rt.send(who, retireParts(rt.ctx, { market: m, auth: creatorAuth(m.datum), now: await rt.now() }));
      printTx(`Retired ${m.datum.marketId}.`, built.txHash);
      return;
    }

    case "stage-demo": {
      const rec = await stageDemo(rt, stageProfileFor(rt.network), nodeStageDeps(rt.network, log));
      console.log(`Stage record: ${stagePath(rt.network)}`);
      for (const m of rec.markets) console.log(`  ${m.label.padEnd(10)} ${m.marketId ?? "(not created)"}`);
      const failed = Object.entries(rec.failed);
      if (failed.length > 0) {
        console.log("Steps given up on:");
        for (const [k, v] of failed) console.log(`  ${k}: ${v}`);
      }
      return;
    }

    default:
      throw new Error(`Unknown Verdict command "${command}"`);
  }
}
