// VerdictClient over the chain, through the verdict-off-chain SDK.
//
// Readers (all through the active Mesh provider, an IFetcher):
//   listMarkets  -> listMarkets + listPools (filtered by isCanonicalPool) + position supply
//   getMarket    -> getMarket   + listPools(marketId)                    + position supply
//   positionsOf  -> fetchAddressUTxOs(address) + positionsOf per listed market
//   balancesOf   -> fetchAddressUTxOs(address), lovelace and the record's tUSD unit summed
//   readConfig   -> readConfig (the S_M Settings UTxO)
// Actions (Mesh TxBuilder on the same provider; payer and signer = the CIP-30 wallet):
//   mint   -> mintSetParts     (S_M and the market as reference inputs; tops up the first canonical pool)
//   burn   -> burnSetParts     (pays k * unit out of the largest canonical pools)
//   redeem -> redeemParts      (validity starts where the payout is fixed)
//   merge  -> mergePoolsParts  (the N smallest canonical pools into one)
//   faucet -> faucetParts      (tUSD to the wallet's change address)
// Each action: compose -> builder.build({ payer: wallet }) (scripts evaluated
// locally) -> wallet.signTx(tx, partial) -> addWitnesses -> submit through the
// provider (the wallet's own submitTx if the provider cannot be reached).

import {
  type BuiltTx,
  KoiosProvider,
  type PartEntry,
  TxBuilder,
  type UTxO,
  collateral,
  type IFetcher,
  type ISubmitter,
} from "@meshsdk/core";
import {
  type Action,
  burnSetParts,
  compose,
  type DeploymentRecord,
  faucetParts,
  getMarket as sdkGetMarket,
  isCanonicalPool,
  listMarkets as sdkListMarkets,
  listPools,
  type MarketUtxo,
  mergePoolsParts,
  mintSetParts,
  noName,
  type PoolUtxo,
  positionsOf as sdkPositionsOf,
  quantityOf,
  readConfig as sdkReadConfig,
  redeemParts,
  refsFromRecord,
  type ScriptRefs,
  type VerdictContext,
  type VerdictScripts,
  yesName,
} from "verdict-off-chain";
import type { BrowserWallet } from "@meshsdk/core";

import { describeProviderError } from "../../provider/mesh";
import type { Network } from "../../provider/resolve";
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
import type { Balances, Market, Position, ProtocolConfig, QuestionDoc, RoleLabels, TxHash } from "../types";
import { friendlyChainError } from "./errors";
import { marketOf, protocolConfigOf, type PositionSupply } from "./map";
import { scriptsFor, type ScriptsSource } from "./scripts";

export type ChainProvider = IFetcher & ISubmitter & { get(url: string): Promise<unknown> };

export interface ChainClientOptions {
  provider: ChainProvider;
  network: Network;
  deployment: DeploymentRecord | null;
  /** Question documents by question hash (see ./questions.ts). */
  questions?: () => Promise<Map<string, QuestionDoc>>;
  /** Called once a submitted transaction is seen in a block. */
  onSettled?: (txHash: TxHash) => void;
}

export function notDeployedMessage(network: string): string {
  return (
    `Verdict is not deployed on ${network} in this build. Deploy it with \`just -f off-chain/Justfile deploy --network ${network}\` ` +
    "(it writes deployments/" + network + ".json), or set VITE_DATA=mock for demo data."
  );
}

interface Base {
  record: DeploymentRecord;
  scripts: VerdictScripts;
  source: ScriptsSource;
  networkId: 0 | 1;
}

/** The chain tip's time (ms): Blockfrost-compatible APIs serve blocks/latest, Koios /tip. */
export async function chainTime(provider: ChainProvider): Promise<number> {
  const koios = provider instanceof KoiosProvider;
  try {
    if (!koios) {
      const b = (await provider.get("blocks/latest")) as { time?: number };
      if (Number.isFinite(Number(b?.time))) return Number(b.time) * 1000;
    } else {
      const tip = (await provider.get("tip")) as Array<{ block_time?: number }>;
      const t = Number((Array.isArray(tip) ? tip[0] : tip)?.block_time);
      if (Number.isFinite(t)) return t * 1000;
    }
  } catch {
    // fall back to the local clock below
  }
  // The SDK's windows tolerate a minute of lag (FROM_SLACK_MS); a local clock
  // that is close to the network's time is good enough when the tip is unknown.
  return Date.now() - 20_000;
}

/** Circulating supply of every asset under `policy`, by asset name (hex). Best effort. */
export async function policySupply(provider: ChainProvider, policy: string): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>();
  try {
    if (provider instanceof KoiosProvider) {
      const rows = (await provider.get(`policy_asset_info?_asset_policy=${policy}`)) as Array<{
        asset_name?: string;
        total_supply?: string;
      }>;
      for (const r of rows ?? []) {
        if (r.asset_name !== undefined && r.total_supply !== undefined) out.set(r.asset_name, BigInt(r.total_supply));
      }
    } else {
      for (let page = 1; page <= 20; page++) {
        const rows = (await provider.get(`assets/policy/${policy}?page=${page}`)) as Array<{
          asset?: string;
          quantity?: string;
        }>;
        for (const r of rows ?? []) {
          if (r.asset && r.quantity !== undefined) out.set(r.asset.slice(56), BigInt(r.quantity));
        }
        if (!Array.isArray(rows) || rows.length < 100) break;
      }
    }
  } catch {
    // No position minted yet (404) or an unsupported endpoint: supply unknown.
  }
  return out;
}

function supplyOf(supply: PositionSupply, marketId: string): { yes: bigint; no: bigint } {
  return { yes: supply.get(yesName(marketId)) ?? 0n, no: supply.get(noName(marketId)) ?? 0n };
}

function readError(e: unknown): VerdictError {
  if (e instanceof VerdictError) return e;
  return new VerdictError(`Could not read the chain: ${describeProviderError(e)}`);
}

function requireWallet(ctx: ActionContext): BrowserWallet {
  if (!ctx.wallet) throw new VerdictError("Connect a wallet to sign transactions.");
  return ctx.wallet;
}

const refKey = (u: { input: { txHash: string; outputIndex: number } }) => `${u.input.txHash}#${u.input.outputIndex}`;

export class ChainClient implements VerdictClient {
  readonly mode = "chain" as const;
  private base: Base | null = null;
  private builder: TxBuilder | null = null;
  private refs: Promise<ScriptRefs> | null = null;
  private questionsP: Promise<Map<string, QuestionDoc>> | null = null;

  constructor(readonly options: ChainClientOptions) {}

  private get provider(): ChainProvider {
    return this.options.provider;
  }

  /** The deployment and its scripts; throws "not deployed" without a record. */
  private resolve(): Base {
    if (this.base) return this.base;
    const record = this.options.deployment;
    if (!record) throw new VerdictError(notDeployedMessage(this.options.network));
    const { scripts, source, note } = scriptsFor(record);
    if (note) console.info(`[verdict] scripts from the deployment record and reference UTxOs: ${note}`);
    this.base = { record, scripts, source, networkId: record.networkId };
    return this.base;
  }

  private questions(): Promise<Map<string, QuestionDoc>> {
    this.questionsP ??= (this.options.questions?.() ?? Promise.resolve(new Map<string, QuestionDoc>())).catch(
      () => new Map<string, QuestionDoc>(),
    );
    return this.questionsP;
  }

  private labelsFor(b: Base, m: MarketUtxo): RoleLabels {
    const labels: RoleLabels = {};
    const g = m.datum.guardian;
    if (g.kind === "script" && g.hash === b.record.hashes.gNs) {
      const { keys, threshold } = b.record.params.guardian;
      labels.guardian = `${threshold}-of-${keys.length} guardian multisig`;
    }
    const r = m.datum.resolver;
    if (r.kind === "single" && r.credential.kind === "key") labels.resolver = "single key";
    return labels;
  }

  private async toMarket(b: Base, m: MarketUtxo, pools: PoolUtxo[], supply: PositionSupply): Promise<Market> {
    const q = await this.questions();
    return marketOf(
      m,
      {
        pools: pools.filter((p) => p.datum.marketId === m.datum.marketId && isCanonicalPool(p, m.datum, b.scripts)),
        supply: supplyOf(supply, m.datum.marketId),
        question: q.get(m.datum.questionHash) ?? null,
        labels: this.labelsFor(b, m),
      },
      b.networkId,
    );
  }

  // ------------------------------------------------------------- readers

  async listMarkets(): Promise<Market[]> {
    const b = this.resolve();
    try {
      const [markets, pools, supply] = await Promise.all([
        sdkListMarkets(this.provider, b.scripts),
        listPools(this.provider, b.scripts),
        policySupply(this.provider, b.scripts.pool.hash),
      ]);
      const out = await Promise.all(markets.map((m) => this.toMarket(b, m, pools, supply)));
      return out.sort((x, y) => y.datum.cutoff - x.datum.cutoff);
    } catch (e) {
      throw readError(e);
    }
  }

  async getMarket(marketId: string): Promise<Market | null> {
    const b = this.resolve();
    if (!/^[0-9a-fA-F]{64}$/.test(marketId)) return null;
    try {
      const m = await sdkGetMarket(this.provider, b.scripts, marketId.toLowerCase());
      if (!m) return null;
      const [pools, supply] = await Promise.all([
        listPools(this.provider, b.scripts, m.datum.marketId),
        policySupply(this.provider, b.scripts.pool.hash),
      ]);
      return await this.toMarket(b, m, pools, supply);
    } catch (e) {
      throw readError(e);
    }
  }

  async positionsOf(address: string): Promise<Position[]> {
    const b = this.resolve();
    try {
      const [utxos, markets] = await Promise.all([
        this.provider.fetchAddressUTxOs(address),
        sdkListMarkets(this.provider, b.scripts),
      ]);
      return markets
        .map((m) => ({ marketId: m.datum.marketId, ...sdkPositionsOf(utxos, b.scripts, m.datum.marketId) }))
        .filter((p) => p.yes > 0n || p.no > 0n);
    } catch (e) {
      throw readError(e);
    }
  }

  async balancesOf(address: string): Promise<Balances> {
    const b = this.resolve();
    try {
      const utxos = await this.provider.fetchAddressUTxOs(address);
      let lovelace = 0n;
      let collateralTotal = 0n;
      for (const u of utxos) {
        lovelace += quantityOf(u, "lovelace");
        collateralTotal += quantityOf(u, b.record.tusdUnit);
      }
      return { lovelace, collateral: collateralTotal };
    } catch (e) {
      throw readError(e);
    }
  }

  async readConfig(): Promise<ProtocolConfig> {
    const b = this.resolve();
    let read: Awaited<ReturnType<typeof sdkReadConfig>>;
    try {
      read = await sdkReadConfig(this.provider, b.scripts);
    } catch (e) {
      throw readError(e);
    }
    if (!read) {
      throw new VerdictError("The market settings (S_M) UTxO was not found on chain. The deployment may be incomplete.");
    }
    return protocolConfigOf(read, b.networkId);
  }

  // ------------------------------------------------------------- actions

  private txBuilder(): TxBuilder {
    this.builder ??= new TxBuilder({ network: this.options.network, provider: this.provider });
    return this.builder;
  }

  /** Reference-script UTxOs named by the record, read once (again after a failure). */
  private scriptRefs(): Promise<ScriptRefs> {
    const b = this.resolve();
    this.refs ??= refsFromRecord(this.provider, b.record).catch((e) => {
      this.refs = null;
      throw readError(e);
    });
    return this.refs;
  }

  private async context(needs: (keyof ScriptRefs)[]): Promise<VerdictContext> {
    const b = this.resolve();
    const refs = await this.scriptRefs();
    if (b.source === "record") {
      const missing = needs.filter((n) => !refs[n]);
      if (missing.length) {
        // Retry once: the record may have been read before the refs were indexed.
        this.refs = null;
        const again = await this.scriptRefs();
        if (needs.some((n) => !again[n])) {
          throw new VerdictError(
            `The ${missing.join(", ")} reference script was not found on chain, and this build has no blueprint to attach it.`,
          );
        }
        return { scripts: b.scripts, clock: this.txBuilder(), refs: again };
      }
    }
    return { scripts: b.scripts, clock: this.txBuilder(), refs };
  }

  private async market(marketId: string): Promise<{ m: MarketUtxo; pools: PoolUtxo[] }> {
    const b = this.resolve();
    try {
      const m = await sdkGetMarket(this.provider, b.scripts, marketId.toLowerCase());
      if (!m) throw new VerdictError("Market not found on chain.");
      const pools = (await listPools(this.provider, b.scripts, m.datum.marketId)).filter((p) =>
        isCanonicalPool(p, m.datum, b.scripts),
      );
      return { m, pools };
    } catch (e) {
      throw readError(e);
    }
  }

  /** Build with the wallet as payer, sign with wallet.signTx, submit, return the hash. */
  private async send(ctx: ActionContext, action: Action): Promise<TxHash> {
    const wallet = requireWallet(ctx);
    const builder = this.txBuilder();

    // The wallet's designated collateral, when it has one; otherwise the
    // builder puts up one of the wallet's UTxOs (with a collateral return).
    let held: UTxO[] = [];
    try {
      held = (await wallet.getCollateral()).slice(0, 3);
    } catch {
      held = [];
    }
    const heldKeys = new Set(held.map(refKey));
    const parts: PartEntry[] = [compose(action), held.map((u) => collateral({ utxo: u }))];

    let built: BuiltTx;
    try {
      built = await builder.build(parts, {
        payer: wallet,
        canSelect: (u) => !heldKeys.has(`${u.txHash}#${u.outputIndex}`),
      });
    } catch (e) {
      throw friendlyChainError(e, "build");
    }

    try {
      const witnesses = await wallet.signTx(built.tx, true, false);
      await built.addWitnesses(witnesses);
    } catch (e) {
      throw friendlyChainError(e, "sign");
    }
    if (built.missing.length > 0) {
      throw new VerdictError("The wallet did not sign for every key this transaction needs. Check the connected account.");
    }

    try {
      await built.submit();
    } catch (e) {
      // The provider may be unreachable from the browser: send the same bytes through the wallet.
      const code = (e as { code?: string }).code;
      if (code === "REJECTED") throw friendlyChainError(e, "submit");
      try {
        await built.submit({ submitter: wallet });
      } catch (e2) {
        throw friendlyChainError(e2, "submit");
      }
    }

    const txHash = built.txHash;
    const onSettled = this.options.onSettled;
    if (onSettled) {
      built
        .awaitInclusion({ timeoutMs: 300_000, pollMs: 10_000 })
        .then(() => onSettled(txHash))
        .catch(() => undefined);
    }
    return txHash;
  }

  private async act(ctx: ActionContext, needs: (keyof ScriptRefs)[], make: (v: VerdictContext, now: number) => Promise<Action> | Action): Promise<TxHash> {
    requireWallet(ctx);
    const v = await this.context(needs);
    const now = await chainTime(this.provider);
    let action: Action;
    try {
      action = await make(v, now);
    } catch (e) {
      throw friendlyChainError(e, "build");
    }
    return this.send(ctx, action);
  }

  async mint(ctx: ActionContext, req: MintRequest): Promise<TxHash> {
    if (req.sets <= 0n) throw new VerdictError("Enter a positive number of sets.");
    return this.act(ctx, ["pool"], async (v, now) => {
      const b = this.resolve();
      const [{ m, pools }, settings] = await Promise.all([
        this.market(req.marketId),
        sdkReadConfig(this.provider, b.scripts).catch((e) => {
          throw readError(e);
        }),
      ]);
      if (!settings) throw new VerdictError("The market settings (S_M) UTxO was not found on chain.");
      if (settings.datum.current.paused) {
        throw new VerdictError("New positions are paused by governance. Burning and redeeming stay open.");
      }
      // Top up the largest pool, so the deposit lands where payouts are drawn.
      const target = [...pools].sort((a, c) => (a.collateral === c.collateral ? 0 : a.collateral > c.collateral ? -1 : 1));
      return mintSetParts(v, { market: m, settings: settings.utxo, pools: target, k: req.sets, now });
    });
  }

  async burn(ctx: ActionContext, req: BurnRequest): Promise<TxHash> {
    if (req.sets <= 0n) throw new VerdictError("Enter a positive number of sets.");
    return this.act(ctx, ["pool"], async (v, now) => {
      const { m, pools } = await this.market(req.marketId);
      return burnSetParts(v, { market: m, pools, k: req.sets, now });
    });
  }

  async redeem(ctx: ActionContext, req: RedeemRequest): Promise<TxHash> {
    if (req.yes < 0n || req.no < 0n || req.yes + req.no === 0n) {
      throw new VerdictError("Enter how many YES and NO tokens to redeem.");
    }
    return this.act(ctx, ["pool"], async (v, now) => {
      const { m, pools } = await this.market(req.marketId);
      return redeemParts(v, { market: m, pools, yes: req.yes, no: req.no, now });
    });
  }

  async merge(ctx: ActionContext, req: MergeRequest): Promise<TxHash> {
    if (req.pools < 2) throw new VerdictError("A merge needs at least two pools.");
    return this.act(ctx, ["pool"], async (v, now) => {
      const { m, pools } = await this.market(req.marketId);
      if (pools.length < req.pools) throw new VerdictError(`This market has ${pools.length} pool(s).`);
      const smallest = [...pools]
        .sort((a, c) => (a.collateral === c.collateral ? 0 : a.collateral < c.collateral ? -1 : 1))
        .slice(0, req.pools);
      return mergePoolsParts(v, { market: m, pools: smallest, now });
    });
  }

  async faucet(ctx: ActionContext, req: FaucetRequest): Promise<TxHash> {
    if (req.amount <= 0n) throw new VerdictError("Enter a positive amount of tUSD.");
    const max = BigInt(this.resolve().record.params.tusdMaxPerTx);
    if (req.amount > max) throw new VerdictError(`The faucet mints at most ${max} base units per transaction.`);
    return this.act(ctx, ["testUsd"], (v) => faucetParts(v, { amount: req.amount }));
  }
}
