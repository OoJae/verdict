// The seam between the UI and wherever market data comes from.
//
// `MockClient` serves in-memory fixtures (VITE_DATA=mock). `ChainClient`
// reads the chain and builds transactions with the `verdict-off-chain` SDK
// (see chain/ChainClient.ts); it is the default when a deployment record is
// bundled.

import type { BrowserWallet } from "@meshsdk/core";
import type { Balances, Hex, Market, Position, ProtocolConfig, TxHash } from "./types";

/** Who is acting. Actions are built for `address` and signed by `wallet`. */
export interface ActionContext {
  /** bech32 change address of the acting account. */
  address: string;
  /** Connected CIP-30 wallet; null only in demo mode without a wallet. */
  wallet: BrowserWallet | null;
}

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

export interface VerdictClient {
  /** Which implementation is serving data. */
  readonly mode: "mock" | "chain";

  // Readers
  listMarkets(): Promise<Market[]>;
  getMarket(marketId: Hex): Promise<Market | null>;
  positionsOf(address: string): Promise<Position[]>;
  balancesOf(address: string): Promise<Balances>;
  readConfig(): Promise<ProtocolConfig>;

  // Actions: each builds, signs and submits one transaction and returns its hash.
  mint(ctx: ActionContext, req: MintRequest): Promise<TxHash>;
  burn(ctx: ActionContext, req: BurnRequest): Promise<TxHash>;
  redeem(ctx: ActionContext, req: RedeemRequest): Promise<TxHash>;
  merge(ctx: ActionContext, req: MergeRequest): Promise<TxHash>;
  faucet(ctx: ActionContext, req: FaucetRequest): Promise<TxHash>;
}

/** An error whose message is safe and useful to show to a user. */
export class VerdictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerdictError";
  }
}
