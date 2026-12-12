// TypeScript mirrors of the on-chain types in on-chain/lib/verdict/types.ak,
// plus the derived views the UI works with.
//
// Conventions:
// - Byte strings (hashes, policy ids, asset names, market ids) are lowercase hex.
// - Times are POSIX milliseconds, exactly as stored in the datums.
// - Token and collateral quantities are bigint in base units.
// - Addresses are bech32 strings (the datum's Address decoded off-chain).

import type { Formula } from "verdict-off-chain";

export type Hex = string;
export type PosixMs = number;
export type TxHash = Hex;

/** `AssetClass { policy, name }`. Collateral is always matched by both. */
export interface AssetClass {
  policy: Hex;
  name: Hex;
}

/** `Outcome { Yes No VoidOutcome }`. */
export type Outcome = "Yes" | "No" | "Void";

/** `cardano/address.Credential`. */
export type Credential =
  | { type: "VerificationKey"; hash: Hex }
  | { type: "Script"; hash: Hex };

/** `Resolver { Single PerOutcome }`. */
export type Resolver =
  | { type: "Single"; credential: Credential }
  | { type: "PerOutcome"; yes: Credential; no: Credential; void: Credential };

/** `Status` stored in the market datum. */
export type Status =
  | { type: "Open" }
  | { type: "Proposed"; outcome: Outcome; finalizeAfter: PosixMs }
  | { type: "Disputed"; proposed: Outcome; decideBy: PosixMs }
  | { type: "Decided"; outcome: Outcome };

/** `Effective { Final(Outcome) TimedOut Pending }`. */
export type Effective =
  | { type: "Final"; outcome: Outcome }
  | { type: "TimedOut" }
  | { type: "Pending" };

/** `MarketDatum`: immutable terms plus the mutable `status`. */
export interface MarketDatum {
  marketId: Hex;
  questionHash: Hex;
  collateral: AssetClass;
  unit: bigint;
  cutoff: PosixMs;
  resolveAfter: PosixMs;
  resolutionTimeout: PosixMs;
  challengeWindow: number;
  claimDeadline: PosixMs;
  resolver: Resolver;
  guardian: Credential;
  mintFeeBps: number;
  creatorShareBps: number;
  feeAddress: string;
  creator: string;
  status: Status;
}

/** `PoolDatum`: the snapshot every pool UTxO carries (what Sweep reads). */
export interface PoolDatum {
  marketId: Hex;
  collateral: AssetClass;
  claimDeadline: PosixMs;
  feeAddress: string;
  creator: string;
  creatorShareBps: number;
}

export interface OutRef {
  txHash: TxHash;
  outputIndex: number;
}

/** One pool UTxO of a market. A market's collateral is the sum over pools. */
export interface Pool {
  ref: OutRef;
  datum: PoolDatum;
  collateral: bigint;
  lovelace: bigint;
}

/** `MarketConfig`, stored in the `current` / `next` fields of S_M. */
export interface MarketConfig {
  paused: boolean;
  feeAddress: string;
  guardian: Credential;
  allowedCollateral: AssetClass[];
  minUnit: bigint;
  creationFeeLovelace: bigint;
  mintFeeBps: number;
  creatorShareBps: number;
  challengeWindow: number;
  minTradingWindow: number;
  minResolutionWindow: number;
  minClaimWindow: number;
}

/** The governed protocol configuration as read from the S_M Settings UTxO. */
export interface ProtocolConfig {
  current: MarketConfig;
  next: MarketConfig | null;
  /** When `next` may be applied (POSIX ms), or null when nothing is queued. */
  nextApply: PosixMs | null;
  /** UTxO of the Settings token, when known. */
  settingsRef: OutRef | null;
}

/** Off-chain question document, verified against `questionHash`. */
export interface QuestionDoc {
  title: string;
  description: string;
  sources: string[];
  voidRule: string;
}

/** Display labels for credentials, when the reader can classify them. */
export interface RoleLabels {
  resolver?: string;
  guardian?: string;
}

/** A market as the UI sees it: datum plus pools, supply and metadata. */
export interface Market {
  datum: MarketDatum;
  /** UTxO holding the market beacon, when known. */
  beaconRef: OutRef | null;
  question: QuestionDoc | null;
  /** True when the question document hashes to `datum.questionHash`. */
  questionVerified: boolean;
  labels: RoleLabels;
  pools: Pool[];
  /** Circulating YES / NO supply, or null when it could not be read (unknown, not zero). */
  supply: { yes: bigint; no: bigint } | null;
  /**
   * Indicative YES probability: the mid of the market's YES book when it has
   * both a bid and an ask of at least a minimum size (see `impliedYesOf`), else null.
   */
  impliedYes: number | null;
  /** When the market was created (POSIX ms), when known. */
  createdAt: PosixMs | null;
  /** DAO resolution (L2): set when the resolver is this build's DAO's effects for the market, else null. */
  dao: MarketDao | null;
  /** Attestor resolution (L3): the group, when the resolver is this build's attestor group's credential, else null. */
  attestor: AttestorInfo | null;
  /** Open disputes: set when the market's guardian is this build's dispute script, else null. */
  dispute?: MarketDispute | null;
  /** True when this build's stage record names the market: one the deployment's operator staged. */
  staged?: boolean;
  /** Resolution by other markets: set when the resolver is the `derived` instance of a formula this app found (../derived.ts), else unset or null. */
  derived?: MarketDerived | null;
  /** True when a single key resolves the market and it is the deployment operator's (the staged markets' resolver key). */
  operatorResolver?: boolean;
  /** The hosted keeper: set when the resolver is this build's keeper credential (deployments/<network>.keeper.json, checked), else unset or null. */
  keeper?: KeeperInfo | null;
  /** Practice mode only: true when a single key resolves the market and it is one of the practice session's own wallets. */
  practiceResolver?: boolean;
  /**
   * Why the question could not be looked up, when reading the market's
   * transaction failed (it is tried again on the next read). Unset or null
   * when the lookup finished, whether or not it found the question.
   */
  questionError?: string | null;
  /** What this app's checks found wrong with the market's terms (../checks.ts). */
  warnings?: MarketWarning[];
}

/** A leg of a derived market, as read with it (`derivedView` in ../derived.ts takes these). */
export interface DerivedLeg {
  marketId: Hex;
  cutoff: PosixMs;
  resolutionTimeout: PosixMs;
  status: Status;
  /** Its question's title, when known. */
  title: string | null;
}

/** A market resolved by other markets: its formula, whose `derived` instance is the market's resolver. */
export interface MarketDerived {
  formula: Formula;
  /** The instance's script hash (the market's resolver). */
  hash: Hex;
  /**
   * The legs found among this deployment's markets, in the formula's order;
   * a leg not found (retired, or no market here) is left out. Null when the
   * markets could not be read.
   */
  legs: DerivedLeg[] | null;
}

/**
 * A problem with a market's terms, found in the browser. A `serious` one
 * means the market may be a trap (its answer can be known while it trades,
 * it can only time out, nobody known to this app resolves it, or nobody can
 * tell what it asks): such markets are left out of the default market list.
 */
export interface MarketWarning {
  level: "serious" | "caution";
  code:
    | "question-unknown"
    | "question-unread"
    | "observe-before-cutoff"
    | "observe-after-timeout"
    | "observe-not-at-cutoff"
    | "resolver-key"
    | "resolver-unknown"
    | "derived-leg-closes-first"
    | "derived-leg-missing"
    | "keeper-terms"
    | "challenge-text"
    | "timeout-far";
  /** A few words for the market list. */
  tag: string;
  /** A sentence for the market page. */
  text: string;
}

/**
 * The hosted keeper this build knows (deployments/<network>.keeper.json,
 * checked): a scheduled job that proposes the result of the markets naming its
 * resolver credential, a native script requiring the keeper's one key.
 */
export interface KeeperInfo {
  /** The keeper's payment key hash, the one key its resolver script requires. */
  keyHash: Hex;
  /** The resolver script's hash, which a keeper-resolved market names as its resolver. */
  hash: Hex;
  /** The script's reward address; a proposal withdraws 0 from it. */
  rewardAddress: string;
  /** Where the keeper's scheduled runs are listed (an https URL), or null. */
  runs: string | null;
  /** True when the record lists this market among those the operator opened for the keeper. */
  recorded: boolean;
  /** Where the record came from, for display. */
  source: string;
}

/** The dispute guardian this build knows (deployments/<network>.dispute.json, checked). */
export interface DisputeInfo {
  /** Lovelace a challenger locks. */
  bond: bigint;
  hash: Hex;
  /** Where bonds are locked. */
  address: string;
  arbiter: Credential;
  /** "2-of-3 guardian multisig", when the arbiter is one the deployment names. */
  arbiterLabel: string | null;
  registerTx: TxHash | null;
  source: string;
}

/** A bond locked by a dispute. */
export interface BondView {
  ref: OutRef;
  lovelace: bigint;
  /** Where the bond goes back to (bech32). */
  challenger: string;
  proposed: Outcome;
  claimDeadline: PosixMs;
  /** What settling it would do now. */
  fate: "returned" | "forfeited" | "pending";
}

export interface MarketDispute {
  info: DisputeInfo;
  /** The bond of this market's dispute: null when nobody disputed it, or the arbiter vetoed on its own. */
  bond: BondView | null;
  /** From when anyone may let a disputed proposal stand (POSIX ms), while disputed. */
  standFrom: PosixMs | null;
  /** A dispute the operator staged (dispute-demo.json): its steps, and what became of the bond. */
  history?: { steps: { step: string; tx: TxHash }[]; bond: string | null } | null;
}

/** A holder's YES / NO balance in one market. */
export interface Position {
  marketId: Hex;
  yes: bigint;
  no: bigint;
}

/** Wallet balances relevant to Verdict. */
export interface Balances {
  lovelace: bigint;
  collateral: bigint;
}

// ------------------------------------------------------------------ the L1 venue

/** A position side. */
export type Side = "Yes" | "No";

/** An `ask` sells the position token for collateral; a `bid` buys it with collateral. */
export type OrderKind = "ask" | "bid";

/** Collateral base units per token, as an exact ratio (6 decimals: 620000/1 is 0.62 tUSD). */
export interface Price {
  num: bigint;
  den: bigint;
}

/** One limit order as the UI sees it, in a market's book or in a holder's list. */
export interface OrderView {
  ref: OutRef;
  /** The market it trades, when it is one of the listed markets. */
  marketId: Hex | null;
  /** Null when the order is not position-for-collateral (outside every book). */
  side: Side | null;
  kind: OrderKind | null;
  /** What it is priced in (null outside every book). */
  collateral: AssetClass | null;
  /** Collateral base units per token (null outside every book). */
  price: Price | null;
  /** Whole tokens it still sells (ask) or can still buy (bid). */
  size: bigint;
  /** Smallest fill, in tokens, unless a fill takes the whole order. */
  minFill: bigint;
  /** Last time a fill may be valid (POSIX ms), or null for no limit. */
  validUntil: PosixMs | null;
  owner: Credential;
  /** Offer left: tokens for an ask, collateral for a bid. */
  offered: bigint;
  /** What fills paid in so far (collateral for an ask, tokens for a bid): the owner's to take back. */
  proceeds: bigint;
  lovelace: bigint;
  /** True when the viewer (see `orderBook` / `ordersOf`) owns it. */
  mine: boolean;
}

export interface BookSide {
  /** Best (highest) bid and best (lowest) ask, or null. */
  bid: OrderView | null;
  ask: OrderView | null;
  /** Every live bid and ask, best at the top. */
  bids: OrderView[];
  asks: OrderView[];
}

/** One event of a market's trade tape (spec §12). Field names follow the SDK's `TapeEvent`. */
export interface TapeRow {
  kind: "create" | "fill" | "mint" | "burn" | "redeem" | "propose" | "dispute" | "decide" | "final" | "timeout" | "retire";
  /** Block time; for "final" and "timeout", the moment the market reached it. */
  time: PosixMs;
  /** Null for "final" and "timeout": time made them, not a transaction. */
  txHash: TxHash | null;
  /** fill: the token traded; redeem: the side burnt (absent when both were). */
  side?: Side;
  /** fill: "buy" when the taker bought `side` from an ask, "sell" when it sold into a bid. */
  taker?: "buy" | "sell";
  /** fill and redeem: tokens; mint and burn: complete sets. */
  qty?: bigint;
  /** fill: collateral base units per token of `side`. */
  price?: bigint;
  /** fill: the price as a percentage of the unit. */
  pct?: number;
  /** fill: the YES price it implies, as a percentage. */
  yesPct?: number;
  /** fill: collateral paid; mint: deposited (fee included); burn and redeem: paid out. */
  collateral?: bigint;
  /** propose, decide, final: the result; dispute: the result disputed. */
  outcome?: Outcome;
  /** fill: the order filled. */
  order?: OutRef;
}

/** Where the next page of a tape starts; pass it back as it is. */
export type TapeCursor = object;

/** A page of a market's trade tape, newest to oldest. */
export interface TapePageView {
  rows: TapeRow[];
  /** Null when there is nothing older. */
  cursor: TapeCursor | null;
  /** Requests this page made: provider lists, and transactions read. */
  requests: { lists: number; txs: number };
}

// ------------------------------------------------------------------ price cover (spec §13)

/** A market that covers a fall in ADA (SDK `findCover`), best at the top. */
export interface CoverMatch {
  marketId: Hex;
  /** USD per ADA, as the question writes it. */
  threshold: string;
  /** When the price is read (POSIX ms). */
  observeAt: PosixMs;
  /** The threshold is the worry price, and it is read on the date asked (same UTC day). */
  exact: boolean;
  /** (threshold − worry) / worry in basis points: above zero, the cover pays in more cases than asked. */
  thresholdGapBps: number;
  /** observeAt − the date asked (ms). */
  dateGapMs: number;
  collateral: AssetClass;
  unit: bigint;
  /** Cover can be bought until then. */
  cutoff: PosixMs;
}

/** One line of a payoff table, in collateral base units. */
export interface CoverPayoffRow {
  /**
   * ADA/USD at the observation ("0.2700"); "void" when the market voids, or
   * "timeout" when nobody proposes a result before its resolution timeout:
   * in both, each token pays half a unit.
   */
  case: string;
  /** The holding's value then; null for "void" and "timeout". */
  holding: bigint | null;
  /** What the cover pays. */
  coverPays: bigint;
  /** The holding plus the cover, less the premium; null for "void" and "timeout". */
  withCover: bigint | null;
}

/** Price cover on one market, quoted from its live book. */
export interface CoverQuote {
  marketId: Hex;
  /** NO tokens the cover is. */
  qty: bigint;
  /** What it pays if ADA ends below the threshold (qty · unit). */
  payout: bigint;
  /** What it costs now (the buy's net cost), or null when nothing can fill it. */
  premium: bigint | null;
  /** The premium as a share of the payout, in basis points. */
  premiumBps: number | null;
  /** The buy to send with `trade()`, capped at the quoted premium; null when nothing can fill it. */
  buy: { marketId: Hex; action: "buy"; side: "No"; qty: bigint; limit: Price } | null;
  /** The trade quote it came from (routes, fills). */
  quote: TradeQuote;
  /** The buyer's result at prices around the threshold, priced with this premium (zero when none). */
  payoff: CoverPayoffRow[];
  /** Why it cannot be bought, when `buy` is null. */
  error: string | null;
}

/** What writing cover locks and earns, before it is signed. */
export interface WriteCoverPreview {
  /** Collateral the sets cost, the mint fee included. */
  deposit: bigint;
  /** Lovelace locked with the ask, returned when it is filled out or cancelled. */
  lovelace: bigint;
  /** When the ask expires (the cutoff at the latest). */
  validUntil: PosixMs | null;
  /** YES the writer keeps: one per set. */
  keepsYes: bigint;
  /** The writer's net per outcome if every ask fills, and if none does (then cancelled and burnt). */
  payoff: { case: "above" | "below" | "void" | "timeout" | "unfilled"; writerNet: bigint }[];
}

export interface OrderBook {
  marketId: Hex;
  yes: BookSide;
  no: BookSide;
  /** Orders left out because they can no longer be filled (past valid_until). */
  expired: number;
}

/** Whether this network has the order venue. */
export type VenueStatus = { deployed: true } | { deployed: false; reason: string };

export type TradeAction = "buy" | "sell";

/**
 * `book` fills orders; `mint` mints sets and sells the other side; `burn` buys
 * the other side and burns sets; `curve` trades with a maker's curve (minting
 * sets for a buy, burning them for a sell).
 */
export type TradeRoute = "book" | "mint" | "burn" | "curve";

export interface TradeFill {
  ref: OutRef;
  /** Offer units taken from the order. */
  take: bigint;
  /** Ask units paid into the order. */
  give: bigint;
}

export interface RouteQuote {
  route: TradeRoute;
  /** Collateral paid (buy) or received (sell), net; a mint includes its fee. */
  collateral: bigint;
  /** Lovelace the trade leaves in outputs (continuation top-ups, a fresh pool's minimum). */
  lovelace: bigint;
  fills: TradeFill[];
  /** The curve a `curve` route trades with, and what the trade does with it. */
  curve?: RouteCurve;
}

/** The curve of a `curve` route: whose it is, its fee, and how many complete sets the trade mints or burns. */
export interface RouteCurve {
  ref: OutRef;
  /** The maker's address (bech32): the curve's owner, who alone can close it. */
  owner: string;
  feeBps: number;
  sets: bigint;
}

/**
 * A maker's curve (spec §5, `curve`): one UTxO of a market's YES and NO that
 * quotes both sides at every size along a constant product with a fee.
 */
export interface CurveView {
  ref: OutRef;
  marketId: Hex;
  /** The maker's address (bech32), from the owner credential, with no stake part. */
  owner: string;
  yes: bigint;
  no: bigint;
  /** Fee on what each trade pays in, in basis points (0 to 1000). */
  feeBps: number;
  /** YES's marginal price in collateral base units per token: unit · no / (yes + no). */
  yesPrice: Price;
  /** Collateral a buy of `qty` YES through this curve alone pays (the sets it mints, fee included); null when the curve cannot supply that many. */
  costs: { qty: bigint; collateral: bigint | null }[];
  lovelace: bigint;
  /** True when the viewer owns it. */
  mine: boolean;
}

export interface RouteUnavailable {
  route: TradeRoute;
  error: string;
}

export type RouteOption = RouteQuote | RouteUnavailable;

export interface TradeQuote {
  action: TradeAction;
  side: Side;
  qty: bigint;
  /** The route a trade takes now, or null when none can fill it. */
  chosen: RouteQuote | null;
  /** Every route considered, chosen one included. */
  options: RouteOption[];
  /** Why nothing can fill it, when `chosen` is null. */
  error: string | null;
}

/** What placing an order locks, before it is signed. */
export interface OrderPreview {
  /** Offer locked: tokens for an ask, collateral for a bid. */
  locks: bigint;
  /** Lovelace locked with the order, returned when it is cancelled. */
  lovelace: bigint;
  /** When it expires (the cutoff at the latest). */
  validUntil: PosixMs | null;
}

// ------------------------------------------------------------------ resolution evidence

/** Each source's close (USD per ADA) at an observation, or null where it has none. */
export interface Observation {
  kraken: number | null;
  coinbase: number | null;
}

/** What a resolution step stated about its sources. */
export interface Evidence {
  /** `propose`, `veto` or `decide` (from a CIP-20 message), or `stage` (the stage record). */
  action: string;
  /** The outcome the step states (for the stage record: what its observation gives). */
  outcome: Outcome | null;
  /** The market it is about. */
  marketId: Hex;
  observation: Observation;
  source: "metadata" | "stage";
  /** The transaction that carried it, when it is on chain. */
  txHash: TxHash | null;
  threshold: string | null;
  observeAt: PosixMs | null;
}

export interface EvidenceSet {
  /** Evidence found in CIP-20 messages of the market's resolution transactions. */
  onChain: Evidence[];
  /** The stage record's observation of this market, when it has one. */
  stage: Evidence | null;
  /** Transactions whose messages were read. */
  checkedTxs: TxHash[];
  /** Why some evidence could not be read. */
  notes: string[];
}

// ------------------------------------------------------------------ DAO resolution (L2)
//
// A DAO-resolved market names `PerOutcome { yes, no, void }` as its resolver:
// three resolve_effect scripts bound to the market, one per side. A poll of
// the DAO lists those hashes as its options, in that order. Stake-token
// amounts are bigint in base units, like every other quantity here.

/** Poll phase at a time (the SDK's `pollPhase`). */
export type PollPhase =
  | "Draft" // waiting to be accepted
  | "Rejectable" // draft window over without acceptance
  | "Voting"
  | "VotingClosed" // voting window over, EndVotingStage due
  | "Tally" // counting votes
  | "Ended"; // tally window over: EndProposal due

/** The DAO's thresholds, in stake-token base units. `execute` is the least a winner needs. */
export interface DaoThresholds {
  create: bigint;
  cosign: bigint;
  accept: bigint;
  vote: bigint;
  execute: bigint;
}

/** Phase lengths in ms. */
export interface DaoTimings {
  draftLength: number;
  votingLength: number;
  tallyLength: number;
}

/** Stake per poll option. */
export interface VoteTotals {
  yes: bigint;
  no: bigint;
  void: bigint;
}

/** One DAO poll on a market. */
export interface PollView {
  /** Poll id: the proposal NFT's asset name. */
  id: Hex;
  ref: OutRef;
  /** Status stored in the poll's datum. */
  status: "Draft" | "Voting" | "Tally";
  /** Phase when read; `pollPhaseAt` (../dao.ts) recomputes it as time passes. */
  phase: PollPhase;
  times: { start: PosixMs; draftEnd: PosixMs; votingEnd: PosixMs; tallyEnd: PosixMs };
  /** Thresholds the poll was opened with. */
  thresholds: DaoThresholds;
  /** Cosigning stake, while a draft. */
  cosigningStake: bigint | null;
  /** Stake counted so far per option, once in its tally; null before. */
  tally: VoteTotals | null;
  /**
   * The side ending the poll would propose, from its tally: a unique top
   * option with at least `thresholds.execute`. Null before the tally, on a
   * tie, or below the threshold.
   */
  winner: { outcome: Outcome; votes: bigint } | null;
  /** Ballots cast and not yet counted into the tally, when read (the market page reads them). */
  uncounted: { totals: VoteTotals; votes: number } | null;
  /**
   * The poll's address when it is the proposal script's with a stake part
   * attached (a key, a script or a pointer), not the DAO's own poll address;
   * null at that address. The DAO and the market's effects count such a poll
   * like any other.
   */
  stakeVariantAddress: string | null;
}

/** The DAO side of a DAO-resolved market. */
export interface MarketDao {
  /** The resolve_effect script hashes its resolver names, in poll-option order. */
  effects: { yes: Hex; no: Hex; void: Hex };
  /**
   * Which resolve_effect build those scripts are. "current" also checks that a
   * poll lists the market's three options and that its draft is set to end at
   * or after `resolveAfter` (RE4: start_time + draft_length), however early it
   * is accepted; "v1" markets were created before that check.
   */
  version: "current" | "v1";
  /** Its polls (usually none or one), or null when the DAO's polls could not be read. */
  polls: PollView[] | null;
}

/** One of the DAO's validators. */
export interface DaoValidator {
  key: "settings" | "stake" | "proposal" | "vote";
  label: string;
  hash: Hex;
  address: string;
}

/** The DAO that resolves DAO markets, as the Protocol page and the poll panel show it. */
export interface DaoInfo {
  /** The token staked to vote. `label` is its asset name as text ("VGOV") when printable. */
  stakeToken: { policy: Hex; name: Hex; unit: Hex; label: string };
  thresholds: DaoThresholds;
  timings: DaoTimings;
  /** Where the thresholds and timings were read: the DAO's Settings UTxO, or the record when that was not readable. */
  rulesSource: "chain" | "record";
  validators: DaoValidator[];
  settingsNftUnit: Hex;
  /** UTxO of the DAO's Settings NFT, when read. */
  settingsRef: OutRef | null;
  /** Who may change the thresholds and phase lengths, and the delay before a change applies (ms). */
  settingsAuth: Credential;
  applyDelay: number;
  launchTx: TxHash | null;
  /** Open stake positions and the stake they hold, when read. */
  staked: { positions: number; total: bigint } | null;
  /** Where the record came from, for display. */
  source: string;
}

// ------------------------------------------------------------------ attestor resolution (L3)
//
// An attestor-resolved market names `Single(Script(h))` as its resolver, h
// being a t-of-n BLS attestor group's bls_attestor instance. Proposing its
// outcome runs that script as a withdraw-0 whose redeemer is the group's
// 48-byte signature over the network tag, outcome policy, market and outcome.

/** The attestor group of this build (deployments/<network>.attestor.json, checked). */
export interface AttestorInfo {
  threshold: number;
  size: number;
  /** Text every message of the group starts with, binding it to one network ("verdict-preprod"). */
  networkTag: string;
  /** The group's 96-byte compressed G2 public key. */
  groupKey: Hex;
  /** The outcome policy the group's messages name: this deployment's. */
  outcomePolicy: Hex;
  /** The group's bls_attestor credential hash, which an attestor-resolved market names as its resolver. */
  hash: Hex;
  /** The credential's reward address; a proposal withdraws 0 from it. */
  rewardAddress: string;
  registerTx: TxHash | null;
  /** Where the record came from, for display. */
  source: string;
}

/** What the proposing transaction of an attestor-resolved market carries (see `VerdictClient.attestationOf`). */
export interface AttestationEvidence {
  /** The proposing transaction, when found. */
  txHash: TxHash | null;
  /** The redeemer of its withdrawal at the group's reward address, as hex bytes; null when not read. */
  signature: Hex | null;
  /** The outcome that transaction proposed (its market spend redeemer), when read. */
  outcome: Outcome | null;
  /** Why the signature could not be read. */
  reason: string | null;
}

/** The group's signature on a market's proposal, checked in the browser (`checkAttestation`). */
export interface AttestationCheck {
  /** `valid` or `invalid` against the group key; `unchecked` (see `reason`); `unproposed` before any proposal. */
  status: "valid" | "invalid" | "unchecked" | "unproposed";
  /** The outcome the signature was checked for. */
  outcome: Outcome | null;
  txHash: TxHash | null;
  signature: Hex | null;
  /** The message checked: blake2b-256 of network tag, outcome policy, market id and outcome tag. */
  message: Hex | null;
  reason: string | null;
}

/** Lifecycle phases (spec C.1). */
export type Phase =
  | "Trading"
  | "Closed"
  | "Challenge"
  | "Dispute"
  | "Final"
  | "TimedOut"
  | "Expired";

export const PHASES: readonly Phase[] = [
  "Trading",
  "Closed",
  "Challenge",
  "Dispute",
  "Final",
  "TimedOut",
  "Expired",
];
