// ---------------------------------------------------------------------------
// ChainClient: NOT WIRED YET.
//
// This class will wrap the `verdict-off-chain` package (../../off-chain) once
// it exports its readers and builders. Until then every method throws, and
// the app runs on MockClient (VITE_DATA=mock).
//
// Expected mapping (off-chain §E.2 names):
//   listMarkets   -> listMarkets(provider, deployment) + listPools + phase data
//   getMarket     -> getMarket(provider, deployment, marketId)
//   positionsOf   -> positionsOf(provider, deployment, address)
//   balancesOf    -> provider.fetchAddressUTxOs(address), summed
//   readConfig    -> readConfig(provider, deployment)  ({current, next, next_apply})
//   mint          -> mintSetParts      + compose + wallet.signTx + submit
//   burn          -> burnSetParts      + compose + wallet.signTx + submit
//   redeem        -> redeemParts       + compose + wallet.signTx + submit
//   merge         -> mergePoolsParts   + compose + wallet.signTx + submit
//   faucet        -> faucetParts       + compose + wallet.signTx + submit
// ---------------------------------------------------------------------------

import type { IFetcher, ISubmitter } from "@meshsdk/core";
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
import type { Balances, Market, Position, ProtocolConfig, TxHash } from "../types";
import type { Deployments } from "../../deployments";

export interface ChainClientOptions {
  provider: IFetcher & ISubmitter;
  network: string;
  deployments: Deployments;
}

function notWired(method: string): never {
  throw new VerdictError(
    `On-chain data is not available in this build yet (${method}). ` +
      "Set VITE_DATA=mock to use demo data.",
  );
}

export class ChainClient implements VerdictClient {
  readonly mode = "chain" as const;

  constructor(readonly options: ChainClientOptions) {}

  async listMarkets(): Promise<Market[]> {
    return notWired("listMarkets");
  }
  async getMarket(_marketId: string): Promise<Market | null> {
    return notWired("getMarket");
  }
  async positionsOf(_address: string): Promise<Position[]> {
    return notWired("positionsOf");
  }
  async balancesOf(_address: string): Promise<Balances> {
    return notWired("balancesOf");
  }
  async readConfig(): Promise<ProtocolConfig> {
    return notWired("readConfig");
  }
  async mint(_ctx: ActionContext, _req: MintRequest): Promise<TxHash> {
    return notWired("mint");
  }
  async burn(_ctx: ActionContext, _req: BurnRequest): Promise<TxHash> {
    return notWired("burn");
  }
  async redeem(_ctx: ActionContext, _req: RedeemRequest): Promise<TxHash> {
    return notWired("redeem");
  }
  async merge(_ctx: ActionContext, _req: MergeRequest): Promise<TxHash> {
    return notWired("merge");
  }
  async faucet(_ctx: ActionContext, _req: FaucetRequest): Promise<TxHash> {
    return notWired("faucet");
  }
}
