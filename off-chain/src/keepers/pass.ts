// One bounded keeper pass, without Node: the guard, the job contract, the
// pass and its summary. The hosted keeper (keepers/hosted.ts, docs/keeper.md)
// runs it on a host, and practice mode (frontend/src/data/practice/keeper.ts,
// spec §10) runs the same pass in a browser tab against the practice ledger.
// What differs between the two is handed in: how a transaction is built,
// signed and submitted (`SendPath`), how error text is scrubbed, and where
// the records a job reads come from (keepers/job-set.ts `KeeperEnv`).
//
// See keepers/hosted.ts for what the guard does and why.

import type { BuiltTx, IFetcher, TxPart, Utxo, UTxO } from "@meshsdk/core";
import { metadata } from "@meshsdk/core";

import { type Action, type HostedResolver, listMarkets, type MarketUtxo, type VerdictContext, type VerdictScripts } from "../verdict/index.js";
import type { Observation } from "./ada-usd.js";

/** Prefixes of the guard's own errors, so a job's failure event says which it was. */
export const MARK = {
  cap: "[keeper cap]",
  conflict: "[keeper conflict]",
  deadline: "[keeper deadline]",
  dryRun: "[keeper dry run]",
  refused: "[keeper refused]",
  unknown: "[keeper unknown outcome]",
} as const;

export type Caps = {
  /** Transactions one pass may submit. */
  maxTx: number;
  /** Lovelace one pass may spend: fees, deposits and anything else that leaves the keeper's address. */
  maxLovelace: bigint;
  /** Below this balance a live pass submits nothing and fails. */
  minBalance: bigint;
  /**
   * Per job, the markets a pass looks at that the operator did not record
   * (deployments/<network>.keeper.json `markets`): anyone can name the hosted
   * resolver, so strangers' markets get a small share of each pass and never
   * crowd out the operator's.
   */
  maxOthers: number;
};

export const DEFAULT_CAPS: Caps = { maxTx: 6, maxLovelace: 10_000_000n, minBalance: 20_000_000n, maxOthers: 2 };

/** A pass starts no transaction this long after it started, so it ends well inside the workflow's 15 minutes. */
export const PASS_DEADLINE_MS = 10 * 60_000;

/**
 * The transaction metadata label under which each keeper transaction carries
 * its pass's id (an unregistered label; see the note at the top of hosted.ts).
 */
export const PASS_LABEL = 7465;

/** A new pass id: 8 random bytes in hex, from the platform's cryptographic source. */
export const newPassId = (): string =>
  Array.from(globalThis.crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");

export type SentTx = { txHash: string; cost: bigint; fee: bigint; outcome: "confirmed" | "unknown" };

/** A UTxO as the provider lists it, or as a built transaction holds it (Mesh 2's flat form). */
type AnyUtxo = UTxO | Utxo;
const flat = (u: AnyUtxo): u is Utxo => "txHash" in u;
const refOf = (u: AnyUtxo) => (flat(u) ? `${u.txHash}#${u.outputIndex}` : `${u.input.txHash}#${u.input.outputIndex}`);
const addressOf = (u: AnyUtxo) => (flat(u) ? u.address : u.output.address);
const lovelaceOf = (u: AnyUtxo) =>
  flat(u) ? u.value.lovelace : u.output.amount.filter((a) => a.unit === "lovelace").reduce((s, a) => s + BigInt(a.quantity), 0n);

/**
 * A ledger refusal that says an input was already spent: another transaction
 * took it before this one. The node says BadInputsUTxO (Ogmios:
 * unknownUtxoReference), Yaci "All inputs are spent", the Scalus emulator
 * "UtxoNotAvailable: Missing inputs".
 */
export const SPENT_INPUT =
  /BadInputs|unknownUtxoReference|All inputs are spent|ConflictingInputs|already been included|inputs? (are|were) (already )?spent|UtxoNotAvailable|Missing inputs/i;

type StopKind = "cap" | "conflict" | "deadline" | "unknown";

/** What one pass may spend, and what it has spent (see the note at the top of hosted.ts). */
export class Guard {
  readonly txs: SentTx[] = [];
  spent = 0n;
  /** Why the pass stopped submitting, once it has. */
  stopped: { kind: StopKind; reason: string } | null = null;
  /** Moves on every submission, so readers can tell their snapshot is old. */
  version = 0;
  private readonly known = new Set<string>();
  private readonly spentByUs = new Set<string>();
  private readonly pending = new Map<string, Utxo>();

  constructor(
    readonly opts: {
      caps: Caps;
      dryRun: boolean;
      /** The keeper's address and key hash; null in a dry run with no identity. */
      address: string | null;
      keyHash: string | null;
      fetch: (address: string) => Promise<UTxO[]>;
      /** The pass's id, written into every transaction (PASS_LABEL). */
      passId?: string;
      /** No transaction starts after this time (ms since the epoch). */
      deadline?: number;
      clock?: () => number;
      /** Told of each transaction as soon as it is counted (the log line comes at once, not when the job ends). */
      onTx?: (tx: SentTx) => void;
    },
  ) {
    this.passId = opts.passId ?? newPassId();
  }

  readonly passId: string;

  private async read(): Promise<UTxO[]> {
    if (this.opts.address === null) return [];
    // A UTxO carrying a reference script is left alone, as the CLI's wallets leave it (node.ts walletFetcher).
    return (await this.opts.fetch(this.opts.address)).filter((u) => !u.output.scriptRef);
  }

  /** List the keeper's UTxOs at the start; returns its balance (null without an address). */
  async start(): Promise<bigint | null> {
    if (this.opts.address === null) return null;
    const utxos = await this.read();
    for (const u of utxos) this.known.add(refOf(u));
    return utxos.reduce((s, u) => s + lovelaceOf(u), 0n);
  }

  stop(kind: StopKind, reason: string): void {
    this.stopped ??= { kind, reason };
  }

  /** Throws when the pass may not submit another transaction. */
  open(): void {
    if (this.stopped) throw new Error(`${MARK[this.stopped.kind]} ${this.stopped.reason}`);
    if (this.txs.length >= this.opts.caps.maxTx) {
      this.stop("cap", `the pass has submitted its ${this.opts.caps.maxTx} transaction(s)`);
      throw new Error(`${MARK.cap} ${this.stopped!.reason}`);
    }
    if (this.opts.deadline !== undefined && (this.opts.clock ?? Date.now)() >= this.opts.deadline) {
      this.stop("deadline", "the pass reached its deadline; the rest waits for the next pass");
      throw new Error(`${MARK.deadline} ${this.stopped!.reason}`);
    }
  }

  /** The part every transaction of this pass carries: the pass's id (PASS_LABEL). */
  tag() {
    return metadata({ metadataLabel: PASS_LABEL, value: { pass: this.passId } });
  }

  /**
   * The keeper's spendable UTxOs, as a payer snapshot: the provider's list
   * less what this pass spent, plus the change it made that the provider
   * does not list yet. Stops the pass when a keeper UTxO it has seen (at the
   * start, or in a later listing: its own change, a refund) is gone and this
   * pass did not spend it.
   */
  async payer(): Promise<{ changeAddress: string; utxos: AnyUtxo[] }> {
    if (this.opts.address === null) throw new Error(`${MARK.dryRun} no keeper address to pay from`);
    const fresh = await this.read();
    const seen = new Set(fresh.map(refOf));
    const lost = [...this.known].filter((r) => !seen.has(r) && !this.spentByUs.has(r));
    if (lost.length > 0) {
      this.stop("conflict", `the keeper's UTxO ${lost[0]} was spent by a transaction this pass did not make: another pass holds the key`);
      throw new Error(`${MARK.conflict} ${this.stopped!.reason}`);
    }
    for (const r of seen) {
      this.known.add(r);
      this.pending.delete(r);
    }
    const utxos = [...fresh, ...this.pending.values()].filter((u) => !this.spentByUs.has(refOf(u)));
    return { changeAddress: this.opts.address, utxos };
  }

  /**
   * What `built` costs the keeper: the lovelace of its inputs at the
   * keeper's address less the lovelace of its outputs there (so a fee, a
   * deposit, or anything paid away; a tip or a freed deposit coming back
   * lowers it). Throws, and stops the pass, when it would break a cap; throws
   * when the transaction needs a key other than the keeper's.
   */
  admit(built: Pick<BuiltTx, "inputs" | "outputs" | "signers" | "txHash">): bigint {
    const others = built.signers.keyHashes.filter((k) => k !== this.opts.keyHash);
    if (others.length > 0) throw new Error(`${MARK.refused} ${built.txHash} needs a signature the keeper does not hold (${others.join(", ")})`);
    const at = (u: AnyUtxo) => addressOf(u) === this.opts.address;
    const cost =
      built.inputs.filter(at).reduce((s, u) => s + lovelaceOf(u), 0n) - built.outputs.filter(at).reduce((s, u) => s + lovelaceOf(u), 0n);
    if (this.spent + cost > this.opts.caps.maxLovelace) {
      this.stop("cap", `the next transaction would take the pass to ${fmtAda(this.spent + cost)} spent, over its cap of ${fmtAda(this.opts.caps.maxLovelace)}`);
      throw new Error(`${MARK.cap} ${this.stopped!.reason}`);
    }
    return cost;
  }

  private book(built: Pick<BuiltTx, "inputs" | "outputs" | "txHash" | "fee">, cost: bigint, outcome: SentTx["outcome"]): void {
    for (const u of built.inputs) this.spentByUs.add(refOf(u));
    for (const u of built.outputs) if (u.address === this.opts.address) this.pending.set(refOf(u), u);
    const sent: SentTx = { txHash: built.txHash, cost, fee: BigInt(built.fee), outcome };
    this.txs.push(sent);
    this.spent += cost;
    this.version++;
    this.opts.onTx?.(sent);
  }

  /** A transaction that landed. */
  record(built: Pick<BuiltTx, "inputs" | "outputs" | "txHash" | "fee">, cost: bigint): void {
    this.book(built, cost, "confirmed");
  }

  /** A transaction that may still land: counted, its inputs never reused, and the pass stops. */
  reserve(built: Pick<BuiltTx, "inputs" | "outputs" | "txHash" | "fee">, cost: bigint, why: string): void {
    this.book(built, cost, "unknown");
    this.stop("unknown", `${built.txHash} may still land (${why}); this pass submits nothing more`);
  }
}

// ------------------------------------------------------------------ runtime

/**
 * What a job reads and submits through: the part of a deployment's runtime
 * (deploy-node.ts `VerdictRuntime`) the keeper's jobs use. A host's runtime
 * is one; practice mode builds one on the practice ledger.
 */
export interface KeeperRuntime {
  network: string;
  provider: IFetcher;
  scripts: VerdictScripts;
  ctx: VerdictContext;
  /** The role slots, by name; the keeper fills one (its payer) and seals the rest. */
  wallets: Readonly<Record<string, { pkh: string; address: string }>>;
  now(): Promise<number>;
  /** Build with `payer`'s wallet, sign with it and the `signers` roles, submit, and wait until the transaction is visible. */
  send(payer: string, actions: Action | Action[] | TxPart[], signers?: string[]): Promise<BuiltTx>;
}

/** The keeper's public identity: its payment key, its address, and the hosted resolver that key derives. */
export type KeeperIdentity = { keyHash: string; address: string; resolver: HostedResolver };

/** How a guarded send builds, signs and submits (a host's provider, or the practice ledger). */
export type SendPath = {
  /** The role slot the keeper pays and signs as; every other slot is refused. */
  slot: string;
  /** Who the keeper is, in a refusal ("the hosted keeper"). */
  who: string;
  /** The parts of `actions`. */
  parts(actions: Action | Action[] | TxPart[]): TxPart[];
  /** Build `parts`, paid from `payer`. */
  build(parts: TxPart[], payer: { changeAddress: string; utxos: AnyUtxo[] }): Promise<BuiltTx>;
  /** Sign with the keeper's key; null in a dry run with no key. */
  sign: ((built: BuiltTx) => Promise<void>) | null;
  /** Submit and wait until the transaction is visible. */
  submit(built: BuiltTx): Promise<void>;
  /** What a failed submit says of the transaction: "refused" (not taken) or "unknown" (it may be on its way); null for an error that is not a submit's. */
  outcome(e: unknown): { outcome: "refused" | "unknown" } | null;
  /** The provider's own words for a failure. */
  cause(e: unknown): string;
};

/**
 * A send that goes through `guard` (see the note at the top of hosted.ts):
 * it pays and signs only as the keeper, submits nothing in a dry run, keeps
 * the caps, pays from what the guard knows, writes the pass's id into every
 * transaction, and stops the pass on a conflict or an unknown outcome.
 */
export function guardedSend(guard: Guard, path: SendPath): KeeperRuntime["send"] {
  return async (payer, actions, signers = []) => {
    const asked = [...new Set([payer, ...signers])].filter((r) => r !== path.slot);
    if (asked.length > 0) throw new Error(`${MARK.refused} ${path.who} signs only as itself, not as ${asked.join(", ")}`);
    if (guard.opts.dryRun || path.sign === null) throw new Error(`${MARK.dryRun} a dry run submits nothing`);
    guard.open();
    const built = await path.build([...path.parts(actions), guard.tag()], await guard.payer());
    const cost = guard.admit(built);
    await path.sign(built);
    try {
      await path.submit(built);
    } catch (e) {
      const text = `${e instanceof Error ? e.message : String(e)} ${path.cause(e)}`;
      if (path.outcome(e)?.outcome === "refused") {
        // Not taken. An input already spent means another pass got there sooner.
        if (SPENT_INPUT.test(text)) {
          guard.stop("conflict", `the ledger refused ${built.txHash}: an input was already spent, so another pass is at work`);
          throw new Error(`${MARK.conflict} ${guard.stopped!.reason}`, { cause: e });
        }
        throw e;
      }
      guard.reserve(built, cost, text.split("\n")[0]!.slice(0, 160));
      throw new Error(`${MARK.unknown} ${guard.stopped!.reason}`, { cause: e });
    }
    guard.record(built, cost);
    return built;
  };
}

// ------------------------------------------------------------------ registry

/** One thing a job did or found, as one line of the log and one row of the summary. */
export type PassEvent = {
  /** The market, bond or poll it is about. */
  target?: string;
  action: string;
  txHash?: string;
  note?: string;
  /**
   * "alert": an operator must look (a step failed; the pass fails); "warn":
   * worth a look, and the pass does not fail; "skip": not done this pass, and
   * no fault.
   */
  level?: "alert" | "warn" | "skip";
};

/** What a job sees. `rt.send` is guarded: it pays as the keeper only, within the caps, and never in a dry run. */
export type KeeperContext = {
  rt: KeeperRuntime;
  /** The role slot to pay with: the keeper's own (keeper-node.ts KEEPER_SLOT on a host). */
  payer: string;
  /** The keeper's public identity, from KEEPER_MNEMONIC or the record; null when neither names one. */
  keeper: KeeperIdentity | null;
  dryRun: boolean;
  ttlMs: number;
  network: string;
  /** deployments/ (tests use their own). */
  dir?: string;
  /** The pass's caps (a job reads `maxOthers`). */
  caps: Caps;
  /** The markets the operator recorded for the keeper (KeeperRecord `markets`): served before any other. */
  recorded: ReadonlySet<string>;
  /** The markets on chain, read once per submission (refreshed after every transaction the pass makes). */
  markets(): Promise<MarketUtxo[]>;
  /** Price sources for the ADA/USD question (tests stub them). */
  observe?: (at: number) => Promise<Observation>;
  /**
   * Why the price sources cannot be asked for an observation minute now, or
   * null when they can. Practice mode sets it: its clock is not the sources'
   * (spec §10, PM10). Unset on a host.
   */
  served?: (at: number) => string | null;
};

/**
 * A keeper job. To add one, append an entry to the list in keepers/job-set.ts.
 * It must use only `ctx.rt.send` to submit and pay as `ctx.payer` (the
 * guarded runtime refuses any other role, the deployer's included: every
 * other slot is sealed), need no key but the keeper's, honour `ctx.dryRun`
 * (report "would …" and send nothing), act only when a step is due, so that
 * a pass run again finds nothing to do, and serve the markets in
 * `ctx.recorded` ahead of others, taking at most `ctx.caps.maxOthers` steps for markets
 * the operator did not record.
 */
export type KeeperJob = {
  /** Short and unique: `--jobs` selects by it, the log and the summary print it. */
  name: string;
  /** What the job may do, in one sentence (docs/keeper.md lists them). */
  may: string;
  /** Null when the job applies on this network now; otherwise why not (a missing record, no identity). */
  applies(ctx: KeeperContext): Promise<string | null> | string | null;
  /** One round of the job's work. */
  run(ctx: KeeperContext): Promise<PassEvent[]>;
};

export type JobReport = { name: string; may: string; skipped?: string; events: PassEvent[] };

export type PassReport = {
  network: string;
  dryRun: boolean;
  startedAt: string;
  finishedAt: string;
  keeper: { address: string; keyHash: string; source: "KEEPER_MNEMONIC" | "record" | "practice" } | null;
  provider: string;
  caps: Caps;
  balance: bigint | null;
  txs: SentTx[];
  spent: bigint;
  jobs: JobReport[];
  /** Why the pass stopped early or did nothing (low balance, a cap, another pass), if it did. */
  stopped: string | null;
  status: "ok" | "failed" | "skipped";
};

export function fmtAda(lovelace: bigint): string {
  const neg = lovelace < 0n;
  const v = neg ? -lovelace : lovelace;
  const frac = (v % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${v / 1_000_000n}${frac ? `.${frac}` : ""} tADA`;
}

/** A transaction's page on a public explorer, when the network has one. */
export function explorerTx(network: string, txHash: string): string | null {
  if (network === "preprod" || network === "preview") return `https://${network}.cardanoscan.io/transaction/${txHash}`;
  return null;
}

/** One event as the guard's markers say it: a cap, the deadline or another pass is a skip, the rest of a failure an alert. */
export function classify(e: PassEvent): PassEvent {
  const text = `${e.action} ${e.note ?? ""}`;
  if (text.includes(MARK.cap)) return { ...e, action: "not submitted (cap reached)", level: "skip" };
  if (text.includes(MARK.deadline)) return { ...e, action: "not submitted (the pass reached its deadline)", level: "skip" };
  if (text.includes(MARK.conflict)) return { ...e, action: "not submitted (another pass is at work)", level: "skip" };
  if (e.action === "failed" || e.action.startsWith("failed")) return { ...e, level: "alert" };
  return e;
}

/** What happened, as the summary's "What happened" cell says it: a flag for an alert or a warning, the action, the note. */
export function eventText(e: PassEvent): string {
  const flag = e.level === "alert" ? "**alert**: " : e.level === "warn" ? "**warning**: " : "";
  return `${flag}${e.action}${e.note ? ` (${e.note})` : ""}`;
}

export function eventLine(job: string, e: PassEvent, network: string, at: Date): string {
  const stamp = at.toISOString().slice(0, 19) + "Z";
  const what = e.level === "alert" ? `ALERT ${e.action}` : e.level === "warn" ? `WARN ${e.action}` : e.action;
  const target = e.target ? `${e.target.slice(0, 16)}…` : "-";
  const tx = e.txHash ? `  tx ${e.txHash}${explorerTx(network, e.txHash) ? `  ${explorerTx(network, e.txHash)}` : ""}` : "";
  return `${stamp}  ${job.padEnd(13)} ${target.padEnd(18)} ${what}${e.note ? ` (${e.note})` : ""}${tx}`;
}

/** The options of one pass (see `runPass`). */
export type PassOptions = {
  rt: KeeperRuntime;
  guard: Guard;
  jobs: readonly KeeperJob[];
  keeper: KeeperIdentity | null;
  keeperSource: "KEEPER_MNEMONIC" | "record" | "practice" | null;
  /** The role slot the keeper pays as (`ctx.payer`). */
  payer: string;
  dryRun: boolean;
  ttlMs: number;
  network: string;
  provider: string;
  dir?: string;
  /** The markets the operator recorded for the keeper (KeeperRecord `markets`). */
  recorded?: Iterable<string>;
  /** Where the markets come from (default: the chain, `listMarkets`; tests stub it). */
  listMarkets?: () => Promise<MarketUtxo[]>;
  observe?: (at: number) => Promise<Observation>;
  served?: (at: number) => string | null;
  /** Error text as it may be shown: a host scrubs provider URLs, keys and mnemonics (node.ts safeErrorText). */
  scrubText: (text: string) => string;
  log?: (line: string) => void;
  clock?: () => Date;
};

/**
 * One pass: list the keeper's balance, refuse to act below the minimum, then
 * run each job that applies, in order, until the guard stops the pass.
 */
export async function runPass(opts: PassOptions): Promise<PassReport> {
  const clock = opts.clock ?? (() => new Date());
  const log = opts.log ?? (() => {});
  const safe = opts.scrubText;
  const scrub = (e: PassEvent): PassEvent => (e.note === undefined ? e : { ...e, note: safe(e.note) });
  const { guard, rt } = opts;
  const startedAt = clock().toISOString();
  const report: PassReport = {
    network: opts.network,
    dryRun: opts.dryRun,
    startedAt,
    finishedAt: startedAt,
    keeper: opts.keeper && opts.keeperSource ? { address: opts.keeper.address, keyHash: opts.keeper.keyHash, source: opts.keeperSource } : null,
    provider: opts.provider,
    caps: guard.opts.caps,
    balance: null,
    txs: guard.txs,
    spent: 0n,
    jobs: [],
    stopped: null,
    status: "ok",
  };
  const done = (): PassReport => {
    report.finishedAt = clock().toISOString();
    report.spent = guard.spent;
    if (guard.stopped && !report.stopped) report.stopped = safe(guard.stopped.reason);
    if (report.jobs.some((j) => j.events.some((e) => e.level === "alert"))) report.status = "failed";
    return report;
  };

  report.balance = await guard.start();
  if (report.balance !== null && report.balance < guard.opts.caps.minBalance) {
    const why = `the keeper holds ${fmtAda(report.balance)}, under its minimum of ${fmtAda(guard.opts.caps.minBalance)}: fund ${opts.keeper?.address ?? "it"}`;
    if (!opts.dryRun) {
      log(`${clock().toISOString().slice(0, 19)}Z  ALERT low balance: ${why}`);
      report.stopped = why;
      report.status = "failed";
      return done();
    }
    // A dry run (CI's on every push) warns: the live pass is the one that fails, and turns its run red.
    log(`${clock().toISOString().slice(0, 19)}Z  WARN low balance: ${why}; a live pass would do nothing and fail`);
    report.jobs.push({ name: "balance", may: "check the keeper's balance", events: [{ action: "low balance", note: `${why}; a live pass would do nothing and fail`, level: "warn" }] });
  }

  let memo: { version: number; markets: Promise<MarketUtxo[]> } | null = null;
  const ctx: KeeperContext = {
    rt,
    payer: opts.payer,
    keeper: opts.keeper,
    dryRun: opts.dryRun,
    ttlMs: opts.ttlMs,
    network: opts.network,
    dir: opts.dir,
    caps: guard.opts.caps,
    recorded: new Set(opts.recorded ?? []),
    observe: opts.observe,
    served: opts.served,
    markets: () => {
      if (memo === null || memo.version !== guard.version) {
        memo = { version: guard.version, markets: opts.listMarkets ? opts.listMarkets() : listMarkets(rt.provider, rt.scripts) };
      }
      return memo.markets;
    },
  };

  for (const job of opts.jobs) {
    const entry: JobReport = { name: job.name, may: job.may, events: [] };
    report.jobs.push(entry);
    if (guard.stopped) {
      entry.skipped = `not run: ${safe(guard.stopped.reason)}`;
      log(eventLine(job.name, { action: entry.skipped, level: "skip" }, opts.network, clock()));
      continue;
    }
    try {
      const why = await job.applies(ctx);
      if (why !== null) {
        entry.skipped = safe(why);
        log(eventLine(job.name, { action: "does not apply", note: entry.skipped, level: "skip" }, opts.network, clock()));
        continue;
      }
      entry.events = (await job.run(ctx)).map(scrub).map(classify);
    } catch (e) {
      entry.events.push(classify(scrub({ action: "failed", note: (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 300) })));
    }
    if (entry.events.length === 0) log(eventLine(job.name, { action: "nothing to do" }, opts.network, clock()));
    for (const e of entry.events) log(eventLine(job.name, e, opts.network, clock()));
  }
  return done();
}

// ------------------------------------------------------------------ summary

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

/** The pass as Markdown, for GITHUB_STEP_SUMMARY or a file. */
export function summaryMarkdown(r: PassReport): string {
  const out: string[] = [];
  const mode = r.dryRun ? "dry run (nothing submitted)" : "live";
  out.push(`## Verdict keeper pass: ${r.network}, ${r.startedAt.slice(0, 16).replace("T", " ")} UTC`);
  out.push("");
  const status = { ok: "done", failed: "**failed**", skipped: "skipped" }[r.status];
  out.push(`Status: ${status}. Mode: ${mode}. Provider: ${r.provider}.`);
  if (r.keeper) {
    const from = { record: "the deployment record", KEEPER_MNEMONIC: "KEEPER_MNEMONIC", practice: "a throwaway practice key" }[r.keeper.source];
    out.push(`Keeper: \`${r.keeper.address}\` (key hash \`${r.keeper.keyHash}\`, from ${from}).`);
  } else {
    out.push("Keeper: no identity (no KEEPER_MNEMONIC, and the deployment record holds the placeholder).");
  }
  const bal = r.balance === null ? "unknown" : fmtAda(r.balance);
  out.push(
    `Balance at the start: ${bal}; minimum ${fmtAda(r.caps.minBalance)}. ` +
      `Caps: ${r.caps.maxTx} transaction(s), ${fmtAda(r.caps.maxLovelace)}, ${r.caps.maxOthers} market(s) per job that the operator did not record. ` +
      `Used: ${r.txs.length} transaction(s), ${fmtAda(r.spent)}.`,
  );
  if (r.stopped) out.push("", `Stopped: ${r.stopped}.`);
  const rows = r.jobs.flatMap((j) => j.events.map((e) => ({ job: j.name, e })));
  out.push("");
  if (rows.length === 0) {
    out.push("Nothing to do.");
  } else {
    out.push("| Job | Item | What happened | Transaction |", "|---|---|---|---|");
    for (const { job, e } of rows) {
      const link = e.txHash ? (explorerTx(r.network, e.txHash) ? `[\`${e.txHash.slice(0, 12)}…\`](${explorerTx(r.network, e.txHash)})` : `\`${e.txHash}\``) : "";
      out.push(`| ${job} | ${e.target ? `\`${e.target.slice(0, 16)}…\`` : ""} | ${cell(eventText(e))} | ${link} |`);
    }
  }
  out.push("", "| Job | May | This pass |", "|---|---|---|");
  for (const j of r.jobs) {
    const pass = j.skipped ?? (j.events.length === 0 ? "nothing to do" : `${j.events.length} item(s)`);
    out.push(`| ${j.name} | ${cell(j.may)} | ${cell(pass)} |`);
  }
  return `${out.join("\n")}\n`;
}
