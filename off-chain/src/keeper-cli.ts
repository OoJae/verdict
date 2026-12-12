// CLI commands of the hosted keeper (docs/keeper.md). runVerdictCommand
// hands `keeper` and `keeper-id` here before it opens a runtime, since they
// never read MNEMONIC; `keeper-fund` runs as a role of MNEMONIC like any
// other command.
//
//   keeper [--dry-run] [--max-tx 6] [--max-ada 10] [--min-balance 20] [--others 2] [--jobs a,b] [--summary file] [--lock file]
//                                          one bounded pass of every hosted job, as account 0 of KEEPER_MNEMONIC
//   keeper-id [--write]                    the keeper's public identity from KEEPER_MNEMONIC; --write records it in
//                                          deployments/<network>.keeper.json
//   keeper-fund <ada> [--as role]          pay the recorded keeper address <ada> tADA (default --as deployer)

import { appendFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MeshWallet, output } from "@meshsdk/core";

import { connectFromEnv, defaultNetwork, loadRecord, type Role, runtimeOn, type VerdictRuntime } from "./deploy-node.js";
import { parseAda } from "./dispute-cli.js";
import {
  accountKeys,
  checkKeeperAccounts,
  identityFromRecord,
  identityFromWords,
  identityOf,
  KEEPER_SLOT,
  keeperPath,
  keeperWallets,
  keeperWordsFromEnv,
  loadKeeperRecord,
  protectedKeys,
  recordedKeys,
  recordedMarkets,
  recordOf,
  saveKeeperRecord,
} from "./keeper-node.js";
import { describeProvider, loadEnvFiles, providerFromEnv, safeErrorText } from "./node.js";
import {
  acquireLock,
  type Caps,
  DEFAULT_CAPS,
  eventLine,
  fmtAda,
  Guard,
  guardedRuntime,
  PASS_DEADLINE_MS,
  runPass,
  summaryMarkdown,
} from "./keepers/hosted.js";
import { KEEPER_JOBS, selectJobs } from "./keepers/jobs.js";

export const KEEPER_COMMANDS = ["keeper", "keeper-id", "keeper-fund"] as const;

/** Where the hosted passes run, for the record and the summary. */
export const KEEPER_RUNS = "https://github.com/OoJae/verdict/actions/workflows/keeper.yml";

type Flags = Record<string, string | true>;

/** A whole number, at least `min`. */
function count(s: string, what: string, min = 1): number {
  if (!/^[0-9]+$/.test(s.trim()) || Number(s.trim()) < min) throw new Error(`${what} takes a whole number, ${min} or more (got ${s})`);
  return Number(s.trim());
}

/** --max-tx, --max-ada, --min-balance and --others over the defaults. */
export function capsOf(flags: Flags): Caps {
  return {
    maxTx: typeof flags["max-tx"] === "string" ? count(flags["max-tx"], "--max-tx") : DEFAULT_CAPS.maxTx,
    maxLovelace: typeof flags["max-ada"] === "string" ? parseAda(flags["max-ada"]) : DEFAULT_CAPS.maxLovelace,
    minBalance: typeof flags["min-balance"] === "string" ? parseAda(flags["min-balance"]) : DEFAULT_CAPS.minBalance,
    maxOthers: typeof flags.others === "string" ? count(flags.others, "--others", 0) : DEFAULT_CAPS.maxOthers,
  };
}

/** `keeper` and `keeper-id`: they run before (and without) the CLI's MNEMONIC runtime. */
export async function runKeeperCommand(command: string, args: string[], flags: Flags, ttlMs: number): Promise<void> {
  loadEnvFiles();
  if (flags.as !== undefined) throw new Error(`${command} acts only as the keeper (account 0 of KEEPER_MNEMONIC); it takes no --as`);
  const network = typeof flags.network === "string" ? flags.network : defaultNetwork();

  if (command === "keeper-id") {
    const words = keeperWordsFromEnv();
    if (words === null) throw new Error("keeper-id needs the keeper's mnemonic: set KEEPER_MNEMONIC, or KEEPER_MNEMONIC_FILE to its file");
    // The deployment's own mnemonic is refused here too, before anything is printed or recorded.
    const deployment = loadRecord(network);
    if (deployment) checkKeeperAccounts(await accountKeys(words), recordedKeys(deployment, network));
    const id = await identityFromWords(words);
    console.log(`Hosted keeper (account 0 of KEEPER_MNEMONIC), ${network}:`);
    console.log(`  address:            ${id.address}`);
    console.log(`  key hash:           ${id.keyHash}`);
    console.log(`  hosted resolver:    ${id.resolver.hash} (native script: that key's signature)`);
    console.log(`  its reward address: ${id.resolver.rewardAddress}`);
    if (flags.write !== true) {
      console.log(`Pass --write to record this in ${keeperPath(network)}.`);
      return;
    }
    const existing = loadKeeperRecord(network);
    const recorded = identityFromRecord(existing);
    if (recorded && recorded.keyHash !== id.keyHash) {
      throw new Error(
        `${keeperPath(network)} already records another keeper (${recorded.keyHash}). To rotate the key, follow docs/keeper.md ("Rotating or revoking the key").`,
      );
    }
    saveKeeperRecord(recordOf(network, id, KEEPER_RUNS, existing?.markets));
    console.log(`Recorded in ${keeperPath(network)}.`);
    return;
  }

  // keeper: one pass.
  const dryRun = flags["dry-run"] === true;
  const caps = capsOf(flags);
  const jobs = selectJobs(typeof flags.jobs === "string" ? flags.jobs : undefined, KEEPER_JOBS);
  const words = keeperWordsFromEnv();
  if (words === null && !dryRun) {
    throw new Error("A live pass needs the keeper's own key in KEEPER_MNEMONIC (or KEEPER_MNEMONIC_FILE). Pass --dry-run to see what a pass would do.");
  }
  const log = (m: string) => console.log(m);
  const record = loadRecord(network);
  if (record === null) throw new Error(`No deployment for ${network}: the keeper serves a deployed protocol`);
  // Before connecting: words whose accounts hold a role of the deployment (its own mnemonic, pasted
  // where KEEPER_MNEMONIC goes) are refused from the deployment's records alone.
  const accounts = words === null ? null : await accountKeys(words);
  if (accounts) checkKeeperAccounts(accounts, recordedKeys(record, network));
  const conn = await connectFromEnv(network, log, { mnemonic: words ?? (MeshWallet.brew() as string[]), wallets: keeperWallets });
  const keeperRecord = loadKeeperRecord(conn.network);
  const recorded = identityFromRecord(keeperRecord);
  const own = words === null ? null : identityOf(conn.wallets);
  if (own && recorded && own.keyHash !== recorded.keyHash) {
    throw new Error(
      `KEEPER_MNEMONIC is not the keeper ${keeperPath(conn.network)} records (key hash ${recorded.keyHash}); ` +
        "it would serve none of the keeper's markets. Use the recorded key, or record this one (docs/keeper.md).",
    );
  }
  const keeper = own ?? recorded;
  const base = await runtimeOn(conn, record);
  // Then with what the chain adds: the committee and the fee address's key.
  if (accounts) checkKeeperAccounts(accounts, await protectedKeys(base));
  const guard = new Guard({
    caps,
    dryRun,
    address: keeper?.address ?? null,
    keyHash: keeper?.keyHash ?? null,
    fetch: (a) => conn.provider.fetchAddressUTxOs(a),
    deadline: Date.now() + PASS_DEADLINE_MS,
    // Each transaction is logged the moment it is counted, so a run stopped mid-job still names it.
    onTx: (t) => log(eventLine("guard", { action: t.outcome === "confirmed" ? "submitted" : "submitted, outcome unknown", txHash: t.txHash, note: `cost ${fmtAda(t.cost)}` }, conn.network, new Date())),
  });
  const rt: VerdictRuntime = guardedRuntime(base, conn, guard, own ? conn.wallets[KEEPER_SLOT].wallet : null);
  if (own === null) log(`no KEEPER_MNEMONIC: a dry run with no key${recorded ? ", for the recorded keeper" : ""}`);
  else if (recorded === null) log(`${keeperPath(conn.network)} holds no keeper identity yet: record this one with keeper-id --write`);

  // Two live passes on this machine never overlap.
  let release: (() => void) | null = () => {};
  if (!dryRun) {
    const path = typeof flags.lock === "string" ? flags.lock : join(tmpdir(), `verdict-keeper-${conn.network}-${keeper!.keyHash.slice(0, 16)}.lock`);
    release = acquireLock(path);
    if (release === null) {
      const note = `another keeper pass holds ${path}; this one does nothing`;
      log(note);
      writeSummary(flags, `## Verdict keeper pass: ${conn.network}\n\nSkipped: ${note}.\n`);
      return;
    }
  }
  try {
    const report = await runPass({
      rt,
      guard,
      jobs,
      keeper,
      keeperSource: own ? "KEEPER_MNEMONIC" : recorded ? "record" : null,
      dryRun,
      ttlMs,
      network: conn.network,
      provider: describeProvider(providerFromEnv(process.env, conn.network === "devnet" ? "preprod" : conn.network)),
      recorded: recordedMarkets(keeperRecord),
      log,
    });
    writeSummary(flags, summaryMarkdown(report));
    const used = `${report.txs.length} transaction(s), ${fmtAda(report.spent)}`;
    log(`pass ${report.status}${report.stopped ? `: ${report.stopped}` : ""}; ${dryRun ? "dry run, nothing submitted" : `used ${used}`}`);
    if (report.status === "failed") process.exitCode = 1;
  } finally {
    release();
  }
}

/** Write the summary to --summary, and append it to GITHUB_STEP_SUMMARY when the workflow sets one. */
function writeSummary(flags: Flags, markdown: string): void {
  try {
    if (typeof flags.summary === "string") writeFileSync(flags.summary, markdown);
    const step = (process.env.GITHUB_STEP_SUMMARY ?? "").trim();
    if (step !== "") appendFileSync(step, markdown);
  } catch (e) {
    console.log(`could not write the summary: ${safeErrorText(e)}`);
  }
}

/** `keeper-fund <ada>`: a role of MNEMONIC pays the recorded keeper address. */
export async function runKeeperFund(rt: VerdictRuntime, args: string[], payer: Role): Promise<void> {
  if (!args[0]) throw new Error("usage: keeper-fund <ada> [--as role]");
  const lovelace = parseAda(args[0]);
  const keeper = identityFromRecord(loadKeeperRecord(rt.network));
  if (!keeper) throw new Error(`${keeperPath(rt.network)} records no keeper yet: record one with keeper-id --write`);
  const built = await rt.send(payer, { window: {}, parts: [output({ address: keeper.address, value: { lovelace }, label: "keeper" })] });
  console.log(`${payer} paid ${fmtAda(lovelace)} to the hosted keeper ${keeper.address}.`);
  console.log(`  tx: ${built.txHash}`);
}
