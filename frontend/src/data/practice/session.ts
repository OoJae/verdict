// Practice mode: the whole app on a private copy of preprod held in this tab.
//
// A session opens a practice ledger (verdict-off-chain's PracticeLedger, on
// Scalus) from the committed snapshot of the live deployment, gives the user a
// throwaway wallet with test ADA and tUSD that exist only there, and runs an
// ordinary ChainClient on it, so every screen works unchanged: transactions
// are built by the same SDK, and the ledger checks them with the same compiled
// validators, by real Plutus evaluation. The clock moves only when asked to:
// to the moment a market's trading closes, its result may be proposed, it is
// final, or its claim deadline passes. While the practice keeper is on
// (./keeper.ts), the hosted keeper's pass runs on the way, so the steps anyone
// may take get taken as on preprod.
//
// Nothing here reaches a network. Loaded lazily (see ./index.ts): Scalus's
// ledger and the snapshot stay out of the main bundle until practice starts.

import { message } from "@meshsdk/core";
import {
  type Challenge,
  adaUsdQuestion,
  adaUsdTimeline,
  createMarketParts,
  creationLines,
  type DeploymentRecord,
  getMarket,
  isCanonicalPool,
  listPools,
  type MarketUtxo,
  type Outcome,
  parseSnapshot,
  type PracticeCheck,
  PracticeLedger,
  type PracticeSnapshot,
  PracticeWallet,
  proposeResolutionParts,
  hostedResolverCredential,
  questionText,
  readConfig,
  type Resolver,
  scriptsFromRecord,
  snapshotGaps,
  standFrom,
  sweepParts,
  tusdClass,
} from "verdict-off-chain";

import { type LoadedAttestor, loadAttestor } from "../chain/attestor";
import { ChainClient, CLAIM_MS, PRACTICE_WALLET_ONLY } from "../chain/ChainClient";
import { type LoadedDispute, loadDispute } from "../chain/dispute";
import { questionIndex, sha256Hex } from "../chain/questions";
import { type ActionContext, type CreatedMarket, type CreateMarketRequest, VerdictError } from "../client";
import { parseStage, type StageMarket } from "../stage";
import { type KeeperRun, PracticeKeeper, type PracticeKeeperOptions } from "./keeper";
import { MOMENT_LABEL, type PracticeMoment } from "./labels";
import { markPracticeKeeper } from "./marks";
import type { Hex, PosixMs, TxHash } from "../types";

/** The records a session is built from (deployments/*.json, as committed). */
export interface PracticeRecords {
  deployment: DeploymentRecord;
  dispute?: unknown;
  attestor?: unknown;
  questions?: unknown;
  stage?: unknown;
  /** deployments/<network>.keeper.json: the markets the operator recorded for the hosted keeper. */
  keeper?: unknown;
}

export interface PracticeOptions {
  /** The snapshot (deployments/practice/<network>.json), parsed or raw. */
  snapshot: unknown;
  records: PracticeRecords;
  /** Test ADA the wallet starts with, in lovelace (default 10 000 ADA). */
  ada?: bigint;
  /** tUSD the wallet gets from the faucet at the start, in base units (default 1 000 tUSD). */
  tusd?: bigint;
  /** The wallet's key, 32 bytes hex (default: a fresh one). */
  key?: string;
  /** Called after every transaction the ledger applies. */
  onSettled?: (txHash: TxHash) => void;
  /**
   * The practice keeper (./keeper.ts): on or off at the start (default on),
   * and, for tests, its price sources, its clock of real time and its key.
   */
  keeper?: Pick<PracticeKeeperOptions, "enabled" | "observe" | "realNow" | "key" | "ada" | "jobs">;
}

/** Who proposes the result of a market opened in practice. */
export type PracticeResolver = "wallet" | "keeper";

/**
 * The moments of a market's life the clock can jump to (ms). A moment still
 * ahead is its time; one that has come and still holds is now (jumping to it
 * leaves the clock where it is); null when it does not apply to the market's
 * status or has passed for good.
 */
export interface PracticeMoments {
  /** Trading closes: the millisecond after the cutoff. */
  tradingCloses: PosixMs | null;
  /** A result may be proposed (resolve_after). */
  proposal: PosixMs | null;
  /**
   * The result is final: a proposal's finalize_after; for a disputed market,
   * the moment anyone may let the proposal stand (the last third of the window).
   */
  final: PosixMs | null;
  /** The claim deadline has passed: unclaimed collateral can be swept. */
  claimDeadline: PosixMs | null;
}

export type { PracticeMoment };

export const DEFAULT_ADA = 10_000_000_000n;
export const DEFAULT_TUSD = 1_000_000_000n;

/** A wallet of the session and the action context that acts with it. */
export interface PracticeAccount {
  wallet: PracticeWallet;
  ctx: ActionContext;
}

export class PracticeSession {
  private readonly made: PracticeAccount[];

  private constructor(
    readonly ledger: PracticeLedger,
    readonly client: ChainClient,
    /** The wallet the session starts with. */
    readonly account: PracticeAccount,
    readonly snapshot: PracticeSnapshot,
    readonly deployment: DeploymentRecord,
    private readonly options: PracticeOptions,
    /** The practice keeper: its own wallet, its switch, and what its passes did. */
    readonly keeper: PracticeKeeper,
  ) {
    this.made = [account];
  }

  /** Every wallet of the session, oldest to newest: the accounts the app can act as. */
  get accounts(): readonly PracticeAccount[] {
    return this.made;
  }

  /** Open the ledger, fund a fresh wallet, and mint its tUSD through the real faucet. */
  static async start(options: PracticeOptions): Promise<PracticeSession> {
    const snapshot = parseSnapshot(options.snapshot);
    const deployment = options.records.deployment;
    if (deployment.network !== snapshot.network) {
      throw new VerdictError(`The practice snapshot is of ${snapshot.network}, the deployment record of ${deployment.network}.`);
    }
    const gaps = snapshotGaps(snapshot, deployment);
    if (gaps.length > 0) throw new VerdictError(`The practice snapshot lacks ${gaps.join(", ")}. Run \`just practice-snapshot\`.`);
    const ledger = await PracticeLedger.open(snapshot);
    const network = snapshot.network;
    const outcome = deployment.hashes.outcome;
    let dispute: LoadedDispute | null | undefined;
    let attestor: LoadedAttestor | null | undefined;
    const r = options.records;
    const keeper = await PracticeKeeper.create(ledger, {
      ...options.keeper,
      deployment,
      dispute: r.dispute,
      questions: r.questions,
      keeperRecord: r.keeper,
    });
    const keeperRecord = keeper.record();
    markPracticeKeeper(keeper.identity.keyHash);
    // The session's wallets, once it exists: markets they resolve are practice markets, not unknown keys.
    let keys: () => readonly string[] = () => [];
    const client = new ChainClient({
      provider: ledger,
      network,
      deployment,
      mode: "practice",
      now: () => ledger.now(),
      evaluator: ledger,
      questions: () => questionIndex(r.questions ?? []),
      stage: (): StageMarket[] => parseStage(r.stage),
      dao: () => null,
      attestor: () => (attestor ??= r.attestor ? loadAttestor(r.attestor, network, outcome) : null),
      dispute: () => (dispute ??= r.dispute ? loadDispute(r.dispute, network, outcome) : null),
      practiceKeys: () => keys(),
      // Markets naming the practice keeper's resolver are keeper-resolved, as the hosted keeper's are on preprod.
      keeper: () => keeperRecord,
      onSettled: options.onSettled,
      // Only the session's own wallets sign: never a connected wallet.
      acceptsWallet: (w) => w instanceof PracticeWallet,
    });
    const session = new PracticeSession(
      ledger,
      client,
      await PracticeSession.account(ledger, options.ada ?? DEFAULT_ADA, options.key),
      snapshot,
      deployment,
      options,
      keeper,
    );
    keys = () => session.accounts.map((a) => a.wallet.pkh);
    const tusd = options.tusd ?? DEFAULT_TUSD;
    if (tusd > 0n) await client.faucet(session.account.ctx, { amount: tusd });
    return session;
  }

  private static async account(ledger: PracticeLedger, ada: bigint, key?: string): Promise<PracticeAccount> {
    const wallet = await PracticeWallet.create(ledger, key);
    if (ada > 0n) ledger.fund(wallet.address, ada);
    return { wallet, ctx: { address: wallet.address, wallet } };
  }

  /** The records the session was built from. */
  get records(): PracticeRecords {
    return this.options.records;
  }

  /** Another throwaway wallet on the same ledger (a counterparty for the book), with test ADA and tUSD. */
  async newAccount(opts: { ada?: bigint; tusd?: bigint } = {}): Promise<PracticeAccount> {
    const a = await PracticeSession.account(this.ledger, opts.ada ?? DEFAULT_ADA);
    const tusd = opts.tusd ?? DEFAULT_TUSD;
    if (tusd > 0n) await this.client.faucet(a.ctx, { amount: tusd });
    this.made.push(a);
    return a;
  }

  /** A fresh session from the same snapshot and records: everything done here is gone. The keeper's switch stays as it is. */
  reset(): Promise<PracticeSession> {
    const keeper = { ...this.options.keeper, enabled: this.keeper.enabled, key: undefined };
    return PracticeSession.start({ ...this.options, snapshot: this.snapshot, key: undefined, keeper });
  }

  // ------------------------------------------------------------- the clock

  now(): PosixMs {
    return this.ledger.now();
  }

  private async marketUtxo(marketId: Hex): Promise<MarketUtxo> {
    const m = await getMarket(this.ledger, scriptsFromRecord(this.deployment), marketId);
    if (!m) throw new VerdictError(`Market ${marketId.slice(0, 8)}… is not in this practice ledger.`);
    return m;
  }

  /** The moments of a market the clock can still jump to. */
  async moments(marketId: Hex): Promise<PracticeMoments> {
    const d = (await this.marketUtxo(marketId)).datum;
    const now = this.now();
    // `from` ahead: its time. Reached and before `until` (exclusive): now. Otherwise null.
    const due = (from: number | null, until = Infinity): number | null => {
      if (from === null) return null;
      if (from > now) return from;
      return now < until ? now : null;
    };
    const open = d.status.kind === "Open";
    const closes = d.claimDeadline + 1;
    let final: number | null = null;
    if (d.status.kind === "Proposed") final = due(d.status.finalizeAfter, closes);
    else if (d.status.kind === "Disputed") final = due(standFrom(d), d.status.decideBy);
    return {
      tradingCloses: open ? due(d.cutoff + 1, closes) : null,
      proposal: open ? due(d.resolveAfter, d.resolutionTimeout) : null,
      final,
      claimDeadline: due(closes),
    };
  }

  /**
   * Move the clock forward: to a time (ms), or to a moment of a market. The
   * clock never goes back; a moment that has passed for good throws. While
   * the keeper is on, its passes run on the way and at the time reached
   * (PM9); `keeperRuns` lists them.
   */
  async jumpTo(target: PosixMs | PracticeMoment, marketId?: Hex): Promise<PosixMs> {
    let t: number;
    if (typeof target === "number") t = target;
    else {
      if (!marketId) throw new VerdictError("Name the market whose moment to jump to.");
      const at = (await this.moments(marketId))[target];
      if (at === null) throw new VerdictError(`${MOMENT_LABEL[target]} does not apply to that market now.`);
      t = at;
    }
    if (t < this.now()) throw new VerdictError("The practice clock only moves forward.");
    this.keeperRuns = await this.keeper.walkTo(t);
    this.keeperCut = this.keeper.lastWalkCut;
    return this.now();
  }

  /** The keeper's passes during the last move of the clock (none while it is off), or the one last asked for. */
  keeperRuns: KeeperRun[] = [];
  /** Whether that move reached the keeper's limit of passes (WALK_MAX_PASSES) before the time asked. */
  keeperCut = false;

  /** One keeper pass now, on demand ("Run the keeper"), whether or not the switch is on. */
  async runKeeper(): Promise<KeeperRun> {
    const run = await this.keeper.run("asked");
    this.keeperRuns = [run];
    this.keeperCut = false;
    return run;
  }

  // ------------------------------------------------- steps the app leaves to the CLI

  /** The observation minute of a market opened now with these windows (its cutoff), or null without the settings. */
  async observationOf(req: Pick<CreateMarketRequest, "tradingMs" | "resolutionMs">): Promise<PosixMs | null> {
    const settings = await readConfig(this.ledger, scriptsFromRecord(this.deployment));
    if (!settings) return null;
    return adaUsdTimeline(settings.datum.current, this.now(), { tradingMs: req.tradingMs, resolutionMs: req.resolutionMs, claimMs: CLAIM_MS }).cutoff;
  }

  /**
   * Open an ADA/USD market, so the whole life of a market can be practiced.
   * Its resolver is the acting wallet's own key, so the wallet proposes the
   * result itself; or, with `resolver: "keeper"`, the practice keeper's
   * hosted resolver, which only a market whose observation minute the price
   * sources serve may name (PM10). The terms are those of `createMarket` on
   * the chain.
   */
  async createMarket(ctx: ActionContext, req: CreateMarketRequest, opts: { resolver?: PracticeResolver } = {}): Promise<CreatedMarket> {
    const threshold = req.threshold.trim();
    if (!/^[0-9]{1,6}(\.[0-9]{1,6})?$/.test(threshold) || Number(threshold) <= 0) {
      throw new VerdictError("Enter the threshold in USD per ADA, like 0.4500.");
    }
    const wallet = this.walletOf(ctx);
    const byKeeper = opts.resolver === "keeper";
    let marketId = "";
    const txHash = await this.client.runAction(ctx, ["outcome"], async (v, now) => {
      const settings = await readConfig(this.ledger, v.scripts);
      if (!settings) throw new VerdictError("The market settings (S_M) UTxO is not in the practice ledger.");
      const timeline = adaUsdTimeline(settings.datum.current, now, { tradingMs: req.tradingMs, resolutionMs: req.resolutionMs, claimMs: CLAIM_MS });
      // The keeper answers only from prices the sources serve: never a minute ahead of real time, or one Kraken has dropped.
      const unanswerable = byKeeper ? this.keeper.cannotAnswer(timeline.cutoff) : null;
      if (unanswerable !== null) {
        throw new VerdictError(`The practice keeper cannot resolve a market observed at ${new Date(timeline.cutoff).toISOString().slice(0, 16).replace("T", " ")} UTC: ${unanswerable}.`);
      }
      // The question says how a wrong proposal is stopped, as the config's guardian does (data/guardian.ts).
      const g = settings.datum.current.guardian;
      const disputeHash = loadDispute(this.options.records.dispute, this.ledger.network, this.deployment.hashes.outcome)?.record.hash ?? null;
      const challenge: Challenge = g.kind === "script" && disputeHash !== null && g.hash === disputeHash ? "dispute" : "veto";
      const question = adaUsdQuestion(threshold, timeline.cutoff, challenge);
      const questionHash = await sha256Hex(questionText(question));
      // Any of the wallet's UTxOs names the market; an ADA-only one keeps the change simple.
      const own = await wallet.getUtxos();
      const seed = own.find((u) => u.output.amount.length === 1) ?? own[0];
      if (!seed) throw new VerdictError("The practice wallet has no UTxO to seed the market with.");
      const resolver: Resolver = byKeeper
        ? { kind: "single", credential: hostedResolverCredential(this.keeper.identity.resolver) }
        : { kind: "single", credential: { kind: "key", hash: wallet.pkh } };
      const made = createMarketParts(v, {
        seed,
        settings,
        terms: {
          questionHash,
          collateral: tusdClass(v.scripts),
          unit: settings.datum.current.minUnit > 2_000_000n ? settings.datum.current.minUnit : 2_000_000n,
          ...timeline,
          resolver,
          creator: ctx.address,
        },
        now,
        // The keeper's resolver is the native script its own key derives: known, not an arbitrary script.
        knownScriptResolvers: byKeeper ? [this.keeper.identity.resolver.hash] : [],
      });
      marketId = made.marketId;
      const lines = creationLines({ marketId, questionHash, terms: { threshold, observeAt: timeline.cutoff } });
      return { ...made, parts: [...made.parts, message({ text: lines })] };
    });
    // The visitor opened it for the keeper: served ahead of others, as the operator's markets are on preprod.
    if (byKeeper) this.keeper.open(marketId);
    return { txHash, marketId };
  }

  /** Propose a market's result as its resolver (the acting wallet's key). */
  async propose(ctx: ActionContext, marketId: Hex, outcome: Outcome): Promise<TxHash> {
    const wallet = this.walletOf(ctx);
    const m = await this.marketUtxo(marketId);
    const r = m.datum.resolver;
    if (r.kind !== "single" || r.credential.kind !== "key" || r.credential.hash !== wallet.pkh) {
      throw new VerdictError("Only the market's resolver can propose its result, and this wallet is not it.");
    }
    return this.client.runAction(ctx, ["outcome"], (v, now) =>
      proposeResolutionParts(v, { market: m, outcome, auth: { kind: "key", keyHash: wallet.pkh }, now }),
    );
  }

  /** Sweep what is left in a market's pools after its claim deadline, to the protocol and the creator. */
  async sweep(ctx: ActionContext, marketId: Hex): Promise<TxHash> {
    const scripts = scriptsFromRecord(this.deployment);
    const m = await getMarket(this.ledger, scripts, marketId);
    const pools = (await listPools(this.ledger, scripts, marketId)).filter((p) => !m || isCanonicalPool(p, m.datum, scripts));
    if (pools.length === 0) throw new VerdictError("This market has nothing left to sweep.");
    return this.client.runAction(ctx, ["pool"], (v, now) => sweepParts(v, { pools, now }));
  }

  /** A dry run of a signed transaction on a copy of the ledger. */
  check(txHex: string): PracticeCheck {
    return this.ledger.check(txHex);
  }

  private walletOf(ctx: ActionContext): PracticeWallet {
    if (!(ctx.wallet instanceof PracticeWallet)) throw new VerdictError(PRACTICE_WALLET_ONLY);
    return ctx.wallet;
  }
}

export { MOMENT_LABEL };
