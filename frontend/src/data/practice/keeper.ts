// Practice mode's keeper (spec §10, PM8–PM11): the hosted keeper's pass, run
// in this tab against the practice ledger.
//
// It is not a second keeper. The guard, the pass and the jobs are the hosted
// keeper's own (off-chain/src/keepers/pass.ts and job-set.ts, which need no
// Node); only what a host holds differently is supplied here: the records
// the app bundles in place of the files under deployments/, a throwaway
// practice wallet in place of KEEPER_MNEMONIC, and the practice ledger in
// place of a provider. A pass is bounded as a hosted pass is (DEFAULT_CAPS,
// PASS_DEADLINE_MS).
//
// On preprod a pass runs every 10 minutes (.github/workflows/keeper.yml). The
// practice clock moves only when asked, so when it moves the keeper runs a
// pass at each moment on the way at which one of its steps may fall due
// (`dueMoments`), then one at the time the clock reached (PM9). Each pass
// decides for itself what is due, exactly as on preprod, so a step whose
// window opens and closes inside the jump (a disputed proposal let stand) is
// taken inside it. Practice takes a step at the moment it falls due, where
// preprod's schedule takes it up to 10 minutes later, or misses a window
// shorter than that.
//
// It proposes only where the price sources can answer (PM10). The practice
// clock is not the sources' clock: a minute the practice clock has passed may
// still be ahead in real time, or so far back that Kraken no longer serves it.
// It asks the sources only for a minute that ended at least 10 minutes ago in
// real time and that Kraken still serves; for any other minute it proposes
// nothing and says why. So practice never invents a price, and never reads a
// close Kraken has dropped as the void rule's "no candle".

import { type BuiltTx, TxBuilder, type TxPart } from "@meshsdk/core";
import {
  type Action,
  compose,
  type DeploymentRecord,
  type DisputeScripts,
  disputeScripts,
  hostedResolver,
  KRAKEN_HISTORY_MS,
  krakenCovers,
  listBonds,
  listMarkets,
  listPools,
  type MarketUtxo,
  type Observation,
  observe as observeSources,
  type PracticeLedger,
  PracticeWallet,
  type QuestionDoc,
  refsFromRecord,
  resolvedBy,
  scriptsFromRecord,
  standFrom,
  type VerdictContext,
} from "verdict-off-chain";

import { type KeeperEnv, keeperJobs } from "../../../../off-chain/src/keepers/job-set";
import {
  DEFAULT_CAPS,
  Guard,
  guardedSend,
  type KeeperIdentity,
  type KeeperJob,
  type KeeperRuntime,
  PASS_DEADLINE_MS,
  type PassEvent,
  type PassReport,
  runPass,
  type SendPath,
} from "../../../../off-chain/src/keepers/pass";
import { questionsByHash } from "../../../../off-chain/src/keepers/resolver";
import { loadDispute } from "../chain/dispute";
import type { KeeperRecord } from "../chain/keeper";

const MIN = 60_000;

/** Test ADA the keeper's wallet starts with: enough for many passes, well over the pass's 20 tADA minimum. */
export const KEEPER_ADA = 1_000_000_000n;

/** The role slot the practice keeper pays and signs as; it asks for no other. */
export const KEEPER_SLOT = "keeper";

/** How long a keeper transaction stays valid, as `just keeper`'s default (--ttl 2m). */
const TTL_MS = 120_000;

/** On preprod a pass starts every 10 minutes (keeper.yml's cron); work a pass leaves waits for the next. */
export const SCHEDULE_MS = 10 * MIN;

/** The most passes one move of the clock runs; past it the keeper jumps to the time asked and runs one there. */
export const WALK_MAX_PASSES = 48;

/**
 * How long after an observation minute, in real time, the keeper starts
 * asking the sources for it: the wait after which a preprod keeper reads a
 * missing candle as "none" (keepers/resolver.ts `assess`).
 */
export const SOURCE_GRACE_MS = 10 * MIN;

/** Why the keeper does not ask the sources for a minute that real time has not passed by SOURCE_GRACE_MS. */
export const NO_PRICE_YET = "the sources have no price for that minute yet";

/** Why it does not ask for a minute Kraken no longer serves. */
export const KRAKEN_GONE =
  "Kraken no longer serves that minute (it keeps about 12 hours of 1-minute candles), so practice cannot read its close";

/** Why the DAO job does not apply in practice. */
export const NO_DAO_IN_PRACTICE = "the practice snapshot does not carry the DAO's state";

/** Room a market opened for the keeper needs before Kraken drops its minute, so there is time to move the clock. */
export const ANSWER_MARGIN_MS = 60 * MIN;

/** What started a pass: the practice clock moving, or a visitor asking. */
export type KeeperTrigger = "clock" | "asked";

/** One pass the practice keeper ran. */
export interface KeeperRun {
  /** The practice time it ran at (ms). */
  at: number;
  trigger: KeeperTrigger;
  report: PassReport;
}

/** One thing the keeper did or found, as the activity list shows it: a row of the hosted keeper's run summary. */
export interface KeeperAction {
  /** The practice time of the pass that did or found it (ms); a finding seen again moves to the later pass. */
  at: number;
  job: string;
  event: PassEvent;
}

/** What a session hands the keeper. */
export interface PracticeKeeperOptions {
  deployment: DeploymentRecord;
  /** deployments/<network>.dispute.json, as committed. */
  dispute?: unknown;
  /** deployments/<network>.questions.json, as committed. */
  questions?: unknown;
  /** deployments/<network>.keeper.json, as committed: its recorded markets are served ahead of others, as on preprod. */
  keeperRecord?: unknown;
  /** Test ADA the keeper's wallet starts with (default KEEPER_ADA). */
  ada?: bigint;
  /** The keeper's key, 32 bytes hex (default: a fresh one). */
  key?: string;
  /** On or off at the start (default on). */
  enabled?: boolean;
  /** The price sources (default: Kraken and Coinbase, fetched as the app's resolution check fetches them). */
  observe?: (at: number) => Promise<Observation>;
  /** Real time, ms (default Date.now): what the sources serve depends on it, not on the practice clock. */
  realNow?: () => number;
  /** The jobs a pass runs (default: the hosted keeper's, `keeperJobs`); tests give their own to try the guard. */
  jobs?: (env: KeeperEnv) => readonly KeeperJob[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const MARKET_ID = /^[0-9a-f]{64}$/;

/** The markets a committed keeper record says the operator opened for the keeper. */
function recordedIn(raw: unknown): string[] {
  if (!isObj(raw) || !Array.isArray(raw.markets)) return [];
  return raw.markets.filter((m): m is string => typeof m === "string" && MARKET_ID.test(m));
}

/** The parts of a send's actions (deploy-node.ts `partsOf`). */
function partsOf(actions: Action | Action[] | TxPart[]): TxPart[] {
  if (Array.isArray(actions) && actions.length > 0 && "kind" in (actions[0] as object)) return actions as TxPart[];
  return compose(...([actions].flat() as Action[]));
}

/** The provider's own words for a failure (deploy-node.ts `causeText`, shortened). */
function causeOf(e: unknown): string {
  const parts: string[] = [];
  let c: unknown = (e as { cause?: unknown } | null)?.cause;
  for (let depth = 0; c !== undefined && c !== null && depth < 5; depth++) {
    parts.push(c instanceof Error ? c.message : String(c));
    c = (c as { cause?: unknown }).cause;
  }
  return parts.join(" <- ");
}

export class PracticeKeeper {
  /** Whether the keeper runs when the clock moves (the switch in the practice bar). */
  enabled: boolean;
  /** Every pass it ran, oldest to newest. */
  readonly runs: KeeperRun[] = [];
  /** What its passes did and found, oldest to newest (see `KeeperAction`). */
  readonly actions: KeeperAction[] = [];
  /** The markets opened in this session with the keeper as resolver (`open`): served ahead of others, as the operator's are on preprod. */
  private readonly opened: string[] = [];
  private recordShown: KeeperRecord | null = null;
  /** Set when the last move of the clock reached WALK_MAX_PASSES. */
  lastWalkCut = false;
  /**
   * When the next scheduled pass is due for work already due or left for
   * later: at the session's start, then 10 minutes after a pass that sent a
   * transaction and left a step it could not take (`leftOver`); null when no
   * work waits.
   */
  private carryAt: number | null;

  private queue: Promise<unknown> = Promise.resolve();
  private readonly jobs: readonly KeeperJob[];
  private readonly realNow: () => number;
  private readonly sources: (at: number) => Promise<Observation>;

  private constructor(
    readonly ledger: PracticeLedger,
    readonly wallet: PracticeWallet,
    readonly identity: KeeperIdentity,
    private readonly base: Omit<KeeperRuntime, "send">,
    private readonly builder: TxBuilder,
    private readonly dispute: DisputeScripts | null,
    private readonly recordedOnPreprod: readonly string[],
    published: Map<string, QuestionDoc>,
    options: PracticeKeeperOptions,
  ) {
    this.enabled = options.enabled ?? true;
    this.carryAt = ledger.now();
    this.realNow = options.realNow ?? Date.now;
    this.sources = options.observe ?? ((at) => observeSources(at));
    const env: KeeperEnv = {
      questions: () => published,
      dispute: () => this.dispute,
      noDao: () => NO_DAO_IN_PRACTICE,
      daoRound: async () => [],
      errorText: (e) => (e instanceof Error ? e.message : String(e)),
    };
    this.jobs = (options.jobs ?? keeperJobs)(env);
  }

  /** A keeper with a throwaway wallet of its own on `ledger`, funded with test ADA. */
  static async create(ledger: PracticeLedger, options: PracticeKeeperOptions): Promise<PracticeKeeper> {
    const wallet = await PracticeWallet.create(ledger, options.key);
    const ada = options.ada ?? KEEPER_ADA;
    if (ada > 0n) ledger.fund(wallet.address, ada);
    const network = ledger.network === "mainnet" ? 1 : 0;
    const identity: KeeperIdentity = { keyHash: wallet.pkh, address: wallet.address, resolver: hostedResolver(wallet.pkh, network) };
    const { deployment } = options;
    const scripts = scriptsFromRecord(deployment);
    const builder = new TxBuilder({ network: ledger.network as "preprod", provider: ledger, evaluator: ledger });
    const ctx: VerdictContext = { scripts, clock: builder, refs: await refsFromRecord(ledger, deployment) };
    const base: Omit<KeeperRuntime, "send"> = {
      network: ledger.network,
      provider: ledger,
      scripts,
      ctx,
      wallets: { [KEEPER_SLOT]: { pkh: wallet.pkh, address: wallet.address } },
      now: async () => ledger.now(),
    };
    // The open-dispute guardian, as a host's disputeOrNull reads it: checked against its record, and registered.
    const loaded = loadDispute(options.dispute, ledger.network, deployment.hashes.outcome);
    let dispute: DisputeScripts | null = null;
    if (loaded?.record.registerTx) {
      const d = disputeScripts(ctx, { arbiter: loaded.record.arbiter, bond: loaded.record.bond });
      if (d.hash === loaded.record.hash && d.address === loaded.record.address) dispute = d;
    }
    let published = new Map<string, QuestionDoc>();
    try {
      published = questionsByHash(Array.isArray(options.questions) ? (options.questions as (string | QuestionDoc)[]) : []);
    } catch {
      // A malformed record publishes nothing; questions still come from the markets' own messages.
    }
    return new PracticeKeeper(ledger, wallet, identity, base, builder, dispute, recordedIn(options.keeperRecord), published, options);
  }

  get address(): string {
    return this.identity.address;
  }

  /**
   * The keeper as the app's client recognises it: markets naming its
   * resolver are keeper-resolved, and those opened for it (`open`) recorded.
   * One object, whose market list grows as markets are opened.
   */
  record(): KeeperRecord {
    const r = this.identity.resolver;
    this.recordShown ??= { network: this.ledger.network, keyHash: r.keyHash, hash: r.hash, rewardAddress: r.rewardAddress, runs: null, markets: this.opened };
    return this.recordShown;
  }

  /** Note a market opened in this session for the keeper: its passes serve it ahead of others. */
  open(marketId: string): void {
    if (MARKET_ID.test(marketId) && !this.opened.includes(marketId)) this.opened.push(marketId);
  }

  /** Whether `m` names this keeper's resolver. */
  resolves(m: MarketUtxo): boolean {
    return resolvedBy(m.datum, this.identity.resolver);
  }

  // ------------------------------------------------------------ the sources

  /**
   * Why the keeper does not ask the price sources for the minute `at` now,
   * or null when it does (PM10). Real time decides, not the practice clock.
   */
  served(at: number): string | null {
    const real = this.realNow();
    if (real < at + SOURCE_GRACE_MS) return NO_PRICE_YET;
    if (!krakenCovers(at, real)) return KRAKEN_GONE;
    return null;
  }

  /**
   * Whether a market observed at `at` can be opened with the keeper as its
   * resolver: the sources serve its minute now, and Kraken will still serve
   * it an hour from now (ANSWER_MARGIN_MS), so there is time to move the
   * clock to its proposal. Null when it can; otherwise why not.
   */
  cannotAnswer(at: number): string | null {
    const why = this.served(at);
    if (why !== null) return why;
    return krakenCovers(at, this.realNow() + ANSWER_MARGIN_MS) ? null : "Kraken stops serving that minute within the hour";
  }

  /** The observation minutes the keeper can answer now, by `cannotAnswer` (ms, inclusive). */
  answerable(): { from: number; to: number } {
    const real = this.realNow();
    return { from: real + ANSWER_MARGIN_MS - (KRAKEN_HISTORY_MS - 15 * MIN), to: real - SOURCE_GRACE_MS };
  }

  /** The sources, asked only for a minute they serve; any other is an error that names why, never a missing candle. */
  private observe = async (at: number): Promise<Observation> => {
    const why = this.served(at);
    if (why !== null) return { kraken: null, coinbase: null, errors: { kraken: why, coinbase: why } };
    return this.sources(at);
  };

  // ------------------------------------------------------------- a pass

  /** Run `work` after every pass and walk already asked for: one ledger, one keeper wallet, one at a time. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** One pass at the practice clock's time now, on demand ("Run the keeper"). It runs whether or not the switch is on. */
  run(trigger: KeeperTrigger = "asked"): Promise<KeeperRun> {
    return this.serial(() => this.pass(trigger));
  }

  private async pass(trigger: KeeperTrigger): Promise<KeeperRun> {
    const ledger = this.ledger;
    const guard = new Guard({
      caps: DEFAULT_CAPS,
      dryRun: false,
      address: this.identity.address,
      keyHash: this.identity.keyHash,
      fetch: (a) => ledger.fetchAddressUTxOs(a),
      deadline: Date.now() + PASS_DEADLINE_MS,
    });
    const wallet = this.wallet;
    const path: SendPath = {
      slot: KEEPER_SLOT,
      who: "the practice keeper",
      parts: partsOf,
      build: (parts, payer) => this.builder.build(parts, { payer }),
      sign: async (built: BuiltTx) => {
        await built.addWitnesses(await wallet.signTx(built.tx, true, false));
      },
      submit: async (built: BuiltTx) => {
        await built.submit();
      },
      // The practice ledger answers at once: a submission it did not apply was not taken.
      outcome: () => ({ outcome: "refused" }),
      cause: causeOf,
    };
    const at = ledger.now();
    const report = await runPass({
      rt: { ...this.base, send: guardedSend(guard, path) },
      guard,
      jobs: this.jobs,
      keeper: this.identity,
      keeperSource: "practice",
      payer: KEEPER_SLOT,
      dryRun: false,
      ttlMs: TTL_MS,
      network: ledger.network,
      provider: "the practice ledger",
      recorded: [...this.opened, ...this.recordedOnPreprod],
      observe: this.observe,
      served: (t) => this.served(t),
      scrubText: (text) => text,
      clock: () => new Date(ledger.now()),
    });
    const run: KeeperRun = { at, trigger, report };
    this.carryAt = report.txs.length > 0 && leftOver(report) ? at + SCHEDULE_MS : null;
    this.runs.push(run);
    this.note(run);
    return run;
  }

  /** Keep what a pass did: every action with its transaction, and each finding once, at the latest pass that found it. */
  private note(run: KeeperRun): void {
    const key = (job: string, e: PassEvent) => `${job}\u0000${e.target ?? ""}\u0000${e.action}\u0000${e.note ?? ""}`;
    for (const j of run.report.jobs) {
      for (const event of j.events) {
        if (!event.txHash) {
          const k = key(j.name, event);
          const seen = this.actions.findIndex((a) => !a.event.txHash && key(a.job, a.event) === k);
          if (seen >= 0) this.actions.splice(seen, 1);
        }
        this.actions.push({ at: run.at, job: j.name, event });
      }
    }
  }

  // ------------------------------------------------------------ the clock

  /**
   * The moments at which one of the keeper's steps may fall due, from the
   * ledger as it is: a claim deadline passing (sweep, a bond's return), a
   * disputed proposal's last third and its decide_by (let it stand, settle
   * its bond), and, on a market naming the keeper, its resolve_after and the
   * minutes after its observation. Some of them need nothing; a pass then
   * finds nothing to do.
   */
  async dueMoments(): Promise<number[]> {
    const { provider, scripts } = this.base;
    const out: number[] = [];
    for (const m of await listMarkets(provider, scripts)) {
      const d = m.datum;
      out.push(d.claimDeadline + 1);
      if (d.status.kind === "Disputed") out.push(standFrom(d)!, d.status.decideBy);
      if (d.status.kind === "Open" && this.resolves(m)) out.push(d.resolveAfter, d.cutoff + MIN, d.cutoff + SOURCE_GRACE_MS);
    }
    if (this.dispute) for (const b of await listBonds(provider, this.dispute)) out.push(b.bond.claimDeadline + 1);
    // A retired market's pools carry their own claim deadline.
    for (const p of await listPools(provider, scripts)) out.push(p.datum.claimDeadline + 1);
    return out;
  }

  /**
   * Move the clock to `target` (ms), the keeper running on the way: a pass
   * at each moment a step may fall due before `target`, then one at `target`
   * (PM9). A pass is also due for work that waits: at the session's start,
   * for the steps already due then, and 10 minutes after a pass that took a
   * step and left more for later (a cap, markets beyond its share), as the
   * next scheduled pass on preprod. A pass of that kind that fell due while
   * the switch was off runs at the start of the next move. With the switch
   * off, the clock just moves.
   */
  walkTo(target: number): Promise<KeeperRun[]> {
    return this.serial(async () => {
      const ledger = this.ledger;
      if (!this.enabled) {
        ledger.jumpTo(target);
        return [];
      }
      const runs: KeeperRun[] = [];
      this.lastWalkCut = false;
      for (;;) {
        const now = ledger.now();
        const ahead = (await this.dueMoments()).filter((t) => t > now);
        if (this.carryAt !== null) ahead.push(Math.max(this.carryAt, now));
        if (ahead.length === 0) break;
        const next = Math.min(...ahead);
        if (next >= target) break;
        if (runs.length >= WALK_MAX_PASSES) {
          this.lastWalkCut = true;
          break;
        }
        if (next > now) ledger.jumpTo(next);
        runs.push(await this.pass("clock"));
      }
      ledger.jumpTo(target);
      runs.push(await this.pass("clock"));
      return runs;
    });
  }
}

/** Whether a pass left a due step for a later one: it stopped at a cap, or markets beyond its share wait. */
export function leftOver(r: PassReport): boolean {
  return r.stopped !== null || r.jobs.some((j) => j.events.some((e) => e.action === "not looked at" || e.action.startsWith("not submitted")));
}
