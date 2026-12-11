// In-memory VerdictClient over demo fixtures. Actions apply the same rules
// as the validators (phase gates, fee, payout) to local state and return a
// simulated transaction hash. Nothing is signed or submitted.

import { allowedActions, mintCostOf, payoutOf, phaseOf } from "../phase";
import type {
  ActionContext,
  BurnRequest,
  FaucetRequest,
  MergeRequest,
  MintRequest,
  RedeemRequest,
  VerdictClient,
} from "../client";
import { VerdictError } from "../client";
import type { Balances, Hex, Market, Pool, Position, ProtocolConfig, TxHash } from "../types";
import { FAUCET_MAX, demoConfig, demoMarkets, demoPositions } from "./fixtures";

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

  constructor(opts: MockClientOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.latencyMs = opts.latencyMs ?? 250;
    const t = this.now();
    this.markets = demoMarkets(t);
    this.config = demoConfig(t);
  }

  private delay(): Promise<void> {
    if (this.latencyMs <= 0) return Promise.resolve();
    return new Promise((r) => setTimeout(r, this.latencyMs));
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

  /** Top up the first pool, or open one (builders top up an existing pool first). */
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

  /** Take collateral from the largest pools first. */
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

  async listMarkets(): Promise<Market[]> {
    await this.delay();
    return clone(this.markets);
  }

  async getMarket(marketId: Hex): Promise<Market | null> {
    await this.delay();
    const m = this.markets.find((x) => x.datum.marketId === marketId);
    return m ? clone(m) : null;
  }

  async positionsOf(address: string): Promise<Position[]> {
    await this.delay();
    const a = this.account(address);
    return [...a.positions.entries()]
      .filter(([, p]) => p.yes > 0n || p.no > 0n)
      .map(([marketId, p]) => ({ marketId, yes: p.yes, no: p.no }));
  }

  async balancesOf(address: string): Promise<Balances> {
    await this.delay();
    return { lovelace: 0n, collateral: this.account(address).collateral };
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
    m.supply.yes += req.sets;
    m.supply.no += req.sets;
    return randomTxHash();
  }

  async burn(ctx: ActionContext, req: BurnRequest): Promise<TxHash> {
    await this.delay();
    this.requirePositive(req.sets, "sets");
    const m = this.market(req.marketId);
    const { phase } = phaseOf(m.datum, this.now());
    if (!allowedActions(phase).burnSet) {
      throw new VerdictError("The claim deadline has passed; the pools have been swept.");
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
    m.supply.yes -= req.sets;
    m.supply.no -= req.sets;
    a.collateral += pay;
    return randomTxHash();
  }

  async redeem(ctx: ActionContext, req: RedeemRequest): Promise<TxHash> {
    await this.delay();
    if (req.yes < 0n || req.no < 0n || req.yes + req.no === 0n) {
      throw new VerdictError("Enter how many YES and NO tokens to redeem.");
    }
    const m = this.market(req.marketId);
    const info = phaseOf(m.datum, this.now());
    if (info.phase === "Expired") {
      throw new VerdictError("The claim deadline has passed; the pools have been swept.");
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
    m.supply.yes -= req.yes;
    m.supply.no -= req.no;
    a.collateral += pay;
    return randomTxHash();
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
}
