// VerdictClient over the chain, through the verdict-off-chain SDK.
//
// Readers (all through the active Mesh provider, an IFetcher):
//   listMarkets  -> listMarkets + listPools (filtered by isCanonicalPool) + position supply
//   getMarket    -> getMarket   + listPools(marketId)                    + position supply
//   positionsOf  -> the connected wallet's UTxOs (every address of the account;
//                   fetchAddressUTxOs for a bare address) + positionsOf per listed market
//   balancesOf   -> the same UTxOs, lovelace and the record's tUSD unit summed
//   readConfig   -> readConfig (the S_M Settings UTxO)
//   DAO markets  -> listPolls once per listMarkets / getMarket (when the build
//                   has a DAO record, ./dao.ts); getMarket also reads the
//                   uncounted ballots (listVotes) of that market's open polls
//   daoInfo      -> readDaoSettings + listPositions (the DAO's rules and stake)
//   keeper markets -> the resolver against the build's keeper record (./keeper.ts)
//   attestor markets -> the resolver against the build's attestor record
//                   (./attestor.ts); attestationOf reads the proposing
//                   transaction's CBOR (fetchTxCbor) for the group's signature
//   derived markets -> the formula from the build's derived record, else from
//                   the creation's CIP-20 message (the beacon's minting
//                   transaction), kept only when its instance hashes to the
//                   resolver (../derived.ts); read once per market; the legs
//                   from the same market list (getMarket reads the list once
//                   for a derived market)
// Actions (Mesh TxBuilder on the same provider; payer and signer = the CIP-30 wallet):
//   mint   -> mintSetParts     (S_M and the market as reference inputs; tops up the largest canonical pool)
//   burn   -> burnSetParts     (pays k * unit out of the largest canonical pools)
//   redeem -> redeemParts      (validity starts where the payout is fixed)
//   merge  -> mergePoolsParts  (the N smallest canonical pools into one)
//   faucet -> faucetParts      (tUSD to the wallet's change address)
// Each action: check that the wallet still speaks for the account the page
// acts for (its change address and network) -> compose ->
// builder.build({ payer: wallet }) (scripts evaluated locally) ->
// wallet.signTx(tx, partial) -> addWitnesses -> submit through the provider
// (the wallet's own submitTx if the provider cannot be reached).

import {
  type BuiltTx,
  KoiosProvider,
  type PartEntry,
  TxBuilder,
  type UTxO,
  collateral,
  type IEvaluator,
  type IFetcher,
  type ISubmitter,
  message,
} from "@meshsdk/core";
import {
  type Action,
  adaUsdQuestion,
  adaUsdTimeline,
  type Challenge,
  type AssetClass as SdkAssetClass,
  asOrder,
  assetClassOf,
  assetUnit,
  attestorResolver,
  burnSetParts,
  buyParts,
  cancelOrderParts,
  closeCurveParts,
  collectOrderParts,
  compose,
  createMarketParts,
  creationLines,
  type Credential as SdkCredential,
  derivedQuestion,
  formulaMarketIds,
  type DeploymentRecord,
  faucetParts,
  getMarket as sdkGetMarket,
  inAda as sdkInAda,
  isAttestedMarket,
  isWada,
  listCurves,
  listVault,
  isCanonicalPool,
  listMarkets as sdkListMarkets,
  listOrders,
  listPolls,
  listPools,
  listPositions,
  listVotes,
  type MarketDatum as SdkMarketDatum,
  type BondUtxo,
  type MarketUtxo,
  mergePoolsParts,
  mintSetParts,
  noName,
  openCurveParts,
  openingReserves,
  observe as sdkObserve,
  type OrderUtxo,
  placeOrderParts,
  type PollUtxo,
  type PoolUtxo,
  positionsOf as sdkPositionsOf,
  quantityOf,
  questionInLines,
  quoteMint,
  questionText,
  readConfig as sdkReadConfig,
  readDaoSettings,
  redeemParts,
  refsFromRecord,
  sameCredential,
  type ScriptRefs,
  sellParts,
  tusdClass,
  USDCX,
  type VerdictContext,
  writeCoverParts,
  wadaClass,
  type VerdictScripts,
  yesName,
  bondFate,
  challengeParts,
  disputeScripts,
  type DisputeScripts,
  isDisputable,
  KOIOS_BODY_MAX,
  listBonds,
  plutusAddressToBech32,
  settleBondParts,
  standFrom,
  standParts,
} from "verdict-off-chain";
import { disputeInfoOf, type LoadedDispute } from "./dispute";

import { isNotFoundError } from "../../provider/httpError";
import { type DescribeOptions, describeProviderError } from "../../provider/mesh";
import type { Network } from "../../provider/resolve";
import { ACCOUNT_CHANGED, friendlyWalletError, isAccountChange } from "../../wallet/errors";
import { marketWarnings, sortMarkets } from "../checks";
import { type DerivedRecordEntry, derivedLabel, type Formula, formulaHash, formulaOf, legsOf } from "../derived";
import { challengeOf, guardianOf } from "../guardian";
import type {
  ActionContext,
  ActionWallet,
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
import { checkWriteCover, coverMatches, coverQtyOf, coverQuoteOf, writeCoverPreviewOf } from "../cover";
import type { CollectOrderRequest, LiquidityClient, OpenCurveRequest } from "../liquidity";
import { cip20Lines, evidenceFromLines } from "../resolution";
import { disputeHistory, resolutionTxs, stageEvidence, type StageMarket } from "../stage";
import type {
  AssetClass,
  AttestationEvidence,
  AttestorInfo,
  CoverMatch,
  CoverQuote,
  DisputeInfo,
  KeeperInfo,
  MarketDispute,
  Balances,
  CurveView,
  DaoInfo,
  Evidence,
  EvidenceSet,
  Market,
  MarketDao,
  MarketDerived,
  Observation,
  OrderBook,
  OrderPreview,
  OrderView,
  OutRef,
  Position,
  ProtocolConfig,
  QuestionDoc,
  RoleLabels,
  TapeCursor,
  TapePageView,
  TradeQuote,
  TxHash,
  VenueStatus,
  WriteCoverPreview,
} from "../types";
import { humanRouteError, impliedYesOf, optionsFromError } from "../venue";
import { attestorInfoOf, type LoadedAttestor, readResolutionTx, type ResolutionTx } from "./attestor";
import { KEEPER_LABEL, keeperInfoOf, type KeeperRecord } from "./keeper";
import { daoEffectsOf, DaoResolvers, daoInfoOf, type LoadedDao, mayBeDaoResolver, pollsWithEffects } from "./dao";
import { friendlyChainError, practiceSubmitError, type Stage } from "./errors";
import { castVotesOf, credentialOf, marketOf, outRefOf, pollOf, protocolConfigOf, type PositionSupply, statusOf } from "./map";
import { sha256Hex } from "./questions";
import { hasVenue, scriptsFor, type ScriptsSource } from "./scripts";
import { readMarketTape } from "./tape";
import { byYesPrice, curveViewOf } from "./liquidity";
import { bookOf, orderViewOf, ownerOf, quoteFromError, quoteOf } from "./venue";

export type ChainProvider = IFetcher &
  ISubmitter & {
    get(url: string): Promise<unknown>;
    /** Koios serves some endpoints (tx_metadata) by POST only. */
    post?(url: string, body: unknown): Promise<unknown>;
  };

export interface ChainClientOptions {
  provider: ChainProvider;
  network: Network;
  deployment: DeploymentRecord | null;
  /** Question documents by question hash (see ./questions.ts). */
  questions?: () => Promise<Map<string, QuestionDoc>>;
  /** The stage record's markets (deployments/<network>.stage.json), when there is one. */
  stage?: () => StageMarket[];
  /** The DAO that resolves DAO markets (deployments/<network>.dao.json, checked), when there is one. */
  dao?: () => LoadedDao | null;
  /** The attestor group that resolves attestor markets (deployments/<network>.attestor.json, checked), when there is one. */
  attestor?: () => LoadedAttestor | null;
  /** The open-dispute guardian (deployments/<network>.dispute.json, checked), when there is one. */
  dispute?: () => LoadedDispute | null;
  /** The hosted keeper that resolves keeper markets (deployments/<network>.keeper.json, checked), when there is one. */
  keeper?: () => KeeperRecord | null;
  /**
   * Practice mode: the key hashes of the session's own wallets. A market one
   * of them resolves (opened in practice) is labelled as such, not as resolved
   * by an unknown key.
   */
  practiceKeys?: () => readonly string[];
  /** Derived markets' formulas (deployments/<network>.derived.json), each used only when it hashes to its market's resolver. */
  derived?: () => DerivedRecordEntry[];
  /** Fetches both sources' closes (default: the SDK's `observe`, from the browser). */
  observe?: (observeAt: number) => Promise<Observation>;
  /** Called once a submitted transaction is seen in a block. */
  onSettled?: (txHash: TxHash) => void;
  /** The provider is this site's own /chain proxy (see `isOwnProxy`): its refusals are worded for that. */
  ownProxy?: boolean;
  /** Called when an action finds the wallet on another account than the one the page acts for. */
  onAccountChange?: () => void;
  /**
   * The time phases, warnings and bond fates are judged at (ms). Default: the
   * local clock. Practice mode passes its ledger's clock, which moves by hand.
   */
  now?: () => number;
  /** Who checks scripts while a transaction is built. Default: Mesh's local evaluator. */
  evaluator?: IEvaluator;
  /** "practice" when `provider` is practice mode's in-memory ledger. Default "chain". */
  mode?: "chain" | "practice";
  /**
   * Which wallets may sign this client's actions. Practice mode accepts only
   * its own throwaway wallets, so a connected wallet is never asked to sign
   * a transaction built on practice state. Default: any.
   */
  acceptsWallet?: (wallet: ActionWallet) => boolean;
}

/** Why practice mode refuses a connected wallet's context. */
export const PRACTICE_WALLET_ONLY = "Practice mode signs with its own throwaway wallet, not your connected wallet.";

export function notDeployedMessage(network: string): string {
  return (
    `Verdict is not deployed on ${network} in this build. Deploy it with \`just -f off-chain/Justfile deploy --network ${network}\` ` +
    "(it writes deployments/" + network + ".json), or set VITE_DATA=mock for demo data."
  );
}

export function venueMissingMessage(network: string): string {
  return (
    `The order book is not deployed on ${network}: this build's deployment record has no order script. ` +
    "Minting, burning and redeeming work without it."
  );
}

/** Placeholder owner for previews: an order's lovelace does not depend on whose key it is. */
const PREVIEW_OWNER: SdkCredential = { kind: "key", hash: "00".repeat(28) };

const isTxHash = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

const byCollateralDesc = (a: PoolUtxo, c: PoolUtxo) => (a.collateral === c.collateral ? 0 : a.collateral > c.collateral ? -1 : 1);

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

const KOIOS_PAGE = 1000;

/**
 * Circulating supply of every asset under `policy`, by asset name (hex), or
 * null when it could not be read. A policy nothing was minted under yet (404)
 * is an empty map. On Koios it is the sum of every holder's balance
 * (policy_asset_addresses, read from the UTxO set): policy_asset_info's
 * total_supply comes from a cache that was seen lagging burns by more than an
 * hour on preprod. That cache is the fallback.
 */
export async function policySupply(provider: ChainProvider, policy: string): Promise<Map<string, bigint> | null> {
  const out = new Map<string, bigint>();
  try {
    if (provider instanceof KoiosProvider) {
      try {
        for (let offset = 0; offset < 20 * KOIOS_PAGE; offset += KOIOS_PAGE) {
          const rows = (await provider.get(
            `policy_asset_addresses?_asset_policy=${policy}&limit=${KOIOS_PAGE}&offset=${offset}`,
          )) as Array<{ asset_name?: string; quantity?: string }>;
          for (const r of rows ?? []) {
            if (r.asset_name !== undefined && r.quantity !== undefined) {
              out.set(r.asset_name, (out.get(r.asset_name) ?? 0n) + BigInt(r.quantity));
            }
          }
          if (!Array.isArray(rows) || rows.length < KOIOS_PAGE) break;
        }
      } catch {
        out.clear();
        const rows = (await provider.get(`policy_asset_info?_asset_policy=${policy}`)) as Array<{
          asset_name?: string;
          total_supply?: string;
        }>;
        for (const r of rows ?? []) {
          if (r.asset_name !== undefined && r.total_supply !== undefined) out.set(r.asset_name, BigInt(r.total_supply));
        }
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
  } catch (e) {
    // No position minted yet (404): nothing in circulation. Anything else: unknown, not zero.
    return isNotFoundError(e) ? new Map() : null;
  }
  return out;
}

/**
 * A transaction's CBOR (hex), or null when the provider does not know it.
 * Koios serves tx_cbor by POST; Blockfrost-style providers (Blockfrost,
 * Demeter) per transaction at txs/{hash}/cbor.
 */
export async function fetchTxCbor(provider: ChainProvider, txHash: string): Promise<string | null> {
  if (provider instanceof KoiosProvider && provider.post) {
    const rows = (await provider.post("tx_cbor", { _tx_hashes: [txHash] })) as Array<{ tx_hash?: string; cbor?: unknown }>;
    const row = (Array.isArray(rows) ? rows : []).find((r) => r.tx_hash === txHash);
    return typeof row?.cbor === "string" && row.cbor.length > 0 ? row.cbor : null;
  }
  try {
    const r = (await provider.get(`txs/${txHash}/cbor`)) as { cbor?: unknown };
    return typeof r?.cbor === "string" && r.cbor.length > 0 ? r.cbor : null;
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

/** A market's YES / NO supply, or null when the supply could not be read. */
function supplyOf(supply: PositionSupply | null, marketId: string): { yes: bigint; no: bigint } | null {
  if (!supply) return null;
  return { yes: supply.get(yesName(marketId)) ?? 0n, no: supply.get(noName(marketId)) ?? 0n };
}

function readError(e: unknown, opts: DescribeOptions = {}): VerdictError {
  if (e instanceof VerdictError) return e;
  return new VerdictError(`Could not read the chain: ${describeProviderError(e, opts)}`);
}

function requireWallet(ctx: ActionContext): ActionWallet {
  if (!ctx.wallet) throw new VerdictError("Connect a wallet to sign transactions.");
  return ctx.wallet;
}

const refKey = (u: { input: { txHash: string; outputIndex: number } }) => `${u.input.txHash}#${u.input.outputIndex}`;

/** A market resolved by the key of the deployment's operator, who staged its sample markets. */
export const OPERATOR_KEY_LABEL = "a single key, held by this deployment's operator";

/** A practice market resolved by one of the session's own wallets. */
export const PRACTICE_KEY_LABEL = "a key of one of this practice session's wallets";

/** The scripts a trade runs: the pool (mint and burn routes) and the order script (the book). */
const TRADE_SCRIPTS: (keyof ScriptRefs)[] = ["pool", "order"];

/** A threshold in USD per ADA: up to six digits on each side of the point (it must fit one CIP-20 line). */
const THRESHOLD = /^[0-9]{1,6}(\.[0-9]{1,6})?$/;

/**
 * How long winners have to claim on a market opened here, after its result is
 * final. After that the unclaimed collateral can be swept, so it must be long
 * enough for people who check rarely: 30 days, not the config's minimum.
 */
export const CLAIM_MS = 30 * 24 * 3_600_000;

/** Collateral per complete set of a market opened here: 2 tUSD (even, so Void pays exactly half). */
const MARKET_UNIT = 2_000_000n;

/**
 * The UTxO a new market consumes as its seed (its id is derived from it):
 * a wallet UTxO without a script, preferring one that holds only ADA (any
 * tokens in the seed come back as change), then the largest, and not the
 * wallet's designated collateral when another will do.
 */
async function seedOf(wallet: ActionWallet): Promise<UTxO> {
  const utxos = await wallet.getUtxos();
  let held = new Set<string>();
  try {
    held = new Set((await wallet.getCollateral()).map(refKey));
  } catch {
    held = new Set();
  }
  const lovelace = (u: UTxO) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
  const rank = (u: UTxO) => (u.output.amount.length === 1 ? 0 : 1);
  const usable = utxos
    .filter((u) => !u.output.scriptRef)
    .sort((a, c) => {
      if (rank(a) !== rank(c)) return rank(a) - rank(c);
      const d = lovelace(c) - lovelace(a);
      return d === 0n ? 0 : d > 0n ? 1 : -1;
    });
  const seed = usable.find((u) => !held.has(refKey(u))) ?? usable[0];
  if (!seed) throw new VerdictError("The wallet has no UTxO to seed the market with. Fund it with some ADA, then try again.");
  return seed;
}

/**
 * An address the indexer has never seen reads as a 404 on some providers:
 * nothing there. Judged by the answer's status, not by searching its text
 * (header values such as request ids hold digits like "404").
 */
const isNotFound = isNotFoundError;

/**
 * How long a 404 for a market's transaction or beacon may still be the
 * indexer catching up rather than "nothing there". The hosted indexer lists a
 * new UTxO a few seconds before it serves the transaction that made it
 * (FRICTION.md H25), so a brand-new market's message can answer 404 for a moment.
 */
export const INDEX_LAG_MS = 5 * 60_000;

/** The question error of a market whose transaction the provider has not served yet. */
export const NOT_INDEXED = "the provider has not indexed this new market's transaction yet";

/**
 * Most entries in one Koios list request (asset_info, tx_metadata). Koios
 * answers at most 1000 rows, and a row left out of a long answer would read
 * as "not indexed yet". On the public tier the body limit is the one that binds.
 */
export const KOIOS_LIST_MAX = 100;

/**
 * `items` cut into runs for Koios list requests: at most KOIOS_LIST_MAX each,
 * and a body (`body` of the run) of at most KOIOS_BODY_MAX bytes, since the
 * public tier refuses a longer one. An item too long on its own goes alone.
 */
export function koiosRuns<T>(items: readonly T[], body: (run: T[]) => unknown): T[][] {
  const runs: T[][] = [];
  let run: T[] = [];
  for (const item of items) {
    const next = [...run, item];
    if (run.length > 0 && (next.length > KOIOS_LIST_MAX || JSON.stringify(body(next)).length > KOIOS_BODY_MAX)) {
      runs.push(run);
      run = [item];
    } else run = next;
  }
  if (run.length > 0) runs.push(run);
  return runs;
}

/** The CIP-20 messages of a batch of transactions (see `txMessagesSettled`). */
interface SettledMessages {
  messages: Map<string, string[] | null>;
  failed: Map<string, unknown>;
  /** Transactions the provider does not know (a 404, or no Koios row). */
  unknown: Set<string>;
}

/** What the question lookup found for one market so far. */
interface Lookup {
  question?: QuestionDoc;
  error?: unknown;
  /**
   * What answered 404: a transaction or the beacon (an asset unit), by key.
   * `tx` is no newer than it, so its block time is a floor for its age: the
   * transaction itself, or for the beacon the market's last transaction (the
   * beacon was minted at or before it).
   */
  unindexed: { key: string; tx: string }[];
}

/** The minting transactions of some assets (see `beaconMintTxs`). */
interface SettledMints {
  /** By asset unit. */
  minted: Map<string, string>;
  failed: Map<string, unknown>;
}

/** A market's lookup is settled per market and per transaction that last wrote it. */
const lookupKey = (m: MarketUtxo) => `${m.datum.marketId}@${m.utxo.input.txHash}`;

/** The DAO, with each market's DAO resolver cached. */
interface DaoBase {
  dao: LoadedDao;
  resolvers: DaoResolvers;
}

export class ChainClient implements VerdictClient, LiquidityClient {
  readonly mode: "chain" | "practice";
  private base: Base | null = null;
  /** The deployment operator's resolver keys (see `isOperatorKey`), once a market list was read. */
  private operatorKeys: Set<string> | null = null;
  private builder: TxBuilder | null = null;
  private refs: Promise<ScriptRefs> | null = null;
  private questionsP: Promise<Map<string, QuestionDoc>> | null = null;
  /** Questions rebuilt from market transactions' CIP-20 messages, by question hash. */
  private readonly chainQuestions = new Map<string, QuestionDoc>();
  /**
   * Markets whose last transaction and creation name no question of theirs,
   * by `lookupKey` (a transaction never changes, so neither does the answer).
   */
  private readonly noQuestionIn = new Set<string>();
  /**
   * Why a market's question could not be read on the last try, by market id
   * (tried again on the next read). By market, not by question hash: two
   * markets can ask the same question and fail apart.
   */
  private readonly questionReadErrors = new Map<string, string>();
  /** Beacon minting transactions read so far, by asset unit (a beacon is minted once). */
  private readonly beaconMints = new Map<string, string>();
  /**
   * When the 404s began for a transaction or a beacon this client has not
   * been served since, by key. An answer clears the entry, so a later 404 for
   * the same key starts a new run instead of counting from the old one.
   */
  private readonly unindexedSince = new Map<string, number>();
  private daoLoaded: LoadedDao | null | undefined = undefined;
  private daoBase: DaoBase | null = null;
  private attestorLoaded: { attestor: LoadedAttestor; info: AttestorInfo } | null | undefined = undefined;
  private disputeLoaded: { loaded: LoadedDispute; info: DisputeInfo } | null | undefined = undefined;
  private keeperLoaded: KeeperRecord | null | undefined = undefined;
  /**
   * Derived markets' formulas found so far, by market id; null for a market
   * whose creation was read and states no formula of its resolver. A
   * creation never changes, so neither does the answer; a read that failed or
   * found nothing indexed yet is not kept, and is tried again on the next read.
   */
  private readonly formulas = new Map<string, { formula: Formula; hash: string } | null>();

  /** The build's dispute guardian, loaded once; null without one, or for another outcome policy. */
  private disputeFor(b: Base): { loaded: LoadedDispute; info: DisputeInfo } | null {
    if (this.disputeLoaded === undefined) {
      let d: LoadedDispute | null = null;
      try {
        d = this.options.dispute?.() ?? null;
      } catch {
        d = null;
      }
      const a = d?.record.arbiter;
      const label =
        a?.kind === "script" && a.hash === b.record.hashes.gNs
          ? `${b.record.params.guardian.threshold}-of-${b.record.params.guardian.keys.length} guardian multisig`
          : null;
      this.disputeLoaded = d && d.outcomePolicy === b.scripts.outcome.hash ? { loaded: d, info: disputeInfoOf(d, label, `deployments/${this.options.network}.dispute.json`) } : null;
    }
    return this.disputeLoaded;
  }

  /** The dispute side of a market: null unless its guardian is this build's dispute script. `bonds` when read. */
  private disputeOf(b: Base, m: MarketUtxo, bonds: BondUtxo[] | null, now: number): MarketDispute | null {
    const d = this.disputeFor(b);
    if (!d || !isDisputable(m.datum, d.info)) return null;
    const mine = bonds?.find((x) => x.bond.marketId === m.datum.marketId) ?? null;
    const staged = this.stagedEntry(m.datum.marketId);
    const steps = staged ? disputeHistory(staged) : [];
    return {
      info: d.info,
      standFrom: standFrom(m.datum),
      history: steps.length > 0 ? { steps, bond: staged!.bond } : null,
      bond: mine && {
        ref: outRefOf(mine.utxo),
        lovelace: mine.lovelace,
        challenger: plutusAddressToBech32(mine.bond.challenger, b.networkId),
        proposed: mine.bond.proposed,
        claimDeadline: mine.bond.claimDeadline,
        fate: bondFate(mine.bond, m.datum, now),
      },
    };
  }

  /** The bonds of one market: null when they cannot be read. */
  private async bondsOf(b: Base, marketId: string): Promise<BondUtxo[] | null> {
    const d = this.disputeFor(b);
    if (!d) return null;
    try {
      return await listBonds(this.provider, d.info, marketId);
    } catch (e) {
      return isNotFound(e) ? [] : null;
    }
  }
  /** Resolution transactions read for attestations, by hash (a transaction never changes). */
  private readonly resolutionTxs = new Map<string, ResolutionTx>();

  constructor(readonly options: ChainClientOptions) {
    this.mode = options.mode ?? "chain";
  }

  private get provider(): ChainProvider {
    return this.options.provider;
  }

  /** The time markets are judged at (see `ChainClientOptions.now`). */
  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** How provider failures are worded for this provider. */
  private get errorOptions(): DescribeOptions {
    return { ownProxy: this.options.ownProxy === true };
  }

  /** A provider failure in a sentence (message and status only). */
  private describe(e: unknown): string {
    return describeProviderError(e, this.errorOptions);
  }

  private readError(e: unknown): VerdictError {
    return readError(e, this.errorOptions);
  }

  private friendly(e: unknown, stage: Stage = "build"): VerdictError {
    if (this.mode === "practice" && stage === "submit") return practiceSubmitError(e);
    return friendlyChainError(e, stage, this.errorOptions);
  }

  /** The wallet that signs for `ctx`, when this client accepts it. */
  private walletOf(ctx: ActionContext): ActionWallet {
    const wallet = requireWallet(ctx);
    if (this.options.acceptsWallet && !this.options.acceptsWallet(wallet)) throw new VerdictError(PRACTICE_WALLET_ONLY);
    return wallet;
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

  /** The build's DAO, loaded once; null without one. */
  private loadedDao(): LoadedDao | null {
    if (this.daoLoaded === undefined) {
      try {
        this.daoLoaded = this.options.dao?.() ?? null;
      } catch {
        this.daoLoaded = null;
      }
    }
    return this.daoLoaded;
  }

  /** The build's attestor group, loaded once; null without one, or when it names another outcome policy than the deployment's. */
  private attestorFor(b: Base): { attestor: LoadedAttestor; info: AttestorInfo } | null {
    if (this.attestorLoaded === undefined) {
      let a: LoadedAttestor | null = null;
      try {
        a = this.options.attestor?.() ?? null;
      } catch {
        a = null;
      }
      this.attestorLoaded =
        a && a.outcomePolicy === b.scripts.outcome.hash
          ? { attestor: a, info: attestorInfoOf(a, `deployments/${this.options.network}.attestor.json`) }
          : null;
    }
    return this.attestorLoaded;
  }

  /** The build's hosted keeper, loaded once; null without one. */
  private keeperFor(): KeeperRecord | null {
    if (this.keeperLoaded === undefined) {
      try {
        this.keeperLoaded = this.options.keeper?.() ?? null;
      } catch {
        this.keeperLoaded = null;
      }
    }
    return this.keeperLoaded;
  }

  /** The keeper, when the market's single resolver is its script credential (the keeper's own `resolvedBy`). */
  private keeperOf(m: MarketUtxo): KeeperInfo | null {
    const k = this.keeperFor();
    const r = m.datum.resolver;
    if (!k || r.kind !== "single" || r.credential.kind !== "script" || r.credential.hash !== k.hash) return null;
    return keeperInfoOf(k, m.datum.marketId, `deployments/${this.options.network}.keeper.json`);
  }

  /** Practice mode: true when one of the session's own wallets is the market's single resolver key. */
  private isPracticeKey(m: MarketUtxo): boolean {
    const r = m.datum.resolver;
    if (this.mode !== "practice" || r.kind !== "single" || r.credential.kind !== "key") return false;
    try {
      return this.options.practiceKeys?.().includes(r.credential.hash) ?? false;
    } catch {
      return false;
    }
  }

  /** The group, when the market's resolver is its credential. */
  private attestorOf(b: Base, m: MarketUtxo): AttestorInfo | null {
    const a = this.attestorFor(b);
    return a && isAttestedMarket(m.datum, a.info) ? { ...a.info } : null;
  }

  private daoFor(b: Base): DaoBase | null {
    const dao = this.loadedDao();
    if (!dao) return null;
    this.daoBase ??= { dao, resolvers: new DaoResolvers(dao.scripts.proposal.hash, b.scripts.outcome.hash) };
    return this.daoBase;
  }

  /** Every poll of the DAO, read once per refresh: null without a DAO or when the polls cannot be read. */
  private async daoPolls(d: DaoBase | null): Promise<PollUtxo[] | null> {
    if (!d) return null;
    try {
      return await listPolls(this.provider, d.dao.scripts);
    } catch (e) {
      return isNotFound(e) ? [] : null;
    }
  }

  /** The DAO side of a market, or null when it is not DAO-resolved. `votes`: uncounted ballots by poll id, when read. */
  private daoOf(
    d: DaoBase | null,
    m: MarketUtxo,
    polls: PollUtxo[] | null,
    now: number,
    votes?: Map<string, ReturnType<typeof castVotesOf>>,
  ): MarketDao | null {
    if (!d) return null;
    const found = daoEffectsOf(m.datum.resolver, d.resolvers, m.datum.marketId);
    if (!found) return null;
    const { effects, version } = found;
    return {
      effects,
      version,
      polls:
        polls === null
          ? null
          : pollsWithEffects(effects, polls).map((p) => pollOf(p, now, votes?.get(p.id) ?? null, d.dao.scripts.proposal)),
    };
  }

  private labelsFor(b: Base, m: MarketUtxo): RoleLabels {
    const labels: RoleLabels = {};
    const g = m.datum.guardian;
    if (g.kind === "script" && g.hash === b.record.hashes.gNs) {
      const { keys, threshold } = b.record.params.guardian;
      labels.guardian = `${threshold}-of-${keys.length} guardian multisig`;
    } else if (g.kind === "script" && g.hash === this.disputeFor(b)?.info.hash) {
      const d = this.disputeFor(b)!.info;
      labels.guardian = `open disputes, decided by ${d.arbiterLabel ?? "the recorded arbiter"}`;
    }
    // Overwritten by toMarket for the resolvers this build knows (its DAO, its attestor group).
    const r = m.datum.resolver;
    if (r.kind === "single" && r.credential.kind === "key") {
      labels.resolver = this.isOperatorKey(m) ? OPERATOR_KEY_LABEL : "a single key, unknown to this app";
    } else {
      labels.resolver = r.kind === "single" ? "a script unknown to this app" : "scripts unknown to this app";
    }
    return labels;
  }

  /**
   * The version of the ADA/USD question a market under this guardian commits
   * to: "dispute" when it is this build's dispute script, else "veto". The
   * Create page's preview applies the same rule (../guardian.ts).
   */
  private challengeFor(b: Base, guardian: SdkCredential): Challenge {
    return challengeOf(guardianOf(credentialOf(guardian), { dispute: this.disputeFor(b)?.info ?? null }));
  }

  /** The same, for a market opened elsewhere on this deployment (the practice session's own markets). */
  questionChallenge(guardian: SdkCredential): Challenge {
    return this.challengeFor(this.resolve(), guardian);
  }

  /** The stage record's entry for a market, or null. */
  private stagedEntry(marketId: string): StageMarket | null {
    try {
      return this.options.stage?.().find((s) => s.marketId === marketId) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * True when a single key resolves the market and it is the deployment
   * operator's: the key that resolves the markets the stage record names. A
   * market the operator opened outside the stage record is resolved by the
   * same key, and is no more unknown than the staged ones.
   */
  private isOperatorKey(m: MarketUtxo): boolean {
    const r = m.datum.resolver;
    if (r.kind !== "single" || r.credential.kind !== "key") return false;
    return this.isStaged(m.datum.marketId) || (this.operatorKeys?.has(r.credential.hash) ?? false);
  }

  /** The resolver keys of the staged markets among `markets`. */
  private stagedKeysOf(markets: MarketUtxo[]): Set<string> {
    const keys = new Set<string>();
    for (const m of markets) {
      const r = m.datum.resolver;
      if (r.kind === "single" && r.credential.kind === "key" && this.isStaged(m.datum.marketId)) keys.add(r.credential.hash);
    }
    return keys;
  }

  /**
   * Learn the operator's keys before labelling `m`, when it needs them: a
   * market a single key resolves that the stage record does not name. One
   * read of the market list, kept; a failed read leaves the key unknown for
   * now.
   */
  private async learnOperatorKeys(b: Base, m: MarketUtxo): Promise<void> {
    if (this.operatorKeys !== null || this.isStaged(m.datum.marketId)) return;
    const r = m.datum.resolver;
    if (r.kind !== "single" || r.credential.kind !== "key") return;
    try {
      if (!(this.options.stage?.().length ?? 0)) return;
      this.operatorKeys = this.stagedKeysOf(await sdkListMarkets(this.provider, b.scripts));
    } catch {
      // Labelled unknown this time; the next read tries again.
    }
  }

  /** True when this build's stage record names the market: one the deployment's operator staged. */
  private isStaged(marketId: string): boolean {
    try {
      return this.options.stage?.().some((s) => s.marketId === marketId) ?? false;
    } catch {
      return false;
    }
  }

  private async toMarket(
    b: Base,
    m: MarketUtxo,
    pools: PoolUtxo[],
    supply: PositionSupply | null,
    orders: UTxO[] | null = null,
    dao: MarketDao | null = null,
    derived: MarketDerived | null = null,
  ): Promise<Market> {
    const q = await this.questions();
    const labels = this.labelsFor(b, m);
    if (dao) labels.resolver = "DAO poll";
    const attestor = this.attestorOf(b, m);
    if (attestor) labels.resolver = `attestor group, ${attestor.threshold} of ${attestor.size}`;
    if (derived) labels.resolver = derivedLabel(derived.formula);
    const keeper = this.keeperOf(m);
    if (keeper) labels.resolver = KEEPER_LABEL;
    const practiceResolver = this.isPracticeKey(m);
    if (practiceResolver) labels.resolver = PRACTICE_KEY_LABEL;
    const market = marketOf(
      m,
      {
        pools: pools.filter((p) => p.datum.marketId === m.datum.marketId && isCanonicalPool(p, m.datum, b.scripts)),
        supply: supplyOf(supply, m.datum.marketId),
        question: q.get(m.datum.questionHash) ?? this.chainQuestions.get(m.datum.questionHash) ?? null,
        labels,
        dao,
        attestor,
      },
      b.networkId,
    );
    market.staged = this.isStaged(m.datum.marketId);
    market.derived = derived;
    market.operatorResolver = this.isOperatorKey(m);
    market.keeper = keeper;
    if (practiceResolver) market.practiceResolver = true;
    market.questionError = market.question ? null : (this.questionReadErrors.get(m.datum.marketId) ?? null);
    // The guardian, before the checks: one of them compares it with the question's challenge sentence. The market
    // page adds the bonds afterwards (getMarket); whether this is null does not change.
    market.dispute = this.disputeOf(b, m, null, this.now());
    // Indicative YES probability: the mid of the market's YES book, when it has
    // a bid and an ask of some size. Only orders against this market's own
    // collateral are in its book.
    if (orders) {
      const own = orders.map((u) => asOrder(u, b.scripts, m.datum.collateral)).filter((o): o is OrderUtxo => o !== null);
      market.impliedYes = impliedYesOf(bookOf(own, m.datum.marketId, this.now()).yes, m.datum.unit);
    }
    market.warnings = marketWarnings(market, this.now());
    return market;
  }

  /** Everything at the order address (best effort: null without the venue or when unreadable). */
  private async venueOrders(b: Base): Promise<UTxO[] | null> {
    if (!hasVenue(b.scripts)) return null;
    return this.provider.fetchAddressUTxOs(b.scripts.order.address).catch(() => null);
  }

  /**
   * The questions of markets the question list lacks (created in a browser,
   * or on another machine), from the CIP-20 message of the transaction that
   * last wrote each market UTxO: a creation message or resolution evidence
   * (the SDK's `questionInLines`). A step without a message (a proposal
   * anyone can build without one) hides the question there, so the
   * transaction that minted the market's beacon, its creation, is read too,
   * as the keepers do. A rebuilt question is kept only when its text hashes
   * to the market's `question_hash`. Best effort: a market whose question
   * cannot be read is shown without it, and says why.
   */
  private async findQuestions(markets: MarketUtxo[], all: MarketUtxo[] = markets): Promise<void> {
    const listed = await this.questions();
    const unknown = markets.filter(
      (m) =>
        !listed.has(m.datum.questionHash) &&
        !this.chainQuestions.has(m.datum.questionHash) &&
        !this.noQuestionIn.has(lookupKey(m)),
    );
    // A derived market's question follows from its formula: rebuilt with no request when it can be.
    const missing: MarketUtxo[] = [];
    for (const m of unknown) if (!(await this.derivedQuestionFor(m, all, listed))) missing.push(m);
    if (missing.length === 0) return;
    const b = this.resolve();
    const lookups = new Map<string, Lookup>(missing.map((m) => [m.datum.marketId, { unindexed: [] }]));
    const at = (m: MarketUtxo) => lookups.get(m.datum.marketId)!;

    // The transaction that last wrote each market.
    const last = await this.txMessagesSettled([...new Set(missing.map((m) => m.utxo.input.txHash))]);
    for (const m of missing) await this.lookIn(m, m.utxo.input.txHash, last, at(m));

    // Then the transaction that minted its beacon, its creation, for each
    // market still without a question and without a failed read.
    const rest = missing.filter((m) => !at(m).question && at(m).error === undefined);
    const created = new Map<string, string>();
    const beacon = (m: MarketUtxo) => b.scripts.outcome.hash + m.datum.marketId;
    const mints = await this.beaconMintTxs([...new Set(rest.map(beacon))]);
    for (const m of rest) {
      const unit = beacon(m);
      const tx = mints.minted.get(unit);
      if (mints.failed.has(unit)) at(m).error = mints.failed.get(unit);
      else if (tx === undefined) at(m).unindexed.push({ key: unit, tx: m.utxo.input.txHash });
      else if (tx !== m.utxo.input.txHash) created.set(m.datum.marketId, tx);
    }
    const creations = await this.txMessagesSettled([...new Set(created.values())]);
    for (const m of rest) {
      const tx = created.get(m.datum.marketId);
      if (tx) await this.lookIn(m, tx, creations, at(m));
    }

    for (const m of missing) {
      const id = m.datum.marketId;
      const l = at(m);
      if (l.question) {
        this.chainQuestions.set(m.datum.questionHash, l.question);
        this.questionReadErrors.delete(id);
        continue;
      }
      // Its legs' questions may have been found just now.
      if (await this.derivedQuestionFor(m, all, listed)) continue;
      // A read that failed (a provider error) is tried again on the next read,
      // and its market says so instead of "no question reproduces the hash".
      // So is a 404 while the indexer may still be catching up.
      let error = l.error;
      let lagging = false;
      if (error === undefined) {
        try {
          // Every key is timed, not only those up to one that may be lagging,
          // so each run of 404s starts at the read that saw it. A block time
          // is read once per transaction.
          const times = new Map<string, number | null>();
          for (const u of l.unindexed) {
            if (!times.has(u.tx)) times.set(u.tx, await this.blockTime(u.tx));
            if (this.stillIndexing(u.key, u.tx, times.get(u.tx) ?? null)) lagging = true;
          }
        } catch (e) {
          error = e;
        }
      }
      if (error !== undefined) this.questionReadErrors.set(id, this.describe(error));
      else if (lagging) this.questionReadErrors.set(id, NOT_INDEXED);
      else {
        this.questionReadErrors.delete(id);
        this.noQuestionIn.add(lookupKey(m));
      }
    }
  }

  /**
   * The question of a derived market whose formula is known, rebuilt as the
   * SDK writes it (`derivedQuestion`): naming its legs by their questions, as
   * the CLI does, or by market id alone. Kept, and true, only when its text
   * hashes to the market's `question_hash`.
   */
  private async derivedQuestionFor(m: MarketUtxo, all: MarketUtxo[], listed: Map<string, QuestionDoc>): Promise<boolean> {
    const f = this.formulas.get(m.datum.marketId);
    if (!f) return false;
    const docOf = (h: string) => listed.get(h) ?? this.chainQuestions.get(h) ?? null;
    const legs = formulaMarketIds(f.formula).map((id) => {
      const l = all.find((x) => x.datum.marketId === id);
      return { marketId: id, question: l ? docOf(l.datum.questionHash) : null };
    });
    for (const doc of [derivedQuestion(f.formula, legs, f.hash), derivedQuestion(f.formula, [], f.hash)]) {
      if ((await sha256Hex(questionText(doc))) === m.datum.questionHash) {
        this.chainQuestions.set(m.datum.questionHash, doc);
        this.questionReadErrors.delete(m.datum.marketId);
        return true;
      }
    }
    return false;
  }

  /**
   * The formulas of markets that may be derived: a single script resolver
   * that is not this build's attestor group. From the build's derived record
   * when it names the market, else from the CIP-20 message of the
   * transaction that minted the market's beacon, its creation
   * (`formulaLines`). Either way a formula is kept only when its instance,
   * built for this deployment's outcome policy, is the market's resolver.
   * Best effort: a market whose creation cannot be read now is tried again
   * on the next read, and meanwhile keeps the "Unknown resolver" warning.
   */
  private async findFormulas(markets: MarketUtxo[]): Promise<void> {
    try {
      const b = this.resolve();
      const policy = b.scripts.outcome.hash;
      const scriptOf = (m: MarketUtxo) => {
        const r = m.datum.resolver;
        return r.kind === "single" && r.credential.kind === "script" ? r.credential.hash.toLowerCase() : null;
      };
      const candidates = markets.filter((m) => scriptOf(m) !== null && !this.formulas.has(m.datum.marketId) && !this.attestorOf(b, m));
      if (candidates.length === 0) return;
      let record: DerivedRecordEntry[] = [];
      try {
        record = this.options.derived?.() ?? [];
      } catch {
        record = [];
      }
      const rest: MarketUtxo[] = [];
      for (const m of candidates) {
        const entry = record.find((e) => e.marketId === m.datum.marketId);
        if (entry && formulaHash(entry.formula, policy, b.networkId) === scriptOf(m)) {
          this.formulas.set(m.datum.marketId, { formula: entry.formula, hash: scriptOf(m)! });
        } else rest.push(m);
      }
      if (rest.length === 0) return;
      const beacon = (m: MarketUtxo) => policy + m.datum.marketId;
      const mints = await this.beaconMintTxs([...new Set(rest.map(beacon))]);
      const created = new Map<string, string>();
      for (const m of rest) {
        const tx = mints.minted.get(beacon(m));
        if (tx) created.set(m.datum.marketId, tx);
      }
      const read = await this.txMessagesSettled([...new Set(created.values())]);
      for (const m of rest) {
        const tx = created.get(m.datum.marketId);
        // Not indexed yet, or the read failed: tried again on the next read.
        if (!tx || read.failed.has(tx) || read.unknown.has(tx)) continue;
        const hash = scriptOf(m)!;
        const formula = formulaOf(read.messages.get(tx) ?? null, m.datum.marketId, { type: "Single", credential: { type: "Script", hash } }, policy, b.networkId);
        this.formulas.set(m.datum.marketId, formula ? { formula, hash } : null);
      }
    } catch {
      // Best effort, as above.
    }
  }

  /** A derived market's formula and its legs among `all` (null: not read), or null when the market is not one this app found. */
  private async derivedOf(m: MarketUtxo, all: MarketUtxo[] | null): Promise<MarketDerived | null> {
    const f = this.formulas.get(m.datum.marketId);
    if (!f) return null;
    if (all === null) return { formula: f.formula, hash: f.hash, legs: null };
    const q = await this.questions();
    const titleOf = (h: string) => (q.get(h) ?? this.chainQuestions.get(h))?.title ?? null;
    const markets = all.map((l) => ({
      marketId: l.datum.marketId,
      cutoff: l.datum.cutoff,
      resolutionTimeout: l.datum.resolutionTimeout,
      status: statusOf(l.datum.status),
      questionHash: l.datum.questionHash,
    }));
    return { formula: f.formula, hash: f.hash, legs: legsOf(f.formula, markets, titleOf) };
  }

  /** What the message of `tx` (read in `r`) says about `m`'s question, added to `l`. */
  private async lookIn(m: MarketUtxo, tx: string, r: SettledMessages, l: Lookup): Promise<void> {
    if (r.failed.has(tx)) {
      l.error ??= r.failed.get(tx);
      return;
    }
    if (r.unknown.has(tx)) {
      l.unindexed.push({ key: tx, tx });
      return;
    }
    this.unindexedSince.delete(tx);
    const lines = r.messages.get(tx) ?? null;
    const q = lines ? questionInLines(lines) : null;
    if (!q || q.marketId !== m.datum.marketId) return;
    // The message does not say which version of the text the market hashed: the one that hashes to it.
    for (const v of q.questions) {
      if ((await sha256Hex(questionText(v))) === m.datum.questionHash) {
        l.question = v;
        return;
      }
    }
  }

  /**
   * The transactions that minted `units` (for a market's beacon, its
   * creation), by unit. A unit the provider does not know yet is in neither
   * map; one whose read failed is in `failed`. Koios takes the units still
   * unread in asset_info requests of a few units each (`koiosRuns`,
   * `minting_tx_hash` per row), Blockfrost one assets/{unit} each
   * (`initial_mint_tx_hash`). Answers are kept: a beacon is minted once.
   */
  private async beaconMintTxs(units: string[]): Promise<SettledMints> {
    const minted = new Map<string, string>();
    const failed = new Map<string, unknown>();
    const found = (unit: string, tx: unknown) => {
      if (!isTxHash(tx)) return;
      this.beaconMints.set(unit, tx);
      this.unindexedSince.delete(unit);
      minted.set(unit, tx);
    };
    const todo: string[] = [];
    for (const u of units) {
      const known = this.beaconMints.get(u);
      if (known) minted.set(u, known);
      else todo.push(u);
    }
    if (todo.length === 0) return { minted, failed };
    const p = this.provider;
    if (p instanceof KoiosProvider && p.post) {
      const post = p.post.bind(p);
      const body = (run: string[]) => ({ _asset_list: run.map((u) => [u.slice(0, 56), u.slice(56)]) });
      await Promise.all(
        koiosRuns(todo, body).map(async (run) => {
          try {
            const rows = (await post("asset_info", body(run))) as Array<{
              policy_id?: unknown;
              asset_name?: unknown;
              minting_tx_hash?: unknown;
            }>;
            const wanted = new Set(run);
            for (const r of Array.isArray(rows) ? rows : []) {
              const unit = `${String(r.policy_id ?? "")}${String(r.asset_name ?? "")}`;
              if (wanted.has(unit)) found(unit, r.minting_tx_hash);
            }
          } catch (e) {
            for (const u of run) failed.set(u, e);
          }
        }),
      );
      return { minted, failed };
    }
    await Promise.all(
      todo.map(async (u) => {
        try {
          found(u, ((await p.get(`assets/${u}`)) as { initial_mint_tx_hash?: unknown } | null)?.initial_mint_tx_hash);
        } catch (e) {
          if (!isNotFound(e)) failed.set(u, e);
        }
      }),
    );
    return { minted, failed };
  }

  /**
   * Whether a 404 for `key` (a market's transaction, or its beacon) may still
   * be the indexer catching up. Its age is at least that of `tx` (see
   * `Lookup`), whose block time is `t` (null when unknown), and at least how
   * long its 404s have lasted. Under INDEX_LAG_MS by both, it may; after that
   * a 404 means nothing is there.
   */
  private stillIndexing(key: string, tx: string, t: number | null): boolean {
    const now = this.now();
    if (t !== null && now - t >= INDEX_LAG_MS) return false;
    // A transaction's own block time is its age; a beacon's floor is only a floor, so its 404s are timed too.
    if (t !== null && key === tx) return true;
    const since = this.unindexedSince.get(key) ?? now;
    this.unindexedSince.set(key, since);
    return now - since < INDEX_LAG_MS;
  }

  /**
   * When a transaction reached a block (ms), or null when the provider does
   * not know it: `block_time` of txs/{hash}, or Koios's `tx_timestamp` of
   * tx_info. Other failures throw.
   */
  private async blockTime(txHash: string): Promise<number | null> {
    const p = this.provider;
    let t: unknown;
    if (p instanceof KoiosProvider && p.post) {
      const rows = (await p.post("tx_info", { _tx_hashes: [txHash] })) as Array<{ tx_timestamp?: unknown }>;
      t = Array.isArray(rows) ? rows[0]?.tx_timestamp : undefined;
    } else {
      try {
        t = ((await p.get(`txs/${txHash}`)) as { block_time?: unknown } | null)?.block_time;
      } catch (e) {
        if (isNotFound(e)) return null;
        throw e;
      }
    }
    const s = Number(t);
    return Number.isFinite(s) && s > 0 ? s * 1000 : null;
  }

  // ------------------------------------------------------------- readers

  async listMarkets(): Promise<Market[]> {
    const b = this.resolve();
    const d = this.daoFor(b);
    try {
      const [markets, pools, supply, orders, polls] = await Promise.all([
        sdkListMarkets(this.provider, b.scripts),
        listPools(this.provider, b.scripts),
        policySupply(this.provider, b.scripts.pool.hash),
        this.venueOrders(b),
        this.daoPolls(d),
      ]);
      const now = this.now();
      await this.findFormulas(markets);
      this.operatorKeys = this.stagedKeysOf(markets);
      await this.findQuestions(markets);
      const out = await Promise.all(
        markets.map(async (m) => this.toMarket(b, m, pools, supply, orders, this.daoOf(d, m, polls, now), await this.derivedOf(m, markets))),
      );
      return sortMarkets(out, now);
    } catch (e) {
      throw this.readError(e);
    }
  }

  async getMarket(marketId: string): Promise<Market | null> {
    const b = this.resolve();
    if (!/^[0-9a-fA-F]{64}$/.test(marketId)) return null;
    try {
      const m = await sdkGetMarket(this.provider, b.scripts, marketId.toLowerCase());
      if (!m) return null;
      const d = this.daoFor(b);
      // A derived market's legs come from one read of the market list (null when it fails).
      const legsAndQuestion = async () => {
        await this.findFormulas([m]);
        const all = this.formulas.get(m.datum.marketId) ? await sdkListMarkets(this.provider, b.scripts).catch(() => null) : null;
        await this.findQuestions([m], all ?? [m]);
        return all;
      };
      const [pools, supply, orders, dao, all] = await Promise.all([
        listPools(this.provider, b.scripts, m.datum.marketId),
        policySupply(this.provider, b.scripts.pool.hash),
        this.venueOrders(b),
        this.marketDao(d, m),
        legsAndQuestion(),
        this.learnOperatorKeys(b, m),
      ]);
      const market = await this.toMarket(b, m, pools, supply, orders, dao, await this.derivedOf(m, all));
      if (this.disputeFor(b) && isDisputable(m.datum, this.disputeFor(b)!.info)) {
        market.dispute = this.disputeOf(b, m, await this.bondsOf(b, m.datum.marketId), this.now());
      }
      return market;
    } catch (e) {
      throw this.readError(e);
    }
  }

  /** One market's DAO side, with the uncounted ballots of its polls that take votes (one read per such poll). */
  private async marketDao(d: DaoBase | null, m: MarketUtxo): Promise<MarketDao | null> {
    if (!d || !mayBeDaoResolver(m.datum.resolver)) return null;
    const now = this.now();
    const first = this.daoOf(d, m, await this.daoPolls(d), now);
    if (!first?.polls?.length) return first;
    const votes = new Map<string, ReturnType<typeof castVotesOf>>();
    await Promise.all(
      first.polls
        .filter((p) => p.status !== "Draft")
        .map(async (p) => {
          try {
            votes.set(p.id, castVotesOf(await listVotes(this.provider, d.dao.scripts, p.id)));
          } catch (e) {
            if (isNotFound(e)) votes.set(p.id, castVotesOf([]));
          }
        }),
    );
    return { ...first, polls: first.polls.map((p) => ({ ...p, uncounted: votes.get(p.id) ?? null })) };
  }

  async daoInfo(): Promise<DaoInfo | null> {
    const dao = this.loadedDao();
    if (!dao) return null;
    const [settings, positions] = await Promise.all([
      readDaoSettings(this.provider, dao.scripts).catch(() => null),
      listPositions(this.provider, dao.scripts).catch((e) => (isNotFound(e) ? [] : null)),
    ]);
    return daoInfoOf(dao, settings, positions, `deployments/${this.options.network}.dao.json`);
  }

  /**
   * What a holder holds: the connected wallet's UTxOs (every address of its
   * account, not only the change address), or a bare address's.
   */
  private async holderUtxos(who: Holder): Promise<UTxO[]> {
    if (typeof who !== "string" && who.wallet) {
      try {
        return await who.wallet.getUtxos();
      } catch (e) {
        if (isAccountChange(e)) throw new VerdictError(ACCOUNT_CHANGED);
        throw new VerdictError(`The wallet's UTxOs could not be read: ${friendlyWalletError(e, "read")}`);
      }
    }
    const address = typeof who === "string" ? who : who.address;
    try {
      return await this.provider.fetchAddressUTxOs(address);
    } catch (e) {
      if (isNotFound(e)) return [];
      throw this.readError(e);
    }
  }

  async positionsOf(who: Holder): Promise<Position[]> {
    const b = this.resolve();
    try {
      const [utxos, markets] = await Promise.all([this.holderUtxos(who), sdkListMarkets(this.provider, b.scripts)]);
      return markets
        .map((m) => ({ marketId: m.datum.marketId, ...sdkPositionsOf(utxos, b.scripts, m.datum.marketId) }))
        .filter((p) => p.yes > 0n || p.no > 0n);
    } catch (e) {
      throw this.readError(e);
    }
  }

  async balancesOf(who: Holder, asset?: AssetClass): Promise<Balances> {
    const b = this.resolve();
    const unit = asset ? asset.policy + asset.name : b.record.tusdUnit;
    try {
      const utxos = await this.holderUtxos(who);
      let lovelace = 0n;
      let collateralTotal = 0n;
      for (const u of utxos) {
        lovelace += quantityOf(u, "lovelace");
        collateralTotal += quantityOf(u, unit);
      }
      return { lovelace, collateral: collateralTotal };
    } catch (e) {
      throw this.readError(e);
    }
  }

  async readConfig(): Promise<ProtocolConfig> {
    const b = this.resolve();
    let read: Awaited<ReturnType<typeof sdkReadConfig>>;
    try {
      read = await sdkReadConfig(this.provider, b.scripts);
    } catch (e) {
      throw this.readError(e);
    }
    if (!read) {
      throw new VerdictError("The market settings (S_M) UTxO was not found on chain. The deployment may be incomplete.");
    }
    return protocolConfigOf(read, b.networkId);
  }

  // ------------------------------------------------------------- actions

  private txBuilder(): TxBuilder {
    this.builder ??= new TxBuilder({
      network: this.options.network,
      provider: this.provider,
      ...(this.options.evaluator && { evaluator: this.options.evaluator }),
    });
    return this.builder;
  }

  /** Reference-script UTxOs named by the record, read once (again after a failure). */
  private scriptRefs(): Promise<ScriptRefs> {
    const b = this.resolve();
    this.refs ??= refsFromRecord(this.provider, b.record).catch((e) => {
      this.refs = null;
      throw this.readError(e);
    });
    return this.refs;
  }

  /**
   * True when this build has no code for a script, so it must run from its
   * reference UTxO: every script in record mode, and an order script whose
   * recorded hash the blueprint does not reproduce.
   */
  private codeless(b: Base, n: keyof ScriptRefs): boolean {
    return b.source === "record" || !(b.scripts as Partial<Record<string, { script?: { code?: string } }>>)[n]?.script?.code;
  }

  private async context(needs: (keyof ScriptRefs)[]): Promise<VerdictContext> {
    const b = this.resolve();
    const refs = await this.scriptRefs();
    const required = needs.filter((n) => this.codeless(b, n));
    const missing = required.filter((n) => !refs[n]);
    if (missing.length) {
      // Retry once: the record may have been read before the refs were indexed.
      this.refs = null;
      const again = await this.scriptRefs();
      if (required.some((n) => !again[n])) {
        throw new VerdictError(
          `The ${missing.join(", ")} reference script was not found on chain, and this build has no blueprint to attach it.`,
        );
      }
      return { scripts: b.scripts, clock: this.txBuilder(), refs: again };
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
      throw this.readError(e);
    }
  }

  /** Build with the wallet as payer, sign with wallet.signTx, submit, return the hash. */
  private async send(ctx: ActionContext, action: Action): Promise<TxHash> {
    const wallet = this.walletOf(ctx);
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
      throw this.friendly(e, "build");
    }

    try {
      const witnesses = await wallet.signTx(built.tx, true, false);
      await built.addWitnesses(witnesses);
    } catch (e) {
      throw this.friendly(e, "sign");
    }
    if (built.missing.length > 0) {
      throw new VerdictError("The wallet did not sign for every key this transaction needs. Check the connected account.");
    }

    try {
      await built.submit();
    } catch (e) {
      // The provider may be unreachable from the browser: send the same bytes through the wallet.
      // Never in practice mode, whose provider is the practice ledger: the bytes stay in this tab.
      const code = (e as { code?: string }).code;
      if (code === "REJECTED" || this.mode === "practice") throw this.friendly(e, "submit");
      try {
        await built.submit({ submitter: wallet });
      } catch (e2) {
        throw this.friendly(e2, "submit");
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

  /**
   * Refuse when the wallet no longer speaks for the account the page acts
   * for: the user switched accounts (or networks) in the extension after
   * connecting. Order owners, a market's creator and a dispute's challenger
   * come from `ctx.address`, while the builder pays from the wallet as it is
   * now, so the two must agree.
   */
  private async checkAccount(ctx: ActionContext, wallet: ActionWallet): Promise<void> {
    const b = this.resolve();
    let networkId: number;
    let address: string;
    try {
      [networkId, address] = await Promise.all([wallet.getNetworkId(), wallet.getChangeAddress()]);
    } catch (e) {
      if (isAccountChange(e)) {
        this.options.onAccountChange?.();
        throw new VerdictError(ACCOUNT_CHANGED);
      }
      throw new VerdictError(friendlyWalletError(e, "read"));
    }
    if (networkId !== b.networkId) {
      this.options.onAccountChange?.();
      throw new VerdictError(`Your wallet is on another network than this app (${this.options.network}). Switch the wallet's network and reconnect.`);
    }
    if (address !== ctx.address) {
      this.options.onAccountChange?.();
      throw new VerdictError(ACCOUNT_CHANGED);
    }
  }

  private async act(ctx: ActionContext, needs: (keyof ScriptRefs)[], make: (v: VerdictContext, now: number) => Promise<Action> | Action): Promise<TxHash> {
    await this.checkAccount(ctx, this.walletOf(ctx));
    const v = await this.context(needs);
    const now = await chainTime(this.provider);
    let action: Action;
    try {
      action = await make(v, now);
    } catch (e) {
      throw this.friendly(e, "build");
    }
    return this.send(ctx, action);
  }

  /**
   * On a market priced in wADA, `action` with what it pays in wrapped from
   * ADA and what it pays out unwrapped to ADA, in the same transaction (WR1);
   * on any other market, `action` itself.
   */
  private async inAda(v: VerdictContext, action: Action, collateral: SdkAssetClass, p: { pay?: bigint; receive?: bigint }): Promise<Action> {
    if (!isWada(collateral)) return action;
    const vault = await listVault(this.provider, v.scripts.params.networkId).catch((e) => {
      throw this.readError(e);
    });
    return { window: {}, parts: compose(action, ...sdkInAda(v, collateral, { ...p, vault })) };
  }

  /**
   * Build, sign and submit an action the caller makes from the deployment's
   * context and the tip's time, by the same path as every action here (the
   * account check, collateral, signing, friendly errors). Practice mode uses
   * it for steps this interface leaves to the CLI: a market with a key
   * resolver, a proposal, a sweep.
   */
  runAction(ctx: ActionContext, needs: (keyof ScriptRefs)[], make: (v: VerdictContext, now: number) => Promise<Action> | Action): Promise<TxHash> {
    return this.act(ctx, needs, make);
  }

  async mint(ctx: ActionContext, req: MintRequest): Promise<TxHash> {
    if (req.sets <= 0n) throw new VerdictError("Enter a positive number of sets.");
    return this.act(ctx, ["pool"], async (v, now) => {
      const b = this.resolve();
      const [{ m, pools }, settings] = await Promise.all([
        this.market(req.marketId),
        sdkReadConfig(this.provider, b.scripts).catch((e) => {
          throw this.readError(e);
        }),
      ]);
      if (!settings) throw new VerdictError("The market settings (S_M) UTxO was not found on chain.");
      if (settings.datum.current.paused) {
        throw new VerdictError("New positions are paused by governance. Burning and redeeming stay open.");
      }
      // Top up the largest pool, so the deposit lands where payouts are drawn.
      const target = [...pools].sort((a, c) => (a.collateral === c.collateral ? 0 : a.collateral > c.collateral ? -1 : 1));
      const action = mintSetParts(v, { market: m, settings: settings.utxo, pools: target, k: req.sets, now });
      return this.inAda(v, action, m.datum.collateral, { pay: quoteMint(m.datum, req.sets).deposit });
    });
  }

  async burn(ctx: ActionContext, req: BurnRequest): Promise<TxHash> {
    if (req.sets <= 0n) throw new VerdictError("Enter a positive number of sets.");
    return this.act(ctx, ["pool"], async (v, now) => {
      const { m, pools } = await this.market(req.marketId);
      return this.inAda(v, burnSetParts(v, { market: m, pools, k: req.sets, now }), m.datum.collateral, { receive: req.sets * m.datum.unit });
    });
  }

  async redeem(ctx: ActionContext, req: RedeemRequest): Promise<TxHash> {
    if (req.yes < 0n || req.no < 0n || req.yes + req.no === 0n) {
      throw new VerdictError("Enter how many YES and NO tokens to redeem.");
    }
    return this.act(ctx, ["pool"], async (v, now) => {
      const { m, pools } = await this.market(req.marketId);
      const action = redeemParts(v, { market: m, pools, yes: req.yes, no: req.no, now });
      return this.inAda(v, action, m.datum.collateral, { receive: action.payout });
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

  /**
   * CreateMarket with the attestor group as resolver (`createAttestedMarketParts`
   * in the SDK, whose only input from the group is its credential hash), on
   * the question `adaUsdQuestion(threshold, cutoff)`. No resolver key co-signs:
   * the group's credential is a script, and C11 asks consent of keys only.
   */
  async createMarket(ctx: ActionContext, req: CreateMarketRequest): Promise<CreatedMarket> {
    const threshold = req.threshold.trim();
    if (!THRESHOLD.test(threshold) || Number(threshold) <= 0) {
      throw new VerdictError("Enter the threshold in USD per ADA, like 0.4500.");
    }
    const wallet = this.walletOf(ctx);
    const b = this.resolve();
    const group = this.attestorFor(b);
    if (!group) {
      throw new VerdictError(
        `This build has no attestor group (deployments/${this.options.network}.attestor.json), so it cannot open a market that resolves without a resolver's key.`,
      );
    }
    let marketId = "";
    const txHash = await this.act(ctx, ["outcome"], async (v, now) => {
      const settings = await sdkReadConfig(this.provider, b.scripts).catch((e) => {
        throw this.readError(e);
      });
      if (!settings) throw new VerdictError("The market settings (S_M) UTxO was not found on chain.");
      if (settings.datum.current.paused) throw new VerdictError("Governance has paused new markets.");
      const timeline = adaUsdTimeline(settings.datum.current, now, { tradingMs: req.tradingMs, resolutionMs: req.resolutionMs, claimMs: CLAIM_MS });
      // The question says how a wrong proposal is stopped: by the guardian the market snapshots now.
      const question = adaUsdQuestion(threshold, timeline.cutoff, this.challengeFor(b, settings.datum.current.guardian));
      const questionHash = await sha256Hex(questionText(question));
      const seed = await seedOf(wallet);
      const made = createMarketParts(v, {
        seed,
        settings,
        terms: {
          questionHash,
          collateral: tusdClass(b.scripts),
          unit: settings.datum.current.minUnit > MARKET_UNIT ? settings.datum.current.minUnit : MARKET_UNIT,
          ...timeline,
          resolver: attestorResolver(group.info.hash),
          creator: ctx.address,
        },
        knownScriptResolvers: [group.info.hash],
        now,
      });
      marketId = made.marketId;
      const terms = { threshold, observeAt: timeline.cutoff };
      return { ...made, parts: [...made.parts, message({ text: creationLines({ marketId, questionHash, terms }) })] };
    });
    return { txHash, marketId };
  }

  // ------------------------------------------------------------- the L1 venue
  //
  // Same calls as the CLI's `orders`, `buy`, `sell`, `order-place` and
  // `order-cancel` (off-chain/src/verdict-cli.ts); the payer and signer is the
  // connected wallet, and each action is one transaction.

  venueStatus(): VenueStatus {
    if (!this.options.deployment) return { deployed: false, reason: notDeployedMessage(this.options.network) };
    let b: Base;
    try {
      b = this.resolve();
    } catch (e) {
      return { deployed: false, reason: e instanceof Error ? e.message : String(e) };
    }
    return hasVenue(b.scripts) ? { deployed: true } : { deployed: false, reason: venueMissingMessage(this.options.network) };
  }

  /** The deployment, when it has the venue; a VerdictError otherwise. */
  private venue(): Base {
    const b = this.resolve();
    if (!hasVenue(b.scripts)) throw new VerdictError(venueMissingMessage(this.options.network));
    return b;
  }

  /** A market and its canonical pools, largest to smallest (the mint route tops up the largest). */
  private async tradeMarket(marketId: string): Promise<{ m: MarketUtxo; pools: PoolUtxo[] }> {
    const { m, pools } = await this.market(marketId);
    return { m, pools: [...pools].sort(byCollateralDesc) };
  }

  /** A market's book, with exact asset classes against its own collateral (the CLI's `marketOrders`). */
  private async marketOrders(b: Base, m: MarketUtxo): Promise<OrderUtxo[]> {
    try {
      return await listOrders(this.provider, b.scripts, { marketId: m.datum.marketId, collateral: m.datum.collateral });
    } catch (e) {
      throw this.readError(e);
    }
  }

  /**
   * Every well-formed order at the order address, filled-out ones included
   * (their owners can still cancel), each read against whichever of
   * `collaterals` it trades.
   */
  private async allOrders(b: Base, collaterals: SdkAssetClass[] = []): Promise<OrderUtxo[]> {
    let utxos;
    try {
      utxos = await this.provider.fetchAddressUTxOs(b.scripts.order.address);
    } catch (e) {
      // An address the indexer has never seen is an empty book.
      if (isNotFound(e)) return [];
      throw this.readError(e);
    }
    const known = [tusdClass(b.scripts), ...collaterals];
    return utxos
      .map((u) => {
        const read = known.map((c) => asOrder(u, b.scripts, c, { allowEmpty: true }));
        return read.find((o) => o?.book) ?? read[0] ?? null;
      })
      .filter((o): o is OrderUtxo => o !== null);
  }

  async orderBook(marketId: string, viewer?: string | null): Promise<OrderBook> {
    const b = this.venue();
    const m = await this.readMarket(b, marketId);
    const [orders, now] = await Promise.all([this.marketOrders(b, m), chainTime(this.provider)]);
    let who: SdkCredential | null = null;
    try {
      who = viewer ? ownerOf(viewer) : null;
    } catch {
      who = null;
    }
    return bookOf(orders, m.datum.marketId, now, who);
  }

  async ordersOf(address: string): Promise<OrderView[]> {
    const b = this.venue();
    const owner = ownerOf(address);
    let markets: MarketUtxo[];
    try {
      markets = await sdkListMarkets(this.provider, b.scripts);
    } catch (e) {
      throw this.readError(e);
    }
    const kinds = new Map(markets.map((m) => [assetUnit(m.datum.collateral), m.datum.collateral]));
    const orders = await this.allOrders(b, [...kinds.values()]);
    return orders
      .filter((o) => sameCredential(o.datum.owner, owner))
      .map((o) => {
        // An order trades a market only against that market's own collateral.
        const unit = o.book && assetUnit(o.book.collateral);
        const marketIds = markets.filter((m) => assetUnit(m.datum.collateral) === unit).map((m) => m.datum.marketId);
        return orderViewOf(o, { marketIds, viewer: owner });
      });
  }

  private async readMarket(b: Base, marketId: string): Promise<MarketUtxo> {
    let m: MarketUtxo | null;
    try {
      m = await sdkGetMarket(this.provider, b.scripts, marketId.toLowerCase());
    } catch (e) {
      throw this.readError(e);
    }
    if (!m) throw new VerdictError("Market not found on chain.");
    return m;
  }

  /** buyParts / sellParts for a request, from what the chain holds now. */
  private async tradeAction(v: VerdictContext, req: TradeRequest, now: number, limit: boolean) {
    const b = this.venue();
    const { m, pools } = await this.tradeMarket(req.marketId);
    const [orders, settings, curves] = await Promise.all([
      this.marketOrders(b, m),
      req.action === "buy" ? sdkReadConfig(this.provider, b.scripts).catch(() => null) : Promise.resolve(null),
      // A curve that cannot be read is left out: the book and the sets still quote.
      listCurves(this.provider, b.scripts, { marketId: m.datum.marketId }).catch(() => []),
    ]);
    const common = { market: m, side: req.side, qty: req.qty, orders, pools, curves, now };
    const q =
      req.action === "buy"
        ? buyParts(v, { ...common, settings: settings?.utxo, maxPrice: limit ? req.limit : undefined })
        : sellParts(v, { ...common, minPrice: limit ? req.limit : undefined });
    return Object.assign(q, { asset: m.datum.collateral });
  }

  async quoteTrade(req: TradeRequest): Promise<TradeQuote> {
    const b = this.venue();
    if (req.qty <= 0n) throw new VerdictError("Enter a positive number of tokens.");
    // Quoting builds the parts but never a transaction. With the scripts'
    // code in this build it needs no reference scripts, and waiting for them
    // held up the opening quote by many requests: they are read meanwhile for
    // the trade that may follow. Without the code the parts must name them.
    const pending = this.scriptRefs().catch(() => ({}) as ScriptRefs);
    const refs = TRADE_SCRIPTS.some((n) => this.codeless(b, n)) ? await pending : {};
    const v: VerdictContext = { scripts: b.scripts, clock: this.txBuilder(), refs };
    const now = await chainTime(this.provider);
    try {
      return quoteOf(await this.tradeAction(v, req, now, false), req, b.networkId);
    } catch (e) {
      if (e instanceof VerdictError) throw e;
      return quoteFromError(e, req);
    }
  }

  async trade(ctx: ActionContext, req: TradeRequest): Promise<TxHash> {
    if (req.qty <= 0n) throw new VerdictError("Enter a positive number of tokens.");
    this.venue();
    return this.act(ctx, TRADE_SCRIPTS, async (v, now) => {
      try {
        const q = await this.tradeAction(v, req, now, true);
        return await this.inAda(v, q, q.asset, req.action === "buy" ? { pay: q.collateral } : { receive: q.collateral });
      } catch (e) {
        if (e instanceof VerdictError) throw e;
        const routes = optionsFromError(e instanceof Error ? e.message : String(e));
        if (!routes) throw e;
        const why = routes.map((r) => humanRouteError(r.route, r.error)).join("; ");
        throw new VerdictError(
          req.limit
            ? `The book changed since the quote, and no route fills this ${req.action} at the quoted price any more (${why}). Get a new quote.`
            : `No route can fill this ${req.action} now: ${why}.`,
        );
      }
    });
  }

  /** placeOrderParts exactly as the CLI's `order-place` calls it. */
  private orderAction(v: VerdictContext, md: SdkMarketDatum, req: PlaceOrderRequest, owner: SdkCredential, now: number) {
    if (req.qty <= 0n) throw new VerdictError("Enter a positive quantity.");
    if (req.price <= 0n) throw new VerdictError("Enter a positive price.");
    const minFill = req.minFill ?? 1n;
    if (minFill < 1n || minFill > req.qty) throw new VerdictError("The minimum fill must be between 1 and the quantity.");
    const token = { policy: v.scripts.pool.hash, name: req.side === "Yes" ? yesName(md.marketId) : noName(md.marketId) };
    const common = { owner, market: md, now, validUntil: req.validUntil ?? undefined };
    return req.kind === "ask"
      ? placeOrderParts(v, { ...common, offer: token, amount: req.qty, ask: md.collateral, price: { num: req.price, den: 1n }, minFill })
      : placeOrderParts(v, {
          ...common,
          offer: md.collateral,
          amount: req.qty * req.price,
          ask: token,
          price: { num: 1n, den: req.price },
          minFill: minFill * req.price,
        });
  }

  async previewOrder(req: PlaceOrderRequest): Promise<OrderPreview> {
    const b = this.venue();
    const m = await this.readMarket(b, req.marketId);
    const now = await chainTime(this.provider);
    try {
      const a = this.orderAction({ scripts: b.scripts, clock: this.txBuilder() }, m.datum, req, PREVIEW_OWNER, now);
      return { locks: req.kind === "ask" ? req.qty : req.qty * req.price, lovelace: a.lovelace, validUntil: a.datum.validUntil };
    } catch (e) {
      throw this.friendly(e, "build");
    }
  }

  async placeOrder(ctx: ActionContext, req: PlaceOrderRequest): Promise<TxHash> {
    const b = this.venue();
    const owner = ownerOf(ctx.address);
    return this.act(ctx, [], async (v, now) => {
      const md = (await this.readMarket(b, req.marketId)).datum;
      const action = this.orderAction(v, md, req, owner, now);
      // A bid on a wADA market locks wADA: wrap it from ADA in the same transaction.
      return req.kind === "bid" ? this.inAda(v, action, md.collateral, { pay: req.qty * req.price }) : action;
    });
  }

  async cancelOrders(ctx: ActionContext, req: CancelOrdersRequest): Promise<TxHash> {
    const b = this.venue();
    if (req.refs.length === 0) throw new VerdictError("Choose an order to cancel.");
    const owner = ownerOf(ctx.address);
    return this.act(ctx, ["order"], async (v) => {
      const all = await this.allOrders(b);
      const orders = req.refs.map((r) => {
        const o = all.find((x) => x.utxo.input.txHash === r.txHash && x.utxo.input.outputIndex === r.outputIndex);
        if (!o) throw new VerdictError(`Order ${r.txHash.slice(0, 8)}…#${r.outputIndex} is no longer open. Refresh.`);
        if (!sameCredential(o.datum.owner, owner)) {
          throw new VerdictError(`Order ${r.txHash.slice(0, 8)}…#${r.outputIndex} is not owned by the connected wallet.`);
        }
        return o;
      });
      const action = cancelOrderParts(v, { orders });
      // wADA an order hands back (an ask's proceeds or a bid's offer on a
      // wADA market) is unwrapped to ADA in the same transaction. If the
      // vault cannot pay it out exactly, the wADA comes back as it is: it
      // unwraps at any time.
      const wada = orders.reduce((n, o) => n + quantityOf(o.utxo, assetUnit(wadaClass())), 0n);
      if (wada === 0n) return action;
      return this.inAda(v, action, wadaClass(), { receive: wada }).catch(() => action);
    });
  }

  // ------------------------------------------------- curves and collect orders (../liquidity.ts)

  async curvesOf(marketId: string, viewer?: string | null): Promise<CurveView[]> {
    const b = this.resolve();
    const m = await this.readMarket(b, marketId);
    let curves;
    try {
      curves = await listCurves(this.provider, b.scripts, { marketId: m.datum.marketId });
    } catch (e) {
      throw this.readError(e);
    }
    let who: SdkCredential | null = null;
    try {
      who = viewer ? ownerOf(viewer) : null;
    } catch {
      who = null;
    }
    return curves.map((c) => curveViewOf(c, m.datum, b.networkId, who)).sort(byYesPrice);
  }

  /** Open a curve from complete sets the wallet already holds (no minting here: the CLI's curve-open can). */
  async openCurve(ctx: ActionContext, req: OpenCurveRequest): Promise<TxHash> {
    if (req.sets <= 0n) throw new VerdictError("Enter a positive number of sets.");
    const b = this.resolve();
    const owner = ownerOf(ctx.address);
    return this.act(ctx, [], async (v, now) => {
      const m = await this.readMarket(b, req.marketId);
      const { yes, no } = openingReserves(req.sets, req.priceBps);
      const held = sdkPositionsOf(await this.holderUtxos(ctx), b.scripts, m.datum.marketId);
      if (held.yes < yes || held.no < no) {
        throw new VerdictError(`This curve locks ${yes} YES and ${no} NO; the wallet holds ${held.yes} YES and ${held.no} NO. Mint more sets, then open it.`);
      }
      return openCurveParts(v, { owner, market: m.datum, yes, no, feeBps: req.feeBps, now });
    });
  }

  /** Close one of the connected wallet's curves (CV1): its YES, NO and ADA come back to the wallet. */
  async closeCurve(ctx: ActionContext, ref: OutRef): Promise<TxHash> {
    const b = this.resolve();
    const owner = ownerOf(ctx.address);
    return this.act(ctx, [], async (v) => {
      let curves;
      try {
        curves = await listCurves(this.provider, b.scripts, { owner });
      } catch (e) {
        throw this.readError(e);
      }
      const c = curves.find((x) => x.utxo.input.txHash === ref.txHash && x.utxo.input.outputIndex === ref.outputIndex);
      if (!c) throw new VerdictError("This curve is no longer open, or the connected wallet does not own it. Refresh.");
      return closeCurveParts(v, { curves: c });
    });
  }

  /** A collect order (CO1): an ask at 0.99 of the unit, valid until the claim deadline. */
  async placeCollectOrder(ctx: ActionContext, req: CollectOrderRequest): Promise<TxHash> {
    const b = this.venue();
    if (req.qty <= 0n) throw new VerdictError("Enter a positive quantity.");
    const owner = ownerOf(ctx.address);
    return this.act(ctx, [], async (v, now) => {
      const md = (await this.readMarket(b, req.marketId)).datum;
      return collectOrderParts(v, { owner, market: md, side: req.side, qty: req.qty, now });
    });
  }

  // ------------------------------------------------------------- trade tape

  async tape(marketId: string, cursor?: TapeCursor | null): Promise<TapePageView> {
    const b = this.resolve();
    const m = await this.readMarket(b, marketId);
    const now = await chainTime(this.provider);
    const kind = this.provider instanceof KoiosProvider ? "koios" : "blockfrost";
    try {
      const page = await readMarketTape(this.provider, kind, b.scripts, m.datum, {
        cursor: (cursor as Parameters<typeof readMarketTape>[4]["cursor"]) ?? null,
        now,
      });
      return { rows: page.events, cursor: page.cursor, requests: page.requests };
    } catch (e) {
      throw this.readError(e);
    }
  }

  // ------------------------------------------------------------- price cover

  /** Collaterals priced in US dollars on this network: the deployment's tUSD and Circle's USDCx. */
  private usdCollaterals(b: Base): AssetClass[] {
    const usdcx = USDCX[this.options.network];
    return [tusdClass(b.scripts), ...(usdcx ? [assetClassOf(usdcx)] : [])];
  }

  async findCover(req: CoverRequest): Promise<CoverMatch[]> {
    const b = this.resolve();
    const [markets, now] = await Promise.all([this.listMarkets(), chainTime(this.provider)]);
    return coverMatches(markets, req, this.usdCollaterals(b), now);
  }

  async quoteCover(marketId: string, req: CoverRequest): Promise<CoverQuote> {
    const m = await this.getMarket(marketId);
    if (!m) throw new VerdictError("Market not found on chain.");
    const qty = coverQtyOf(m, req);
    return coverQuoteOf(m, req, qty, await this.quoteTrade({ marketId: m.datum.marketId, action: "buy", side: "No", qty }));
  }

  /** writeCoverParts from what the chain holds now, for `owner`. */
  private async writeCoverAction(v: VerdictContext, req: WriteCoverRequest, owner: SdkCredential, now: number) {
    const b = this.venue();
    const shown = await this.getMarket(req.marketId);
    if (!shown) throw new VerdictError("Market not found on chain.");
    checkWriteCover(shown, req, now);
    const [{ m, pools }, settings] = await Promise.all([
      this.tradeMarket(req.marketId),
      sdkReadConfig(this.provider, b.scripts).catch((e) => {
        throw this.readError(e);
      }),
    ]);
    if (!settings) throw new VerdictError("The market settings (S_M) UTxO was not found on chain.");
    if (settings.datum.current.paused) throw new VerdictError("New positions are paused by governance. Burning and redeeming stay open.");
    const a = writeCoverParts(v, {
      market: m,
      settings: settings.utxo,
      pools,
      sets: req.sets,
      premium: req.premium,
      owner,
      now,
      minFill: req.minFill,
      validUntil: req.validUntil ?? undefined,
    });
    return { shown, a };
  }

  async previewWriteCover(req: WriteCoverRequest): Promise<WriteCoverPreview> {
    const b = this.venue();
    const now = await chainTime(this.provider);
    const v: VerdictContext = { scripts: b.scripts, clock: this.txBuilder() };
    try {
      const { shown, a } = await this.writeCoverAction(v, req, PREVIEW_OWNER, now);
      return writeCoverPreviewOf(shown, req, a.deposit, a.lovelace, a.ask.validUntil);
    } catch (e) {
      throw this.friendly(e, "build");
    }
  }

  async writeCover(ctx: ActionContext, req: WriteCoverRequest): Promise<TxHash> {
    this.venue();
    const owner = ownerOf(ctx.address);
    return this.act(ctx, ["pool"], async (v, now) => (await this.writeCoverAction(v, req, owner, now)).a);
  }

  // ------------------------------------------------------------- resolution evidence

  /**
   * The CIP-20 messages (label 674) of transactions, by hash: null where a
   * transaction has none. Koios serves tx_metadata by POST; Blockfrost-style
   * providers per transaction.
   */
  private async txMessages(hashes: string[]): Promise<Map<string, string[] | null>> {
    const { messages, failed } = await this.txMessagesSettled(hashes);
    for (const e of failed.values()) throw e;
    return messages;
  }

  /**
   * Like `txMessages`, but a read that fails is reported in `failed` (by
   * hash, with its error) instead of failing them all. A transaction the
   * provider does not know (404) has no message: null in `messages`, and
   * listed in `unknown`, as is one Koios has no row for. Koios takes the
   * hashes in tx_metadata requests of a few each (`koiosRuns`).
   */
  private async txMessagesSettled(hashes: string[]): Promise<SettledMessages> {
    const messages = new Map<string, string[] | null>();
    const failed = new Map<string, unknown>();
    const unknown = new Set<string>();
    if (hashes.length === 0) return { messages, failed, unknown };
    const p = this.provider;
    if (p instanceof KoiosProvider && p.post) {
      const post = p.post.bind(p);
      const body = (run: string[]) => ({ _tx_hashes: run });
      await Promise.all(
        koiosRuns(hashes, body).map(async (run) => {
          try {
            const rows = (await post("tx_metadata", body(run))) as Array<{ tx_hash?: string; metadata?: unknown }>;
            for (const r of Array.isArray(rows) ? rows : []) if (r.tx_hash) messages.set(r.tx_hash, cip20Lines(r.metadata ?? null));
            for (const h of run) if (!messages.has(h)) unknown.add(h);
          } catch (e) {
            for (const h of run) failed.set(h, e);
          }
        }),
      );
      return { messages, failed, unknown };
    }
    for (const h of hashes) {
      try {
        messages.set(h, cip20Lines(await p.get(`txs/${h}/metadata`)));
      } catch (e) {
        if (isNotFound(e)) {
          messages.set(h, null);
          unknown.add(h);
        } else failed.set(h, e);
      }
    }
    return { messages, failed, unknown };
  }

  async evidenceOf(market: Market): Promise<EvidenceSet> {
    const d = market.datum;
    const staged = this.options.stage?.().find((s) => s.marketId === d.marketId) ?? null;
    // The market UTxO was last written by its latest resolution step (propose, veto or arbitrate).
    const hashes = new Set<string>(staged ? resolutionTxs(staged) : []);
    if (d.status.type !== "Open" && market.beaconRef && isTxHash(market.beaconRef.txHash)) hashes.add(market.beaconRef.txHash);
    const checkedTxs = [...hashes];
    const notes: string[] = [];
    const onChain: Evidence[] = [];
    try {
      const messages = await this.txMessages(checkedTxs);
      for (const h of checkedTxs) {
        const lines = messages.get(h);
        const e = lines ? evidenceFromLines(lines, h) : null;
        // Evidence names its market; a message about another market is not this one's.
        if (e && e.marketId === d.marketId) onChain.push(e);
      }
      if (checkedTxs.length > 0 && onChain.length === 0) {
        notes.push("The resolution transactions carry no Verdict evidence in a CIP-20 message.");
      }
    } catch (e) {
      notes.push(`The resolution transactions' messages could not be read: ${this.describe(e)}`);
    }
    return { onChain, stage: staged ? stageEvidence(staged) : null, checkedTxs, notes };
  }

  // ------------------------------------------------------------- attestations (L3)

  private async resolutionTx(txHash: string, rewardAddress: string): Promise<ResolutionTx | null> {
    const known = this.resolutionTxs.get(txHash);
    if (known) return known;
    const cbor = await fetchTxCbor(this.provider, txHash);
    if (cbor === null) return null;
    const r = readResolutionTx(cbor, rewardAddress);
    this.resolutionTxs.set(txHash, r);
    return r;
  }

  /**
   * The proposing transaction of an attestor-resolved market, found where
   * `evidenceOf` looks (the stage record's proposal, else the transaction
   * that last wrote the market UTxO) and, after a veto or a decision, by
   * following the market input those steps spent back to the proposal. Its
   * withdrawal at the group's reward address carries the signature.
   */
  // ------------------------------------------------------------- disputes

  /** The dispute script with its code, inside an action. */
  private disputeScriptsIn(v: VerdictContext, b: Base): DisputeScripts {
    const d = this.disputeFor(b);
    if (!d) throw new VerdictError(`This build has no dispute guardian (deployments/${this.options.network}.dispute.json).`);
    return disputeScripts(v, { arbiter: d.loaded.record.arbiter, bond: d.loaded.record.bond });
  }

  async disputeResult(ctx: ActionContext, req: { marketId: string }): Promise<TxHash> {
    const b = this.resolve();
    return this.act(ctx, ["outcome"], async (v, now) => {
      const m = await this.readMarket(b, req.marketId);
      return challengeParts(v, this.disputeScriptsIn(v, b), { market: m, challenger: ctx.address, now });
    });
  }

  async letResultStand(ctx: ActionContext, req: { marketId: string }): Promise<TxHash> {
    const b = this.resolve();
    return this.act(ctx, ["outcome"], async (v, now) => {
      const m = await this.readMarket(b, req.marketId);
      const [bond] = (await this.bondsOf(b, req.marketId)) ?? [];
      if (!bond) throw new VerdictError("No bond was found for this dispute.");
      return standParts(v, this.disputeScriptsIn(v, b), { market: m, bond, now });
    });
  }

  async settleBond(ctx: ActionContext, req: { marketId: string }): Promise<TxHash> {
    const b = this.resolve();
    return this.act(ctx, ["outcome"], async (v, now) => {
      const [bond] = (await this.bondsOf(b, req.marketId)) ?? [];
      if (!bond) throw new VerdictError("No bond was found for this market.");
      const m = now > bond.bond.claimDeadline ? null : await this.readMarket(b, req.marketId);
      return settleBondParts(v, this.disputeScriptsIn(v, b), { bond, market: m, now });
    });
  }

  async disputeInfo(): Promise<DisputeInfo | null> {
    return this.disputeFor(this.resolve())?.info ?? null;
  }

  async attestorInfo(): Promise<AttestorInfo | null> {
    if (!this.options.deployment) return null;
    const a = this.attestorFor(this.resolve());
    return a ? { ...a.info } : null;
  }

  async attestationOf(market: Market): Promise<AttestationEvidence> {
    const none = (reason: string, txHash: string | null = null): AttestationEvidence => ({
      txHash,
      signature: null,
      outcome: null,
      reason,
    });
    const d = market.datum;
    const a = this.attestorFor(this.resolve());
    if (!a || !market.attestor || market.attestor.hash !== a.info.hash) return none("this build has no attestor group for this market");
    if (d.status.type === "Open") return none("nothing has been proposed");
    const staged = this.options.stage?.().find((s) => s.marketId === d.marketId)?.txs.propose;
    const starts = [...new Set([staged, market.beaconRef?.txHash].filter(isTxHash))];
    if (starts.length === 0) return none("the market's transactions are not known");
    const reward = a.info.rewardAddress;
    let reason = "the proposing transaction was not found";
    for (const start of starts) {
      let h: string | null = start;
      // Propose, veto, arbitrate: the proposal is at most two steps back.
      for (let hop = 0; hop < 3 && h; hop++) {
        let r: ResolutionTx | null;
        try {
          r = await this.resolutionTx(h, reward);
        } catch (e) {
          reason = `transaction ${h.slice(0, 8)}… could not be read: ${this.describe(e)}`;
          break;
        }
        if (!r) {
          reason = `the provider does not serve transaction ${h.slice(0, 8)}…`;
          break;
        }
        if (r.step?.kind === "ProposeResolution") {
          if (r.attestation.kind === "bytes") return { txHash: h, signature: r.attestation.hex, outcome: r.step.outcome, reason: null };
          return {
            ...none(
              r.attestation.kind === "none"
                ? "the proposing transaction has no withdrawal redeemer at the group's reward address"
                : "the withdrawal redeemer at the group's reward address is not a byte string",
              h,
            ),
            outcome: r.step.outcome,
          };
        }
        if (!r.step || !r.spent) {
          reason = `transaction ${h.slice(0, 8)}… is not a resolution step of this market`;
          break;
        }
        h = r.spent.txHash;
      }
    }
    return none(reason);
  }

  observe(observeAt: number): Promise<Observation> {
    return (this.options.observe ?? sdkObserve)(observeAt);
  }
}
