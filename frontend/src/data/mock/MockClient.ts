// In-memory VerdictClient over demo fixtures. Actions apply the same rules
// as the validators (phase gates, fee, payout) to local state and return a
// simulated transaction hash. Nothing is signed or submitted.

import { adaUsdTimeline, evidenceLines, questionText } from "verdict-off-chain";

import { sha256Hex } from "../chain/questions";
import { allowedActions, mintCostOf, payoutOf, phaseOf } from "../phase";
import type {
  ActionContext,
  Holder,
  BurnRequest,
  CancelOrdersRequest,
  CoverRequest,
  CreatedMarket,
  CreateMarketRequest,
  FaucetRequest,
  MergeRequest,
  MintRequest,
  PlaceOrderRequest,
  RedeemRequest,
  TradeRequest,
  VerdictClient,
  WriteCoverRequest,
} from "../client";
import { VerdictError } from "../client";
import { marketWarnings, sortMarkets } from "../checks";
import { checkWriteCover, coverMatches, coverQtyOf, coverQuoteOf, writeCoverPreviewOf } from "../cover";
import { pollPhaseAt } from "../dao";
import { evidenceFromLines, krakenCovers } from "../resolution";
import type {
  AttestationEvidence,
  DisputeInfo,
  AttestorInfo,
  Balances,
  CoverMatch,
  CoverQuote,
  DaoInfo,
  Evidence,
  EvidenceSet,
  Hex,
  Market,
  Observation,
  OrderBook,
  OrderPreview,
  OrderView,
  Pool,
  Position,
  ProtocolConfig,
  TapePageView,
  TapeRow,
  TradeQuote,
  TxHash,
  VenueStatus,
  WriteCoverPreview,
} from "../types";
import { humanRouteError, impliedYesOf, priceAtMost } from "../venue";
import {
  FAUCET_MAX,
  type DemoResolution,
  demoAttestorInfo,
  demoConfig,
  demoCreatedMarket,
  demoDaoInfo,
  demoMarkets,
  demoPositions,
  demoResolutions,
  TUSD,
} from "./fixtures";
import { demoOrders } from "./orders";
import { makeOrder, type MockOrder, ORDER_LOVELACE, orderBookView, routeTrade, viewOf } from "./venue";

interface Account {
  collateral: bigint;
  positions: Map<Hex, { yes: bigint; no: bigint }>;
}

export interface MockClientOptions {
  /** Clock, injectable for tests. */
  now?: () => number;
  /** Simulated network latency in ms. */
  latencyMs?: number;
}

function randomTxHash(): TxHash {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function clone<T>(v: T): T {
  return structuredClone(v);
}

export class MockClient implements VerdictClient {
  readonly mode = "mock" as const;
  private readonly now: () => number;
  private readonly latencyMs: number;
  private readonly markets: Market[];
  private readonly config: ProtocolConfig;
  private readonly accounts = new Map<string, Account>();
  private orders: MockOrder[];
  private readonly resolutions: DemoResolution[];
  private readonly dao: DaoInfo;
  private readonly ready: Promise<void>;
  /** The demo's trade tape: what this session did, by market, oldest to newest. */
  private readonly tapeLog = new Map<Hex, TapeRow[]>();

  constructor(opts: MockClientOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.latencyMs = opts.latencyMs ?? 250;
    const t = this.now();
    this.markets = demoMarkets(t);
    this.config = demoConfig(t);
    this.resolutions = demoResolutions(t);
    this.dao = demoDaoInfo();
    this.orders = demoOrders(t, (id) => this.markets.find((m) => m.datum.marketId === id)?.datum.cutoff ?? t);
    this.ready = this.commitQuestions();
  }

  /**
   * Give every demo market the question hash a real market would carry: the
   * SHA-256 of its document's canonical text, so the browser's hash check
   * passes for the reason it passes on chain.
   */
  private async commitQuestions(): Promise<void> {
    for (const m of this.markets) {
      if (!m.question) continue;
      m.datum.questionHash = await sha256Hex(questionText(m.question));
      m.questionVerified = true;
    }
  }

  private async delay(): Promise<void> {
    await this.ready;
    if (this.latencyMs <= 0) return;
    await new Promise((r) => setTimeout(r, this.latencyMs));
  }

  private logTape(marketId: Hex, row: Omit<TapeRow, "time" | "txHash">, txHash: TxHash): TxHash {
    const rows = this.tapeLog.get(marketId) ?? [];
    rows.push({ ...row, time: this.now(), txHash });
    this.tapeLog.set(marketId, rows);
    return txHash;
  }

  private account(address: string): Account {
    let a = this.accounts.get(address);
    if (!a) {
      a = { collateral: 50n * 1_000_000n, positions: demoPositions(this.markets) };
      this.accounts.set(address, a);
    }
    return a;
  }

  private market(marketId: Hex): Market {
    const m = this.markets.find((x) => x.datum.marketId === marketId);
    if (!m) throw new VerdictError("Market not found.");
    return m;
  }

  private position(a: Account, marketId: Hex) {
    let p = a.positions.get(marketId);
    if (!p) {
      p = { yes: 0n, no: 0n };
      a.positions.set(marketId, p);
    }
    return p;
  }

  /** Top up the earliest pool, or open one (builders top up an existing pool when there is one). */
  private deposit(m: Market, amount: bigint) {
    if (m.pools.length === 0) {
      const d = m.datum;
      m.pools.push({
        ref: { txHash: randomTxHash(), outputIndex: 0 },
        datum: {
          marketId: d.marketId,
          collateral: d.collateral,
          claimDeadline: d.claimDeadline,
          feeAddress: d.feeAddress,
          creator: d.creator,
          creatorShareBps: d.creatorShareBps,
        },
        collateral: 0n,
        lovelace: 2_000_000n,
      });
    }
    const p = m.pools[0];
    p.collateral += amount;
    p.ref = { txHash: randomTxHash(), outputIndex: 0 };
  }

  /** Take collateral from the largest pool down. */
  private withdraw(m: Market, amount: bigint) {
    const total = m.pools.reduce((s, p) => s + p.collateral, 0n);
    if (total < amount) throw new VerdictError("The pools do not hold enough collateral.");
    let left = amount;
    const sorted = [...m.pools].sort((a, b) => (b.collateral > a.collateral ? 1 : -1));
    for (const p of sorted) {
      if (left === 0n) break;
      const take = p.collateral < left ? p.collateral : left;
      p.collateral -= take;
      left -= take;
      p.ref = { txHash: randomTxHash(), outputIndex: 0 };
    }
    m.pools = m.pools.filter((p) => p.collateral > 0n);
  }

  private requirePositive(v: bigint, what: string) {
    if (v <= 0n) throw new VerdictError(`Enter a positive number of ${what}.`);
  }

  // ------------------------------------------------------------- readers

  /**
   * The indicative YES probability from the demo book's mid, when it has
   * one, and each DAO poll's phase now (the demo polls never move on their
   * own: their windows simply pass).
   */
  private withBook(m: Market): Market {
    const implied = impliedYesOf(orderBookView(this.orders, m.datum.marketId, this.now()).yes, m.datum.unit);
    if (implied !== null) m.impliedYes = implied;
    for (const p of m.dao?.polls ?? []) p.phase = pollPhaseAt(p, this.now());
    m.warnings = marketWarnings(m, this.now());
    return m;
  }

  /** A demo market's supply (always known here). */
  private supply(m: Market): { yes: bigint; no: bigint } {
    m.supply ??= { yes: 0n, no: 0n };
    return m.supply;
  }

  async listMarkets(): Promise<Market[]> {
    await this.delay();
    return sortMarkets(
      clone(this.markets).map((m) => this.withBook(m)),
      this.now(),
    );
  }

  async getMarket(marketId: Hex): Promise<Market | null> {
    await this.delay();
    const m = this.markets.find((x) => x.datum.marketId === marketId);
    return m ? this.withBook(clone(m)) : null;
  }

  async daoInfo(): Promise<DaoInfo | null> {
    await this.delay();
    return clone(this.dao);
  }

  async positionsOf(who: Holder): Promise<Position[]> {
    await this.delay();
    const a = this.account(typeof who === "string" ? who : who.address);
    return [...a.positions.entries()]
      .filter(([, p]) => p.yes > 0n || p.no > 0n)
      .map(([marketId, p]) => ({ marketId, yes: p.yes, no: p.no }));
  }

  async balancesOf(who: Holder): Promise<Balances> {
    await this.delay();
    return { lovelace: 0n, collateral: this.account(typeof who === "string" ? who : who.address).collateral };
  }

  async readConfig(): Promise<ProtocolConfig> {
    await this.delay();
    return clone(this.config);
  }

  // ------------------------------------------------------------- actions

  async mint(ctx: ActionContext, req: MintRequest): Promise<TxHash> {
    await this.delay();
    this.requirePositive(req.sets, "sets");
    const m = this.market(req.marketId);
    const { phase } = phaseOf(m.datum, this.now());
    if (!allowedActions(phase).mint) {
      throw new VerdictError("Minting is only possible while the market is trading.");
    }
    if (this.config.current.paused) {
      throw new VerdictError("New positions are paused by governance. Exits stay open.");
    }
    const a = this.account(ctx.address);
    const cost = mintCostOf(req.sets, m.datum.unit, m.datum.mintFeeBps);
    if (a.collateral < cost) throw new VerdictError("Not enough tUSD. Use the faucet on the Protocol page.");
    a.collateral -= cost;
    this.deposit(m, cost);
    const p = this.position(a, m.datum.marketId);
    p.yes += req.sets;
    p.no += req.sets;
    this.supply(m).yes += req.sets;
    this.supply(m).no += req.sets;
    return this.logTape(m.datum.marketId, { kind: "mint", qty: req.sets, collateral: cost }, randomTxHash());
  }

  async burn(ctx: ActionContext, req: BurnRequest): Promise<TxHash> {
    await this.delay();
    this.requirePositive(req.sets, "sets");
    const m = this.market(req.marketId);
    const { phase } = phaseOf(m.datum, this.now());
    if (!allowedActions(phase).burnSet) {
      throw new VerdictError("The claim deadline has passed: claims are closed and what is left can be swept.");
    }
    const a = this.account(ctx.address);
    const p = this.position(a, m.datum.marketId);
    if (p.yes < req.sets || p.no < req.sets) {
      throw new VerdictError("You do not hold that many complete sets (1 YES + 1 NO each).");
    }
    const pay = req.sets * m.datum.unit;
    this.withdraw(m, pay);
    p.yes -= req.sets;
    p.no -= req.sets;
    this.supply(m).yes -= req.sets;
    this.supply(m).no -= req.sets;
    a.collateral += pay;
    return this.logTape(m.datum.marketId, { kind: "burn", qty: req.sets, collateral: pay }, randomTxHash());
  }

  async redeem(ctx: ActionContext, req: RedeemRequest): Promise<TxHash> {
    await this.delay();
    if (req.yes < 0n || req.no < 0n || req.yes + req.no === 0n) {
      throw new VerdictError("Enter how many YES and NO tokens to redeem.");
    }
    const m = this.market(req.marketId);
    const info = phaseOf(m.datum, this.now());
    if (info.phase === "Expired") {
      throw new VerdictError("The claim deadline has passed: claims are closed and what is left can be swept.");
    }
    const a = this.account(ctx.address);
    const p = this.position(a, m.datum.marketId);
    if (p.yes < req.yes || p.no < req.no) throw new VerdictError("You do not hold that many tokens.");
    const pay = payoutOf(info.effective, m.datum.unit, req.yes, req.no);
    if (pay === null) {
      throw new VerdictError(
        "Unpaired tokens pay out only once the market is final. Burn complete sets instead.",
      );
    }
    this.withdraw(m, pay);
    p.yes -= req.yes;
    p.no -= req.no;
    this.supply(m).yes -= req.yes;
    this.supply(m).no -= req.no;
    a.collateral += pay;
    const side = req.no === 0n ? { side: "Yes" as const } : req.yes === 0n ? { side: "No" as const } : {};
    return this.logTape(m.datum.marketId, { kind: "redeem", ...side, qty: req.yes + req.no, collateral: pay }, randomTxHash());
  }

  async merge(_ctx: ActionContext, req: MergeRequest): Promise<TxHash> {
    await this.delay();
    const m = this.market(req.marketId);
    const { phase } = phaseOf(m.datum, this.now());
    if (!allowedActions(phase).merge) throw new VerdictError("Pools can no longer be merged.");
    if (req.pools < 2) throw new VerdictError("A merge needs at least two pools.");
    if (m.pools.length < req.pools) {
      throw new VerdictError(`This market has ${m.pools.length} pool(s).`);
    }
    const sorted = [...m.pools].sort((a, b) => (a.collateral < b.collateral ? -1 : 1));
    const merged = sorted.slice(0, req.pools);
    const rest = sorted.slice(req.pools);
    const out: Pool = {
      ...merged[0],
      ref: { txHash: randomTxHash(), outputIndex: 0 },
      collateral: merged.reduce((s, p) => s + p.collateral, 0n),
      lovelace: 2_000_000n,
    };
    m.pools = [...rest, out];
    return randomTxHash();
  }

  async faucet(ctx: ActionContext, req: FaucetRequest): Promise<TxHash> {
    await this.delay();
    this.requirePositive(req.amount, "tUSD");
    if (req.amount > FAUCET_MAX) throw new VerdictError("The faucet mints at most 1,000 tUSD per transaction.");
    this.account(ctx.address).collateral += req.amount;
    return randomTxHash();
  }

  async createMarket(ctx: ActionContext, req: CreateMarketRequest): Promise<CreatedMarket> {
    await this.delay();
    const threshold = req.threshold.trim();
    if (!/^[0-9]{1,6}(\.[0-9]{1,6})?$/.test(threshold) || Number(threshold) <= 0) {
      throw new VerdictError("Enter the threshold in USD per ADA, like 0.4500.");
    }
    if (this.config.current.paused) throw new VerdictError("Governance has paused new markets.");
    const now = this.now();
    const t = adaUsdTimeline(this.config.current, now, { tradingMs: req.tradingMs, resolutionMs: req.resolutionMs });
    const txHash = randomTxHash();
    const market = demoCreatedMarket(
      { key: `created:${txHash}`, threshold, creator: ctx.address, challengeWindow: this.config.current.challengeWindow, ...t },
      now,
    );
    market.datum.questionHash = await sha256Hex(questionText(market.question!));
    this.markets.push(market);
    this.resolutions.push({
      marketId: market.datum.marketId,
      threshold,
      observeAt: t.cutoff,
      closes: null,
      evidence: [],
      attestation: null,
    });
    return { txHash, marketId: market.datum.marketId };
  }

  // ------------------------------------------------------------- the L1 venue

  venueStatus(): VenueStatus {
    return { deployed: true };
  }

  async orderBook(marketId: Hex, viewer?: string | null): Promise<OrderBook> {
    await this.delay();
    this.market(marketId);
    return clone(orderBookView(this.orders, marketId, this.now(), viewer));
  }

  async ordersOf(address: string): Promise<OrderView[]> {
    await this.delay();
    return clone(this.orders.filter((o) => o.owner === address).map((o) => viewOf(o, address)));
  }

  async tape(marketId: Hex): Promise<TapePageView> {
    await this.delay();
    const m = this.market(marketId);
    const rows: TapeRow[] = [...(this.tapeLog.get(m.datum.marketId) ?? [])];
    if (m.createdAt !== null) rows.unshift({ kind: "create", time: m.createdAt, txHash: m.beaconRef?.txHash ?? null });
    const s = m.datum.status;
    const now = this.now();
    if (s.type === "Proposed" && now >= s.finalizeAfter) rows.push({ kind: "final", time: s.finalizeAfter, txHash: null, outcome: s.outcome });
    if (s.type === "Disputed" && now >= s.decideBy) rows.push({ kind: "final", time: s.decideBy, txHash: null, outcome: "Void" });
    if (s.type === "Open" && now > m.datum.resolutionTimeout) rows.push({ kind: "timeout", time: m.datum.resolutionTimeout, txHash: null });
    const ordered = rows.map((r, ix) => ({ r, ix })).sort((a, b) => b.r.time - a.r.time || a.ix - b.ix).map((x) => x.r);
    return clone({ rows: ordered, cursor: null, requests: { lists: 0, txs: 0 } });
  }

  private tradeContext(marketId: Hex) {
    return { market: this.market(marketId), orders: this.orders, now: this.now(), paused: this.config.current.paused };
  }

  async quoteTrade(req: TradeRequest): Promise<TradeQuote> {
    await this.delay();
    if (req.qty <= 0n) throw new VerdictError("Enter a positive number of tokens.");
    return clone(routeTrade(this.tradeContext(req.marketId), req.action, req.side, req.qty).quote);
  }

  async trade(ctx: ActionContext, req: TradeRequest): Promise<TxHash> {
    await this.delay();
    if (req.qty <= 0n) throw new VerdictError("Enter a positive number of tokens.");
    const m = this.market(req.marketId);
    const { quote, chosen } = routeTrade(this.tradeContext(req.marketId), req.action, req.side, req.qty);
    if (!chosen) {
      const why = quote.options.map((o) => ("error" in o ? humanRouteError(o.route, o.error) : "")).filter(Boolean);
      throw new VerdictError(`No route can fill this ${req.action} now: ${why.join("; ")}.`);
    }
    // Price protection, as buyParts' maxPrice / sellParts' minPrice.
    const avg = { num: chosen.collateral, den: req.qty };
    if (req.limit && (req.action === "buy" ? !priceAtMost(avg, req.limit) : !priceAtMost(req.limit, avg))) {
      throw new VerdictError(`The book changed since the quote, and no route fills this ${req.action} at the quoted price any more. Get a new quote.`);
    }
    const a = this.account(ctx.address);
    const p = this.position(a, m.datum.marketId);
    const side = req.side === "Yes" ? "yes" : "no";
    const unit = m.datum.unit;
    if (req.action === "buy") {
      // One transaction: the net cost is all the wallet must hold.
      if (a.collateral < chosen.collateral) throw new VerdictError("Not enough tUSD. Use the faucet on the Protocol page.");
      if (chosen.route === "mint") {
        // Mint qty sets into the pools, then sell the other side into its bids.
        this.deposit(m, mintCostOf(req.qty, unit, m.datum.mintFeeBps));
        this.supply(m).yes += req.qty;
        this.supply(m).no += req.qty;
      }
    } else if (p[side] < req.qty) {
      throw new VerdictError(`You hold ${p[side]} ${req.side.toUpperCase()}.`);
    }
    const txHash = randomTxHash();
    if (req.action === "buy" && chosen.route === "mint") {
      this.logTape(m.datum.marketId, { kind: "mint", qty: req.qty, collateral: mintCostOf(req.qty, unit, m.datum.mintFeeBps) }, txHash);
    }
    // Fills: an ask hands over tokens for collateral, a bid collateral for tokens.
    for (const f of chosen.mockFills) {
      const ask = f.order.kind === "ask";
      const qty = ask ? f.take : f.give;
      const paid = ask ? f.give : f.take;
      if (qty > 0n) {
        const price = (paid + qty / 2n) / qty;
        const pct = Number((price * 10_000n + unit / 2n) / unit) / 100;
        this.logTape(
          m.datum.marketId,
          { kind: "fill", side: f.order.side, taker: ask ? "buy" : "sell", qty, price, pct, yesPct: f.order.side === "Yes" ? pct : Math.round((100 - pct) * 100) / 100, collateral: paid, order: { ...f.order.ref } },
          txHash,
        );
      }
      const o = this.orders.find((x) => x.ref.txHash === f.order.ref.txHash && x.ref.outputIndex === f.order.ref.outputIndex)!;
      o.offered -= f.take;
      o.proceeds += f.give;
      o.ref = { txHash: randomTxHash(), outputIndex: 0 };
    }
    if (req.action === "buy") {
      a.collateral -= chosen.collateral;
      p[side] += req.qty;
    } else {
      p[side] -= req.qty;
      a.collateral += chosen.collateral;
      if (chosen.route === "burn") {
        // Bought qty of the other side, then burned qty complete sets for qty * unit.
        this.withdraw(m, req.qty * unit);
        this.supply(m).yes -= req.qty;
        this.supply(m).no -= req.qty;
        this.logTape(m.datum.marketId, { kind: "burn", qty: req.qty, collateral: req.qty * unit }, txHash);
      }
    }
    return txHash;
  }

  private validUntilOf(m: Market, req: PlaceOrderRequest): number {
    const cutoff = m.datum.cutoff;
    const until = req.validUntil ?? cutoff;
    return Math.min(until, cutoff);
  }

  private checkOrder(req: PlaceOrderRequest): Market {
    const m = this.market(req.marketId);
    if (req.qty <= 0n) throw new VerdictError("Enter a positive quantity.");
    if (req.price <= 0n) throw new VerdictError("Enter a positive price.");
    const minFill = req.minFill ?? 1n;
    if (minFill < 1n || minFill > req.qty) throw new VerdictError("The minimum fill must be between 1 and the quantity.");
    if (this.validUntilOf(m, req) <= this.now()) {
      throw new VerdictError("That expiry has already passed (an order expires at the market's cutoff at the latest).");
    }
    return m;
  }

  async previewOrder(req: PlaceOrderRequest): Promise<OrderPreview> {
    await this.delay();
    const m = this.checkOrder(req);
    return { locks: req.kind === "ask" ? req.qty : req.qty * req.price, lovelace: ORDER_LOVELACE, validUntil: this.validUntilOf(m, req) };
  }

  async placeOrder(ctx: ActionContext, req: PlaceOrderRequest): Promise<TxHash> {
    await this.delay();
    const m = this.checkOrder(req);
    const a = this.account(ctx.address);
    const p = this.position(a, m.datum.marketId);
    const side = req.side === "Yes" ? "yes" : "no";
    if (req.kind === "ask") {
      if (p[side] < req.qty) throw new VerdictError(`You hold ${p[side]} ${req.side.toUpperCase()}; an ask locks the tokens it sells.`);
      p[side] -= req.qty;
    } else {
      const cost = req.qty * req.price;
      if (a.collateral < cost) throw new VerdictError("Not enough tUSD for this bid. Use the faucet on the Protocol page.");
      a.collateral -= cost;
    }
    const txHash = randomTxHash();
    this.orders.push(
      makeOrder({
        ref: { txHash, outputIndex: 0 },
        marketId: m.datum.marketId,
        owner: ctx.address,
        side: req.side,
        kind: req.kind,
        qty: req.qty,
        price: req.price,
        minFill: req.minFill,
        validUntil: this.validUntilOf(m, req),
      }),
    );
    return txHash;
  }

  async cancelOrders(ctx: ActionContext, req: CancelOrdersRequest): Promise<TxHash> {
    await this.delay();
    if (req.refs.length === 0) throw new VerdictError("Choose an order to cancel.");
    const same = (o: MockOrder, r: { txHash: string; outputIndex: number }) =>
      o.ref.txHash === r.txHash && o.ref.outputIndex === r.outputIndex;
    const picked = req.refs.map((r) => {
      const o = this.orders.find((x) => same(x, r));
      if (!o) throw new VerdictError("That order is no longer open. Refresh.");
      if (o.owner !== ctx.address) throw new VerdictError("That order is not owned by this account.");
      return o;
    });
    const a = this.account(ctx.address);
    for (const o of picked) {
      const p = this.position(a, o.marketId);
      const side = o.side === "Yes" ? "yes" : "no";
      // The offer left and the proceeds both return to the owner.
      if (o.kind === "ask") {
        p[side] += o.offered;
        a.collateral += o.proceeds;
      } else {
        a.collateral += o.offered;
        p[side] += o.proceeds;
      }
    }
    this.orders = this.orders.filter((o) => !picked.includes(o));
    return randomTxHash();
  }

  // ------------------------------------------------------------- price cover

  async findCover(req: CoverRequest): Promise<CoverMatch[]> {
    await this.delay();
    return coverMatches(this.markets.map((m) => this.withBook(clone(m))), req, [TUSD], this.now());
  }

  async quoteCover(marketId: Hex, req: CoverRequest): Promise<CoverQuote> {
    await this.delay();
    const m = this.withBook(clone(this.market(marketId)));
    const qty = coverQtyOf(m, req);
    return coverQuoteOf(m, req, qty, await this.quoteTrade({ marketId: m.datum.marketId, action: "buy", side: "No", qty }));
  }

  async previewWriteCover(req: WriteCoverRequest): Promise<WriteCoverPreview> {
    await this.delay();
    const m = this.withBook(clone(this.market(req.marketId)));
    checkWriteCover(m, req, this.now());
    const until = Math.min(req.validUntil ?? m.datum.cutoff, m.datum.cutoff);
    return writeCoverPreviewOf(m, req, mintCostOf(req.sets, m.datum.unit, m.datum.mintFeeBps), ORDER_LOVELACE, until);
  }

  async writeCover(ctx: ActionContext, req: WriteCoverRequest): Promise<TxHash> {
    await this.delay();
    const m = this.withBook(clone(this.market(req.marketId)));
    checkWriteCover(m, req, this.now());
    // One transaction on chain; here, the mint and the ask applied together or not at all.
    const a = this.account(ctx.address);
    const cost = mintCostOf(req.sets, m.datum.unit, m.datum.mintFeeBps);
    if (a.collateral < cost) throw new VerdictError("Not enough tUSD. Use the faucet on the Protocol page.");
    const order = { marketId: req.marketId, side: "No" as const, kind: "ask" as const, qty: req.sets, price: req.premium, minFill: req.minFill, validUntil: req.validUntil };
    this.checkOrder(order);
    await this.mint(ctx, { marketId: req.marketId, sets: req.sets });
    return this.placeOrder(ctx, order);
  }

  // ------------------------------------------------------------- resolution evidence

  async evidenceOf(market: Market): Promise<EvidenceSet> {
    await this.delay();
    const r = this.resolutions.find((x) => x.marketId === market.datum.marketId);
    const live = this.markets.find((x) => x.datum.marketId === market.datum.marketId);
    if (!r || !live) return { onChain: [], stage: null, checkedTxs: [], notes: [] };
    const onChain: Evidence[] = [];
    for (const e of r.evidence) {
      // Stored as it lands on chain: the CIP-20 lines.
      const lines = evidenceLines({
        action: e.action,
        outcome: e.outcome,
        marketId: live.datum.marketId,
        questionHash: live.datum.questionHash,
        observation: e.observation,
        terms: { threshold: r.threshold, observeAt: r.observeAt },
      });
      const parsed = evidenceFromLines(lines, e.txHash);
      if (parsed) onChain.push(parsed);
    }
    const resolved = market.datum.status.type !== "Open";
    const notes = resolved && onChain.length === 0 ? ["The resolution transactions carry no Verdict evidence in a CIP-20 message."] : [];
    return { onChain, stage: null, checkedTxs: r.evidence.map((e) => e.txHash), notes };
  }

  /** The demo group's signature, as the proposing transaction's withdrawal redeemer would carry it. */
  async attestorInfo(): Promise<AttestorInfo | null> {
    await this.delay();
    return demoAttestorInfo();
  }

  async disputeResult(): Promise<TxHash> {
    throw new VerdictError("Disputes run on chain only: the demo data has no dispute guardian.");
  }

  async letResultStand(): Promise<TxHash> {
    throw new VerdictError("Disputes run on chain only: the demo data has no dispute guardian.");
  }

  async settleBond(): Promise<TxHash> {
    throw new VerdictError("Disputes run on chain only: the demo data has no dispute guardian.");
  }

  async disputeInfo(): Promise<DisputeInfo | null> {
    return null;
  }

  async attestationOf(market: Market): Promise<AttestationEvidence> {
    await this.delay();
    const none = (reason: string): AttestationEvidence => ({ txHash: null, signature: null, outcome: null, reason });
    if (!market.attestor) return none("this market is not attestor-resolved");
    if (market.datum.status.type === "Open") return none("nothing has been proposed");
    const a = this.resolutions.find((x) => x.marketId === market.datum.marketId)?.attestation;
    if (!a) return none("the proposing transaction was not found");
    return {
      txHash: a.txHash,
      signature: a.signature,
      outcome: a.outcome,
      reason: a.signature ? null : "the proposing transaction has no withdrawal redeemer at the group's reward address",
    };
  }

  /** Simulated sources: the fixture's closes, with Kraken's 12-hour history limit applied. */
  async observe(observeAt: number): Promise<Observation> {
    await this.delay();
    const r = this.resolutions.find((x) => x.observeAt === observeAt);
    if (!r?.closes || observeAt > this.now()) return { kraken: null, coinbase: null };
    return {
      kraken: krakenCovers(observeAt, this.now()) ? r.closes.kraken : null,
      coinbase: r.closes.coinbase,
    };
  }
}
