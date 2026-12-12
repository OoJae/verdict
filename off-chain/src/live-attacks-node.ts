// Put the attack report's attacks to the live preprod deployment, and write
// what refused each: reports/live-attacks/<network>.json.
//
//   npx tsx src/live-attacks-node.ts [--network preprod] [--all] [--only A9,A23] [--out <file>]
//   npx tsx src/live-attacks-node.ts --proof [--network preprod]
//
// Every attack is built against a real market as it is now, with its honest
// twin (the same transaction without the attack's change), and handed to the
// chain's evaluator, Ogmios through public Koios (keyless), which runs the
// scripts and answers which refused it. The twin goes before the attack: only when the
// chain accepts it does the attack's refusal count. Nothing is signed and
// nothing is submitted. Without --all each attack is put to one market only (the
// earliest by market id that it applies to), which keeps the run to about
// forty Koios requests. --only runs the attacks named and keeps the other
// rows of the report. A row that Koios's daily limit cut short keeps the
// row of an earlier run, which says when it was evaluated.
//
// --proof writes reports/live-attacks/<network>.proof.json: a few attacks
// and their honest twins built on the practice ledger (from the committed
// snapshot, its clock moved to the chain's time), each evaluated twice, byte
// for byte the same transaction: by the practice ledger and by the chain. The
// frontend's tests check that both accept the twin and name the same redeemer
// and script for the attack.

import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { TxBuilder } from "@meshsdk/core";

import { chainTime } from "./chain.js";
import { createProvider, type Network } from "./node.js";
import { DEPLOYMENTS, KOIOS_URL } from "./practice-node.js";
import {
  attackerOf,
  attackLine,
  attackRow,
  attackTargets,
  buildAttack,
  type BuiltAttack,
  type LiveAttackRow,
  DEFAULT_HORIZON_MS,
  type DeploymentRecord,
  disputeScripts,
  LIVE_ATTACKS,
  ogmiosEvaluator,
  onePerAttack,
  ogmiosUtxoSet,
  parseEvaluation,
  parseSnapshot,
  PracticeLedger,
  readConfig,
  refsFromRecord,
  refusedBy,
  runLiveAttacks,
  scriptsFromRecord,
  verdictsOf,
} from "./verdict/index.js";
import { snapshotPath } from "./practice-node.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const LIVE_REPORTS = resolve(HERE, "../../reports/live-attacks");

/** A report row with the chain time it was evaluated at (ISO). */
export type StampedRow = LiveAttackRow & { at?: string };

/** True when Koios refused the request for the IP's daily limit, not the attack. */
export const limited = (r: LiveAttackRow): boolean => /tier limit|HTTP 429|rate limited/i.test(`${r.error ?? ""} ${r.reason ?? ""}`);

/**
 * The report's rows after a run: a fresh row replaces the earlier rows of its
 * attack, except one cut short by Koios's daily limit, which keeps the
 * earlier row when that one was evaluated. Attacks not run keep theirs.
 * Rows follow the catalogue's order.
 */
export function mergeRows(earlier: StampedRow[], fresh: StampedRow[], order: string[]): StampedRow[] {
  const ran = new Set(fresh.map((r) => r.attack));
  const out: StampedRow[] = earlier.filter((r) => !ran.has(r.attack));
  for (const key of ran) {
    const now = fresh.filter((r) => r.attack === key);
    const before = earlier.filter((r) => r.attack === key && !limited(r));
    out.push(...(now.every(limited) && before.length > 0 ? before : now));
  }
  const rank = (k: string) => (order.includes(k) ? order.indexOf(k) : order.length);
  return out.sort((a, b) => rank(a.attack) - rank(b.attack) || a.marketId.localeCompare(b.marketId));
}

/** The attacks the proof repeats on the chain, byte for byte. */
export const PROOF_ATTACKS = ["A9", "A23", "A31-F3"];

async function proof(network: "preprod", koios: string, record: DeploymentRecord, chainNow: number): Promise<void> {
  const snapshot = parseSnapshot(JSON.parse(readFileSync(snapshotPath(network), "utf-8")));
  const ledger = await PracticeLedger.open(snapshot);
  if (chainNow > ledger.now()) ledger.jumpTo(chainNow);
  const scripts = scriptsFromRecord(record);
  const ctx = { scripts, clock: new TxBuilder({ network, provider: ledger }), refs: await refsFromRecord(ledger, record) };
  const settings = await readConfig(ledger, scripts);
  if (!settings) throw new Error("The snapshot has no S_M");
  const env = { ctx, settings, now: ledger.now(), attacker: attackerOf(ctx), dispute: null, horizonMs: DEFAULT_HORIZON_MS };
  const targets = await attackTargets(ledger, scripts, null);
  const ogmios = async (built: BuiltAttack): Promise<unknown> => {
    const res = await fetch(`${koios}/ogmios`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "evaluateTransaction", params: { transaction: { cbor: built.tx }, additionalUtxo: ogmiosUtxoSet(built.additional) } }),
    });
    const text = await res.text();
    if (res.status === 429 || /tier limit/i.test(text)) throw new Error("Koios has reached its daily limit for this IP address. Try again later.");
    return JSON.parse(text);
  };
  // One transaction, evaluated by both: the practice ledger and the chain.
  const both = async (built: BuiltAttack) => {
    const practice = await verdictsOf(ledger)(built.tx, built.additional);
    const answer = await ogmios(built);
    const chain = parseEvaluation(answer);
    return {
      txHash: built.txHash,
      tx: built.tx,
      additional: built.additional,
      redeemers: built.redeemers,
      practice: { verdict: practice, refusedBy: refusedBy(built, practice) },
      chain: { answer, verdict: chain.kind, refusedBy: refusedBy(built, chain) },
    };
  };
  const words = (x: { verdict: { kind: string } | string; refusedBy: string[] }) => x.refusedBy.join(", ") || (typeof x.verdict === "string" ? x.verdict : x.verdict.kind);
  const cases = [];
  for (const key of PROOF_ATTACKS) {
    const a = LIVE_ATTACKS.find((x) => x.key === key)!;
    const t = targets.find((x) => a.skip(env, x) === null);
    if (!t) {
      console.log(`${key}: applies to no market of the snapshot now`);
      continue;
    }
    const pair = await buildAttack(ledger, network, env, t, a);
    const control = await both(pair.control);
    const attack = await both(pair.attack);
    console.log(
      `${key} ${t.market.datum.marketId.slice(0, 8)}: honest twin, practice ${words(control.practice)}, chain ${words(control.chain)}; attack, practice ${words(attack.practice)}, chain ${words(attack.chain)}`,
    );
    cases.push({ attack: key, id: a.id, title: a.title, marketId: t.market.datum.marketId, recorded: a.expected, changed: pair.changed, ...attack, control });
  }
  const out = join(LIVE_REPORTS, `${network}.proof.json`);
  mkdirSync(dirname(out), { recursive: true });
  const doc = {
    network,
    snapshot: { block: snapshot.tip.block, time: new Date(snapshot.tip.time).toISOString() },
    at: new Date(ledger.now()).toISOString(),
    evaluator: "Ogmios evaluateTransaction, through public Koios (keyless)",
    note: "Each attack and its honest twin were built on the practice ledger and evaluated, unchanged, by the practice ledger and by the chain. Nothing was signed or submitted.",
    cases,
  };
  writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`);
  console.log(`Wrote ${out}.`);
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const network = (arg("network") ?? "preprod") as Network;
  const koios = KOIOS_URL[network];
  if (!koios || network === "mainnet") throw new Error(`No public test network Koios for ${network}`);
  const record = JSON.parse(readFileSync(join(DEPLOYMENTS, `${network}.json`), "utf-8")) as DeploymentRecord;
  const disputeFile = join(DEPLOYMENTS, `${network}.dispute.json`);
  const disputeRec = existsSync(disputeFile) ? (JSON.parse(readFileSync(disputeFile, "utf-8")) as { arbiter: { kind: "key" | "script"; hash: string }; bond: string; hash: string }) : null;
  // Keyless Koios: no .env is read and no key is sent.
  const provider = createProvider({ kind: "koios", network });
  const now = await chainTime(provider);
  if (process.argv.includes("--proof")) return proof(network as "preprod", koios, record, now);
  const scripts = scriptsFromRecord(record);
  const ctx = { scripts, clock: new TxBuilder({ network: network as "preprod", provider }), refs: await refsFromRecord(provider, record) };
  const dispute = disputeRec ? disputeScripts(ctx, { arbiter: disputeRec.arbiter, bond: BigInt(disputeRec.bond) }) : null;
  if (dispute && disputeRec && dispute.hash !== disputeRec.hash) throw new Error("The dispute record does not rebuild to its hash");
  const all = process.argv.includes("--all");
  const only = arg("only")?.split(",").map((k) => k.trim()).filter(Boolean);
  const attacks = only ? LIVE_ATTACKS.filter((a) => only.includes(a.key)) : LIVE_ATTACKS;
  const unknown = (only ?? []).filter((k) => !LIVE_ATTACKS.some((a) => a.key === k));
  if (unknown.length) throw new Error(`No live attack is named ${unknown.join(", ")}. Known: ${LIVE_ATTACKS.map((a) => a.key).join(", ")}`);
  // Skips are decided before any evaluation: build and evaluate only what one market per attack needs.
  const results = await runLiveAttacks({
    provider,
    network: network as "preprod",
    ctx,
    now,
    dispute,
    evaluate: ogmiosEvaluator(`${koios}/ogmios`),
    attacks,
    ...(all ? {} : { onePerAttack: true }),
  });
  const at = new Date(now).toISOString();
  const fresh: StampedRow[] = (all ? results : onePerAttack(results, (r) => r.key)).map((r) => ({ ...attackRow(r), at }));
  const out = arg("out") ?? join(LIVE_REPORTS, `${network}.json`);
  const earlier: StampedRow[] = existsSync(out) ? ((JSON.parse(readFileSync(out, "utf-8")) as { results?: StampedRow[] }).results ?? []) : [];
  const rows = mergeRows(earlier, fresh, LIVE_ATTACKS.map((a) => a.key));
  mkdirSync(dirname(out), { recursive: true });
  const report = {
    network,
    evaluator: "Ogmios evaluateTransaction, through public Koios (keyless)",
    at,
    note: "Each attack was built against a live market, with its honest twin, and both were evaluated by the chain, the twin before the attack: an attack's refusal counts only when its twin was accepted. Nothing was signed or submitted. The attacker's fee and tUSD come from made-up UTxOs given to the evaluator. Each row says when it was evaluated.",
    results: rows,
  };
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  for (const r of rows) console.log(`${r.attack.padEnd(13)} ${r.marketId.slice(0, 8)}  ${attackLine(r)}${r.at === at ? "" : ` [kept from ${r.at}]`}`);
  console.log(`Wrote ${out}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
