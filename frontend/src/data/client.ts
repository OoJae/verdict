// The seam between the UI and wherever market data comes from.
//
// `MockClient` serves in-memory fixtures (VITE_DATA=mock). `ChainClient`
// reads the chain and builds transactions with the `verdict-off-chain` SDK
// (see chain/ChainClient.ts); it is the default when a deployment record is
// bundled. Practice mode (practice/) runs a ChainClient on a private copy of
// the chain held in memory, with a throwaway wallet and a movable clock.

import type { BrowserWallet } from "@meshsdk/core";
import type {
  DisputeInfo,
  AssetClass,
  AttestationEvidence,
  AttestorInfo,
  Balances,
  CoverMatch,
  CoverQuote,
  DaoInfo,
  EvidenceSet,
  Hex,
  Market,
  Observation,
  OrderBook,
  OrderKind,
  OrderPreview,
  OrderView,
  OutRef,
  PosixMs,
  Position,
  Price,
  ProtocolConfig,
  Side,
  TapeCursor,
  TapePageView,
  TradeAction,
  TradeQuote,
  TxHash,
  VenueStatus,
  WriteCoverPreview,
} from "./types";

/**
 * What an action asks of a wallet: a connected CIP-30 wallet, or practice
 * mode's throwaway one.
 */
export type ActionWallet = Pick<BrowserWallet, "getUtxos" | "getCollateral" | "getNetworkId" | "getChangeAddress" | "signTx" | "submitTx">;

/** Who is acting. Actions are built for `address` and signed by `wallet`. */
export interface ActionContext {
  /** bech32 change address of the acting account. */
  address: string;
  /** Connected CIP-30 wallet (or practice mode's); null only in demo mode without a wallet. */
  wallet: ActionWallet | null;
}

/**
 * Whose holdings to read: the connected account (its wallet's UTxOs, every
 * address of it) or a bare address (the UTxOs at that one address).
 */
export type Holder = string | ActionContext;

export interface MintRequest {
  marketId: Hex;
  /** Number of complete sets (1 YES + 1 NO each). */
  sets: bigint;
}

export interface BurnRequest {
  marketId: Hex;
  /** Number of complete sets to burn back for `unit` each. */
  sets: bigint;
}

export interface RedeemRequest {
  marketId: Hex;
  yes: bigint;
  no: bigint;
}

export interface MergeRequest {
  marketId: Hex;
  /** How many of the smallest pools to merge into one (at least 2). */
  pools: number;
}

export interface FaucetRequest {
  /** tUSD to mint, in base units. Preprod test asset only. */
  amount: bigint;
}

/** Buy or sell `qty` YES or NO by the cheaper route, in one transaction. */
export interface TradeRequest {
  marketId: Hex;
  action: TradeAction;
  side: Side;
  /** Whole tokens. */
  qty: bigint;
  /**
   * Price protection: the worst average collateral per token (most paid on a
   * buy, least received on a sell). The trade is refused rather than filled
   * worse, e.g. when the book moved after the quote was shown.
   */
  limit?: Price;
}

/** A limit order on one side of a market's book, against its collateral. */
export interface PlaceOrderRequest {
  marketId: Hex;
  side: Side;
  kind: OrderKind;
  /** Whole tokens to sell (ask) or buy (bid). */
  qty: bigint;
  /** Collateral base units per token. */
  price: bigint;
  /** Smallest fill in tokens (default 1). */
  minFill?: bigint;
  /** Expiry (POSIX ms), capped at the market's cutoff. Omitted: the cutoff. */
  validUntil?: PosixMs | null;
}

/**
 * A market on an ADA/USD threshold, resolved by the attestor group. Its
 * question is `adaUsdQuestion(threshold, cutoff)`: the group's members each
 * read the same two sources at the cutoff, and no resolver key co-signs.
 */
export interface CreateMarketRequest {
  /** USD per ADA, as typed (its digits are part of the committed question: "0.1240" is not "0.124"). */
  threshold: string;
  /** Trading time from now (ms); at least the protocol's minimum trading window. */
  tradingMs: number;
  /** How long after the cutoff a proposal may land (ms); at least the protocol's minimum resolution window. */
  resolutionMs: number;
}

export interface CreatedMarket {
  txHash: TxHash;
  marketId: Hex;
}

/**
 * Price cover (spec §13): an ADA holder worried that ADA ends below `worry`
 * on `date`. The cover is NO on a market asking "Will ADA/USD be at or above
 * X at <date>?": each pays one unit of collateral if ADA ends below X.
 */
export interface CoverRequest {
  /** The holding, in lovelace. */
  holding: bigint;
  /** USD per ADA, as typed ("0.30"). */
  worry: string;
  /** The date the holder cares about (POSIX ms). */
  date: PosixMs;
  /**
   * What the cover pays if ADA ends below, in collateral base units (rounded
   * up to whole tokens). Default: what a further 10% fall below the worry
   * price would take off the holding.
   */
  payout?: bigint;
}

/** Write cover: mint `sets` complete sets and rest an ask for all their NO at `premium` each, keeping the YES. */
export interface WriteCoverRequest {
  marketId: Hex;
  sets: bigint;
  /** Collateral base units per NO; above zero and below the market's unit. */
  premium: bigint;
  /** Smallest fill in tokens (default 1). */
  minFill?: bigint;
  /** Expiry (POSIX ms), capped at the market's cutoff. Omitted: the cutoff. */
  validUntil?: PosixMs | null;
}

export interface CancelOrdersRequest {
  /** Orders the acting wallet owns; all are cancelled in one transaction. */
  refs: OutRef[];
}

export interface VerdictClient {
  /** Which implementation is serving data. */
  /** "practice": a ChainClient on practice mode's in-memory ledger (nothing reaches a network). */
  readonly mode: "mock" | "chain" | "practice";

  // Readers
  listMarkets(): Promise<Market[]>;
  getMarket(marketId: Hex): Promise<Market | null>;
  /** YES / NO held, per market. Pass the action context to read every address of the connected account. */
  positionsOf(who: Holder): Promise<Position[]>;
  /** ADA and one collateral asset (default: tUSD) held by the account (or at an address). */
  balancesOf(who: Holder, collateral?: AssetClass): Promise<Balances>;
  readConfig(): Promise<ProtocolConfig>;

  // Actions: each builds, signs and submits one transaction and returns its hash.
  mint(ctx: ActionContext, req: MintRequest): Promise<TxHash>;
  burn(ctx: ActionContext, req: BurnRequest): Promise<TxHash>;
  redeem(ctx: ActionContext, req: RedeemRequest): Promise<TxHash>;
  merge(ctx: ActionContext, req: MergeRequest): Promise<TxHash>;
  faucet(ctx: ActionContext, req: FaucetRequest): Promise<TxHash>;
  /**
   * Open an attestor-resolved ADA/USD market: one transaction, signed by the
   * creator alone. Its CIP-20 message states the terms, so anyone can rebuild
   * the question from the chain and check it against the market's hash.
   */
  createMarket(ctx: ActionContext, req: CreateMarketRequest): Promise<CreatedMarket>;

  // The L1 order venue. Readers and actions throw a VerdictError when
  // `venueStatus()` says it is not deployed.
  venueStatus(): VenueStatus;
  /** The YES and NO books of a market; `viewer` marks the orders an address owns. */
  orderBook(marketId: Hex, viewer?: string | null): Promise<OrderBook>;
  /** Orders an address owns, filled-out ones (still holding proceeds) included. */
  ordersOf(address: string): Promise<OrderView[]>;
  /** What a trade would cost or pay by each route, without building it. */
  quoteTrade(req: TradeRequest): Promise<TradeQuote>;
  trade(ctx: ActionContext, req: TradeRequest): Promise<TxHash>;
  previewOrder(req: PlaceOrderRequest): Promise<OrderPreview>;
  placeOrder(ctx: ActionContext, req: PlaceOrderRequest): Promise<TxHash>;
  cancelOrders(ctx: ActionContext, req: CancelOrdersRequest): Promise<TxHash>;

  /**
   * A page of the market's trade tape, newest to oldest: order fills (with their
   * price as a percentage), mints, burns, redemptions, proposals, disputes,
   * decisions, and finality reached by time (spec §12). Pass the previous
   * page's cursor for older events. A page costs at most 3 list requests and
   * 12 transaction reads, plus the market and the tip; when a page holds no
   * events (wallet transfers of the tokens are listed but are not trades) the
   * next is read at once, so one call costs at most 6 lists and 24 reads.
   * Transactions already read are not read again. Rows can still be empty
   * with a cursor: offer "Show older".
   */
  tape(marketId: Hex, cursor?: TapeCursor | null): Promise<TapePageView>;

  // Price cover (spec §13). Buying cover is an ordinary buy of NO: send the
  // quote's `buy` with `trade()`.
  /** Markets that cover the request, best at the top; empty when none does. Only verified ADA/USD questions in a US dollar collateral, still trading, with no serious warning. */
  findCover(req: CoverRequest): Promise<CoverMatch[]>;
  /** The cover's premium on a market from its live book, and the buyer's payoff table. */
  quoteCover(marketId: Hex, req: CoverRequest): Promise<CoverQuote>;
  /** What writing cover locks and earns, without building it. */
  previewWriteCover(req: WriteCoverRequest): Promise<WriteCoverPreview>;
  /** One transaction: mint the sets and rest the NO ask, keeping the YES. */
  writeCover(ctx: ActionContext, req: WriteCoverRequest): Promise<TxHash>;

  // Resolution checking.
  /** The evidence a market's resolution steps carry, and the stage record's observation. */
  evidenceOf(market: Market): Promise<EvidenceSet>;
  /** Both sources' closes for an observation time, fetched now. */
  observe(observeAt: PosixMs): Promise<Observation>;

  // DAO-resolved markets (L2). Each market's polls come with the market (`Market.dao`).
  /** The DAO that resolves DAO markets, or null when this build has none. */
  daoInfo(): Promise<DaoInfo | null>;

  // Attestor-resolved markets (L3). The group comes with the market (`Market.attestor`).
  /**
   * What the proposing transaction of an attestor-resolved market carries:
   * the group's signature and the outcome it proposed. `checkAttestation`
   * (../attestor.ts) verifies it.
   */
  attestationOf(market: Market): Promise<AttestationEvidence>;
  /** The attestor group this build checks markets against, or null when it has none. */
  attestorInfo(): Promise<AttestorInfo | null>;

  // Open disputes. A market's bond comes with the market (`Market.dispute`).
  /** Dispute a proposed result by locking the bond; it goes back to the connected wallet if the arbiter overturns the result. */
  disputeResult(ctx: ActionContext, req: { marketId: Hex }): Promise<TxHash>;
  /** The arbiter has not decided and the last third of the window is here: confirm the proposal and return the bond. */
  letResultStand(ctx: ActionContext, req: { marketId: Hex }): Promise<TxHash>;
  /** Settle a bond whose dispute is over: back to its challenger, or to the Cardano treasury. */
  settleBond(ctx: ActionContext, req: { marketId: Hex }): Promise<TxHash>;
  /** The dispute guardian this build knows, or null. */
  disputeInfo(): Promise<DisputeInfo | null>;
}

/** An error whose message is safe and useful to show to a user. */
export class VerdictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerdictError";
  }
}
