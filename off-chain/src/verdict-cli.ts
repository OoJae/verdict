// The Verdict commands of src/cli.ts. Every command takes `--network
// devnet|preview|preprod` (default: devnet when ../.env has INDEXER_URL, else
// CARDANO_NETWORK); those that submit act as a role of MNEMONIC (see
// ROLE_ACCOUNTS in ./deploy-node.ts) chosen with `--as <role>`. The commands
// that only read (markets, stats, smoke without --tx, orders, curves, vault, dao-polls,
// bonds, grants, events, and the keepers' report-only modes) need no MNEMONIC.
// `--ttl 2m` sets how long a transaction stays valid. An option's value
// follows it or an `=` (`--max-price 0.6`, `--max-price=0.6`); an option a
// command does not take, a value given to one that takes none
// (`--dry-run=true`), or an argument past a command's last one is an error.
//
// Each command's usage, what it does, how many arguments it reads and its
// default role are in ./cli-usage.ts, which `help` and `<command> --help`
// print. The checks made before building (the market's phase, the role's
// key, the role's funds) are in ./cli-checks.ts. Open disputes and results
// as credentials run in ./dispute-cli.ts, range events in ./event-cli.ts, combo
// tickets in ./combo-cli.ts, and curves, wrapped ADA and collect orders in
// ./liquidity-cli.ts.
//
// The hosted keeper (keeper, keeper-id, keeper-fund) runs in ./keeper-cli.ts
// (docs/keeper.md); market-create --resolver keeper names its credential.
//
// Derived markets (market-create --combo/--range/--given, derived-propose) run in
// ./derived-node.ts; resolver-run and guardian-watch also serve them.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

import { message } from "@meshsdk/core";

import {
  type Role,
  ROLES,
  defaultNetwork,
  deployFromEnv,
  deploymentPath,
  loadRecord,
  questionsPath,
  recordQuestion,
  runtimeFromEnv,
  type VerdictRuntime,
} from "./deploy-node.js";
import { safeErrorText } from "./node.js";
import {
  type Action,
  adaUsdQuestion,
  adaUsdTerms,
  adaUsdTimeline,
  applyConfigParts,
  arbitrateParts,
  type AssetClass,
  assetClassOf,
  assetLabel,
  assetUnit,
  bestBidAsk,
  burnSetParts,
  buyParts,
  cancelOrderParts,
  createAttestedMarketParts,
  creationLines,
  createDaoMarketParts,
  createMarketParts,
  creatorAuth,
  curvePrice,
  atStakeVariant,
  checkFormula,
  comboFormula,
  createDerivedMarketParts,
  derivedQuestion,
  derivedScripts,
  derivedTimeline,
  type Formula,
  formulaMarketIds,
  givenFormula,
  isRegistered,
  type Leg,
  rangeFormula,
  listPolls,
  pollCannotPropose,
  pollPhase,
  pollsForMarket,
  POLL_START_MS,
  pollTimes,
  pollWinner,
  faucetParts,
  fee,
  getMarket,
  guardianOf,
  inAda,
  isAttestedMarket,
  isCanonicalPool,
  isWada,
  listCurves,
  listVault,
  listMarkets,
  listOrders,
  listPools,
  type MarketConfig,
  marketConfigToData,
  marketTimeline,
  type MarketUtxo,
  mergePoolsParts,
  mintSetParts,
  noName,
  type OrderUtxo,
  type Outcome,
  phaseOf,
  placeOrderParts,
  type PollUtxo,
  type PoolUtxo,
  positionsOf,
  proposeConfigParts,
  quoteMint,
  proposeResolutionParts,
  type QuestionDoc,
  questionText,
  type Rational,
  readCommittee,
  readConfig,
  readOrder,
  redeemParts,
  retiredPoolGroups,
  retireParts,
  sameAssetClass,
  sellParts,
  type Side,
  stakePartOf,
  sweepParts,
  type TradeOption,
  type TradeQuote,
  tusdClass,
  upperBound,
  USDCX,
  type VerdictContext,
  vetoParts,
  wadaClass,
  yesName,
} from "./verdict/index.js";
import { smoke } from "./smoke.js";
import { nodeStageDeps, stageDemo, stagePath, stageProfileFor } from "./stage-demo.js";
import { guardianRound, type KeeperEvent, questionsByHash, resolverRound } from "./keepers/watch.js";
import { beaconMintTx, txMessage, withChainQuestions } from "./keepers/questions.js";
import {
  castVote,
  daoPath,
  daoRound,
  DEFAULT_DAO_RULES,
  deployDao,
  openPoll,
  requireDao,
  stakeVgov,
} from "./dao-node.js";
import {
  attest,
  attestorPath,
  attestorRound,
  DEFAULT_GROUP,
  deployAttestor,
  loadAttestorRecord,
  proposeAttested,
  requireAttestor,
} from "./attestor-node.js";
import { formatStats, ordersOnEveryBook, resolverKind, statsOf } from "./stats.js";
import { DISPUTE_COMMANDS, runDisputeCommand } from "./dispute-cli.js";
import { LIQUIDITY_COMMANDS, runLiquidityCommand } from "./liquidity-cli.js";
import { EVENT_COMMANDS, runEventCommand } from "./event-cli.js";
import { COMBO_COMMANDS, runComboCommand } from "./combo-cli.js";
import { challengeFor, disputeOrNull } from "./dispute-node.js";
import { KEEPER_COMMANDS, runKeeperCommand, runKeeperFund } from "./keeper-cli.js";
import { addKeeperMarket, hostedResolverFor, keeperPath } from "./keeper-node.js";
import { hostedResolverCredential } from "./verdict/index.js";
import { findDerived, loadDerivedRecord, proposeDerived, recordDerived } from "./derived-node.js";
import { derivedRound } from "./keepers/derived.js";
import { checkArity, commandHelp, takesAs, USAGE, usageLine } from "./cli-usage.js";
import {
  checkCreatorKey,
  checkResolverKey,
  marketIdOf,
  needCollateral,
  needPositions,
  refuseOutOfPhase,
  rolesWithKey,
  withPlainShortfalls,
} from "./cli-checks.js";

export const VERDICT_COMMANDS = [
  "deploy",
  "faucet",
  "markets",
  "stats",
  "market-create",
  "market-mint",
  "market-burn",
  "market-propose",
  "market-veto",
  "market-arbitrate",
  "market-redeem",
  "market-merge",
  "market-sweep",
  "market-retire",
  "collateral-allow",
  "stage-demo",
  "smoke",
  "resolver-run",
  "guardian-watch",
  "orders",
  "order-place",
  "order-cancel",
  "buy",
  "sell",
  "mm-quote",
  "dao-deploy",
  "dao-stake",
  "dao-poll",
  "dao-vote",
  "dao-polls",
  "dao-advance",
  "attest-deploy",
  "attest-sign",
  "attest-propose",
  "attestor-run",
  "derived-propose",
  ...DISPUTE_COMMANDS,
  ...KEEPER_COMMANDS,
  ...EVENT_COMMANDS,
  ...COMBO_COMMANDS,
  ...LIQUIDITY_COMMANDS,
] as const;

type Flags = Record<string, string | true>;

type VerdictCommand = (typeof VERDICT_COMMANDS)[number];

/** Options every command takes. */
const COMMON_FLAGS = ["network", "as", "ttl"];

/** Each command's own options, besides COMMON_FLAGS. */
const COMMAND_FLAGS: Record<VerdictCommand, string[]> = {
  deploy: ["vault"],
  faucet: ["to"],
  markets: [],
  stats: ["json"],
  "market-create": ["doc", "ada-usd", "trading", "resolution", "claim", "unit", "collateral", "resolver", "dao", "attestor", "combo", "range", "given", "then"],
  "market-mint": [],
  "market-burn": [],
  "market-propose": [],
  "market-veto": [],
  "market-arbitrate": [],
  "market-redeem": [],
  "market-merge": [],
  "market-sweep": [],
  "market-retire": [],
  "collateral-allow": [],
  "stage-demo": [],
  smoke: ["tx", "site"],
  "resolver-run": ["dry-run", "every"],
  "guardian-watch": ["veto", "arbitrate", "every"],
  orders: [],
  "order-place": ["min-fill", "until"],
  "order-cancel": [],
  buy: ["max-price"],
  sell: ["min-price"],
  "mm-quote": ["mid", "spread", "size"],
  "dao-deploy": ["execute", "draft", "voting", "tally"],
  "dao-stake": [],
  "dao-poll": ["start"],
  "dao-vote": ["poll"],
  "dao-polls": [],
  "dao-advance": ["every"],
  "attest-deploy": ["threshold", "size"],
  "attest-sign": ["signers"],
  "attest-propose": ["signers"],
  "attestor-run": ["signers", "dry-run", "every"],
  "derived-propose": [],
  "dispute-deploy": ["bond", "min-claim"],
  bonds: [],
  "market-dispute": [],
  "bond-settle": ["dry-run", "every"],
  "grant-on": ["to", "vest", "recover"],
  grants: [],
  "grant-claim": [],
  "grant-recover": [],
  keeper: ["dry-run", "max-tx", "max-ada", "min-balance", "others", "jobs", "summary", "lock"],
  "keeper-id": ["write"],
  "keeper-fund": [],
  "event-deploy": [],
  events: [],
  "event-create": ["ada-usd", "ranges", "options", "doc", "labels", "trading", "resolution", "claim", "unit", "collateral", "resolver", "dao", "attestor"],
  "event-mint": [],
  "event-burn": [],
  "event-redeem": [],
  "event-sweep": [],
  "combo-deploy": ["window", "ref"],
  combos: [],
  "combo-quote": ["on-void", "until", "settle-by"],
  "combo-take": [],
  "combo-cancel": [],
  "combo-settle": ["all", "max", "dry-run", "every"],
  curves: [],
  "curve-open": ["price", "fee", "replace"],
  "curve-close": [],
  wrap: [],
  unwrap: [],
  vault: [],
  "collect-order": ["tip"],
  "collect-run": ["dry-run", "every", "min-profit"],
};

/** The options that take no value; every other option takes one. */
const BOOLEAN_FLAGS = new Set(["vault", "json", "dao", "attestor", "tx", "dry-run", "veto", "arbitrate", "write", "ref", "all"]);

const ALL_FLAGS = new Set([...COMMON_FLAGS, ...Object.values(COMMAND_FLAGS).flat()]);

/**
 * Split argv into positionals and options: `--flag value` or `--flag=value`,
 * and a bare `--flag` for the options that take no value. With a command,
 * only its options are accepted. An unknown option, a value given to an
 * option that takes none, a missing or empty value, or an option given twice
 * is an error: an option dropped or misread (`--max-price=0.60`, `--dry-run
 * now`) would change what is sent.
 */
export function parseArgs(argv: string[], command?: string): { args: string[]; flags: Flags } {
  const own = command !== undefined && Object.hasOwn(COMMAND_FLAGS, command) ? COMMAND_FLAGS[command as VerdictCommand] : null;
  // A command that acts as fixed roles, or only reads, refuses --as rather than ignoring it.
  const common = own !== null && !takesAs(command!) ? COMMON_FLAGS.filter((f) => f !== "as") : COMMON_FLAGS;
  const allowed = own === null ? ALL_FLAGS : new Set([...common, ...own]);
  const args: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    // A negative number is an argument, so the command can say what it must be.
    if (/^-\d/.test(a)) {
      args.push(a);
      continue;
    }
    if (!a.startsWith("--")) {
      // `-dry-run` or `—max-price` (a dash a phone or editor substituted) would
      // otherwise pass as a positional argument and be ignored.
      if (/^[-\u2010-\u2015\u2212]/.test(a)) throw new Error(`Unknown option ${a} (options start with --)`);
      args.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (!allowed.has(name)) {
      const u = command === undefined ? undefined : USAGE[command];
      if (name === "as" && u && "none" in u.as) throw new Error(`${command} takes no --as: ${u.as.none}`);
      const options = [...allowed].map((f) => `--${f}`).join(", ");
      throw new Error(`Unknown option --${name}${own === null ? "" : ` for ${command} (it takes ${options})`}`);
    }
    if (Object.hasOwn(flags, name)) throw new Error(`--${name} is given twice`);
    if (BOOLEAN_FLAGS.has(name)) {
      if (eq >= 0) throw new Error(`--${name} takes no value (got --${name}=${a.slice(eq + 1)})`);
      flags[name] = true;
      continue;
    }
    let value: string | undefined;
    if (eq >= 0) value = a.slice(eq + 1);
    else if (i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) value = argv[++i];
    if (value === undefined || value.trim() === "") throw new Error(`--${name} needs a value`);
    flags[name] = value;
  }
  return { args, flags };
}

/** "90s", "10m", "2h", "1d" or plain milliseconds. */
export function parseDuration(s: string): number {
  const m = /^(\d+)(ms|s|m|h|d)?$/.exec(s.trim());
  if (!m) throw new Error(`Not a duration: ${s} (e.g. 90s, 10m, 2h, 1d)`);
  const n = Number(m[1]);
  const mult = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[(m[2] ?? "ms") as "ms"];
  return n * mult;
}

/**
 * A derived market's formula from market-create's options: `--combo
 * id[:yes|no],…` (each leg's side, Yes by default), `--range low,high` (two
 * market ids) or `--given id[:yes|no] --then id`. Null without any of them.
 */
export function formulaOfFlags(flags: Flags): Formula | null {
  const leg = (s: string, sided: boolean): Leg => {
    const m = /^([0-9a-fA-F]{64})(?::(yes|no))?$/i.exec(s.trim());
    if (!m || (!sided && m[2] !== undefined)) {
      throw new Error(`Not a leg: ${s} (a market id, 64 hex digits${sided ? ", optionally followed by :yes or :no" : ""})`);
    }
    return { marketId: m[1]!.toLowerCase(), side: m[2]?.toLowerCase() === "no" ? "No" : "Yes" };
  };
  const given = [flags.combo, flags.range, flags.given].filter((f) => f !== undefined).length;
  if (flags.then !== undefined && flags.given === undefined) throw new Error("--then goes with --given");
  if (given === 0) return null;
  if (given > 1) throw new Error("A derived market has one formula: --combo, --range or --given");
  let f: Formula;
  if (typeof flags.combo === "string") {
    f = comboFormula(flags.combo.split(",").map((l) => leg(l, true)));
  } else if (typeof flags.range === "string") {
    const ids = flags.range.split(",");
    if (ids.length !== 2) throw new Error("--range takes two market ids: the lower threshold's, then the higher one's");
    f = rangeFormula(leg(ids[0]!, false).marketId, leg(ids[1]!, false).marketId);
  } else {
    if (typeof flags.then !== "string") throw new Error("--given needs --then <marketId>, the market whose outcome it takes");
    const c = leg(String(flags.given), true);
    f = givenFormula(c.marketId, leg(flags.then, false).marketId, c.side);
  }
  checkFormula(f);
  return f;
}

function outcomeOf(s: string | undefined): Outcome {
  switch ((s ?? "").toLowerCase()) {
    case "yes":
      return "Yes";
    case "no":
      return "No";
    case "void":
      return "Void";
    default:
      throw new Error("Outcome must be yes, no or void");
  }
}

function roleOf(s: string | true | undefined, fallback: Role): Role {
  if (s === undefined || s === true) return fallback;
  if (!(ROLES as string[]).includes(s)) throw new Error(`Unknown role "${s}" (one of ${ROLES.join(", ")})`);
  return s as Role;
}

/** Refuse fewer than `n` arguments with the command's usage. */
function need(args: string[], n: number, command: string): void {
  if (args.length < n) throw new Error(usageLine(command));
}

/** The market a typed id (or the start of one) names. */
async function marketOf(rt: VerdictRuntime, typed: string): Promise<MarketUtxo> {
  const id = await marketIdOf(rt, typed);
  const m = await getMarket(rt.provider, rt.scripts, id);
  if (!m) throw new Error(`No market ${id} on ${rt.network}: it was retired, or never created (just markets lists the live ones)`);
  return m;
}

/** A whole number of base units for `what`, at least 1. */
function positiveInt(s: string | undefined, what: string): bigint {
  if (s === undefined || !/^\d+$/.test(s) || BigInt(s) <= 0n) throw new Error(`${what} must be a positive whole number${s === undefined ? "" : `; got ${s}`}`);
  return BigInt(s);
}

async function canonicalPools(rt: VerdictRuntime, m: MarketUtxo): Promise<PoolUtxo[]> {
  const pools = await listPools(rt.provider, rt.scripts, m.datum.marketId);
  return pools.filter((p) => isCanonicalPool(p, m.datum, rt.scripts)).sort((a, b) => (b.collateral > a.collateral ? 1 : -1));
}

const fmtTime = (ms: number) => new Date(ms).toISOString();

// ------------------------------------------------------------------ DAO helpers

const STAKE_PART = { key: "a stake key", script: "a stake script", pointer: "a stake pointer" } as const;

/** The caution for a poll at a stake-variant address, which names the kind of stake part it has. */
export function stakeVariantNote(address: string): string {
  const part = stakePartOf(address);
  return (
    `this poll sits at the proposal script with ${part ? STAKE_PART[part] : "a stake part"} attached, not at the DAO's poll address. ` +
    "The DAO and the market's effects count it like any other poll."
  );
}

/**
 * The market's other polls, and how to vote in them. `unable`: why a poll can
 * never propose it; `voted`: the polls `who` has voted in, which a position
 * votes in once.
 */
function otherPolls(others: PollUtxo[], now: number, unable: ReadonlyMap<string, string>, who: string, voted: ReadonlySet<string>): string {
  const lines = others.map((p) => {
    const why = unable.get(p.id);
    const mine = voted.has(p.id) ? `; ${who} voted in it` : "";
    return `  ${p.id}  ${pollPhase(p.datum, now)}, voting until ${fmtTime(pollTimes(p.datum).votingEnd)}${mine}${why ? `; cannot propose: ${why}` : ""}`;
  });
  return [
    `${others.length} other poll(s) on this market (the earliest ended with a winner proposes; one that cannot propose never does); ` +
      `dao-vote --poll <id> votes in one, --poll all in each that can propose and ${who} has not voted in:`,
    ...lines,
  ].join("\n");
}

// ------------------------------------------------------------------ venue helpers

/** tUSD (and every venue price) has 6 decimals: "0.62" is 620000 base units. */
const PRICE_DECIMALS = 6;

/** A positive decimal price ("0.62") as collateral base units per token. */
export function parsePrice(s: string): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s.trim());
  if (!m || (m[2] ?? "").length > PRICE_DECIMALS) {
    throw new Error(`Not a price: ${s} (tUSD per token, at most ${PRICE_DECIMALS} decimals, e.g. 0.62)`);
  }
  const base = BigInt(m[1]!) * 10n ** BigInt(PRICE_DECIMALS) + BigInt((m[2] ?? "").padEnd(PRICE_DECIMALS, "0") || "0");
  if (base <= 0n) throw new Error(`The price must be positive: ${s}`);
  return base;
}

/** Collateral base units (or a rational of them) as a decimal tUSD amount. */
export function fmtPrice(v: bigint | Rational): string {
  const r = typeof v === "bigint" ? { num: v, den: 1n } : v;
  const scale = 10n ** BigInt(PRICE_DECIMALS);
  const neg = r.num < 0n;
  const n = neg ? -r.num : r.num;
  const q = (n + r.den / 2n) / r.den; // whole base units (6 decimals), rounded
  const whole = q / scale;
  const frac = (q % scale).toString().padStart(PRICE_DECIMALS, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}

function sideOf(s: string | undefined): Side {
  switch ((s ?? "").toLowerCase()) {
    case "yes":
      return "Yes";
    case "no":
      return "No";
    default:
      throw new Error("The side must be yes or no");
  }
}

/** "--signers 1,3,5" as attestor numbers; without the flag, attestors 1 to `threshold`. */
function signersOf(s: string | true | undefined, threshold: number): number[] {
  if (s === undefined || s === true) return Array.from({ length: threshold }, (_, i) => i + 1);
  if (!/^\d+(,\d+)*$/.test(s)) throw new Error(`--signers takes attestor numbers, like 1,3,5`);
  return s.split(",").map(Number);
}

/** "<txHash>#<index>" as an out ref. */
export function parseOutRef(s: string): { txHash: string; outputIndex: number } {
  const m = /^([0-9a-fA-F]{64})#(\d+)$/.exec(s.trim());
  if (!m) throw new Error(`Not an out ref: ${s} (expected <txHash>#<index>)`);
  return { txHash: m[1]!.toLowerCase(), outputIndex: Number(m[2]) };
}

const refText = (o: OrderUtxo) => `${o.utxo.input.txHash}#${o.utxo.input.outputIndex}`;

/**
 * `a`, valid for at most `ttlMs` from `now`. Faucet, order and cancel actions
 * need no window of their own; one that expires keeps a transaction whose
 * submit was lost from landing long after the command was run again.
 */
function expiring<A extends Action>(ctx: VerdictContext, a: A, now: number, ttlMs: number): A {
  const until = upperBound(ctx, now, ttlMs);
  return { ...a, window: { ...a.window, until: a.window.until === undefined ? until : Math.min(a.window.until, until) } };
}

/** `--collateral`: "usdcx" on a network that has it, "tusd", "wada" (wrapped ADA), or a unit (policy id + asset name, hex). */
function collateralOf(rt: VerdictRuntime, v: string): AssetClass {
  if (v.toLowerCase() === "tusd") return tusdClass(rt.scripts);
  if (v.toLowerCase() === "wada" || v.toLowerCase() === "ada") return wadaClass();
  if (v.toLowerCase() === "usdcx") {
    const unit = USDCX[rt.network];
    if (!unit) throw new Error(`USDCx is not on ${rt.network}`);
    return assetClassOf(unit);
  }
  return assetClassOf(v);
}

/** Whether two market configs are the same, field by field (as their Plutus data). */
function sameConfig(a: MarketConfig, b: MarketConfig): boolean {
  const text = (c: MarketConfig) =>
    JSON.stringify(marketConfigToData(c), (_k, v: unknown) => (typeof v === "bigint" ? `${v}n` : typeof v === "string" ? v.toLowerCase() : v));
  return text(a) === text(b);
}

/**
 * On a market priced in wADA, the wrap of what a transaction pays in and the
 * unwrap of what it pays out (WR1), so the role pays and is paid in ADA.
 * Nothing on any other market.
 */
async function inAdaFor(rt: VerdictRuntime, collateral: AssetClass, p: { pay?: bigint; receive?: bigint }): Promise<Action[]> {
  if (!isWada(collateral)) return [];
  return inAda(rt.ctx, collateral, { ...p, vault: await listVault(rt.provider, rt.scripts.params.networkId) });
}

/**
 * `action` with the wrap or unwrap of inAdaFor in the same transaction. Those
 * need no window of their own, so the action keeps its window; with none, it
 * is `action` itself.
 */
function withAda<A extends Action>(action: A, ada: Action[]): A {
  return ada.length === 0 ? action : { ...action, parts: [...action.parts, ...ada.flatMap((a) => a.parts)] };
}

/** A market's book, with exact asset classes against its own collateral. */
async function marketOrders(rt: VerdictRuntime, m: MarketUtxo): Promise<OrderUtxo[]> {
  return listOrders(rt.provider, rt.scripts, { marketId: m.datum.marketId, collateral: m.datum.collateral });
}

/**
 * `orders` on a market that is gone: its book cannot be shown, but orders made
 * on it may still hold funds, and only their owners can take them back.
 */
async function retiredOrders(rt: VerdictRuntime, id: string): Promise<void> {
  const settings = await readConfig(rt.provider, rt.scripts);
  const collaterals = settings?.datum.current.allowedCollateral ?? [tusdClass(rt.scripts)];
  const lists = rt.scripts.order
    ? await Promise.all(collaterals.map((collateral) => listOrders(rt.provider, rt.scripts, { marketId: id, collateral, allowEmpty: true })))
    : [];
  const left = ordersOnEveryBook(lists).filter((o) => o.offered > 0n || o.proceeds > 0n);
  if (left.length === 0) throw new Error(`No market ${id} on ${rt.network}, and no order on its book holds funds (just markets lists the live markets)`);
  console.log(`No market ${id} on ${rt.network}: it was retired. ${left.length} order(s) made on it still hold funds; each owner takes them back with order-cancel <ref>:`);
  for (const o of left) {
    const b = o.book!;
    console.log(`  ${b.side.toUpperCase()} ${b.kind} ${refText(o)}  ${roleName(rt, o)}: ${amountText(rt, o.datum.offer, o.offered)} left, ${amountText(rt, o.datum.ask, o.proceeds)} of proceeds`);
  }
}

function roleName(rt: VerdictRuntime, o: OrderUtxo): string {
  const owner = o.datum.owner;
  const role = owner.kind === "key" ? ROLES.find((r) => rt.wallets[r].pkh === owner.hash) : undefined;
  return role ?? `${owner.kind}:${owner.hash.slice(0, 12)}…`;
}

/** Who resolves a market: a key (and the role that holds it), the DAO, the attestor group or another script. */
function resolverText(rt: VerdictRuntime, m: MarketUtxo, attestorHash: string | null): string {
  const r = m.datum.resolver;
  switch (resolverKind(m, attestorHash)) {
    case "dao":
      return "the DAO (its polls propose)";
    case "attestor":
      return "the attestor group";
    case "key": {
      const hash = r.kind === "single" ? r.credential.hash : "";
      const role = rolesWithKey(rt, hash)[0];
      return `key ${hash.slice(0, 12)}…${role ? ` (${role})` : ""}`;
    }
    default:
      return `script ${r.kind === "single" ? r.credential.hash.slice(0, 12) : ""}…`;
  }
}

/** Lovelace as ADA, which has 6 decimals as well. */
const fmtAda = (lovelace: bigint) => `${fmtPrice(lovelace)} ADA`;

/** `n` of asset `a`: a count of this deployment's YES or NO, else an amount of collateral. */
function amountText(rt: VerdictRuntime, a: AssetClass, n: bigint): string {
  // A position token's name starts with its side byte: 01 for YES, 00 for NO.
  if (a.policy === rt.scripts.pool.hash) return `${n} ${a.name.startsWith("01") ? "YES" : "NO"}`;
  return `${fmtPrice(n)} ${assetLabel(a)}`;
}

function printQuote(rt: VerdictRuntime, q: TradeQuote & { options: TradeOption[] }, symbol: string, dir: "buy" | "sell"): void {
  const per = { num: q.collateral, den: q.qty };
  console.log(`  route ${q.route}: ${fmtPrice(q.collateral)} ${symbol} (${fmtPrice(per)} per token), ${fmtAda(q.lovelace)} left in outputs`);
  for (const f of q.fills) {
    const d = f.order.datum;
    console.log(`  fill ${refText(f.order)}: takes ${amountText(rt, d.offer, f.take)}, gives ${amountText(rt, d.ask, f.give)}`);
  }
  const ct = q.curveTrade;
  if (ct) {
    const [side, other] = q.side === "Yes" ? ["YES", "NO"] : ["NO", "YES"];
    const u = ct.curve.utxo.input;
    const what = dir === "buy" ? `gives it ${ct.paid} ${other}, takes ${ct.got} ${side}; ${ct.sets} set(s) minted` : `gives it ${ct.paid} ${side}, takes ${ct.got} ${other}; ${ct.sets} set(s) burned`;
    console.log(`  curve ${u.txHash}#${u.outputIndex}: ${what}`);
  }
  for (const o of q.options) {
    if (o.route === q.route) continue;
    console.log(`  (${o.route}: ${"error" in o ? plainAmounts(o.error, symbol) : `${fmtPrice(o.collateral)} ${symbol}, ${fmtAda(o.lovelace)}`})`);
  }
}

/**
 * A route's reason with its collateral amounts in the collateral. buyParts
 * and sellParts give them in base units and keep them so: the frontend reads
 * them out of the same text (frontend/src/data/venue.ts).
 */
function plainAmounts(text: string, symbol: string): string {
  const amount = (base: string) => `${fmtPrice(BigInt(base))} ${symbol}`;
  return text
    .replace(/outside the price limit \((\d+)\)/g, (_all, base: string) => `outside the price limit (${amount(base)} in all)`)
    .replace(
      /the (Yes|No) asks cost (\d+), at least the (\d+) the sets pay/g,
      (_all, side: string, paid: string, pays: string) => `the ${side} asks cost ${amount(paid)}, at least the ${amount(pays)} the sets pay`,
    )
    .replace(/Pools hold (\d+), short of the (\d+) owed/g, (_all, held: string, owed: string) => `Pools hold ${amount(held)}, short of the ${amount(owed)} owed`);
}

/**
 * A buy or sell route error with its amounts in the collateral, as the rest
 * of the output gives prices. buyParts and sellParts state the price limit as
 * a ratio of base units ("at or above 1000000/20 per token"), and each
 * route's reason in base units too (plainAmounts). `floorText` states the
 * default sell limit already, so with it the limit is not repeated.
 */
export function plainRouteError(e: unknown, symbol: string, floorText?: string): unknown {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.startsWith("No route ")) return floorText ? new Error(`${msg} (${floorText})`, { cause: e }) : e;
  const limit = msg.replace(/ at or (above|below) (\d+)\/(\d+) per token/, (_all, dir: string, num: string, den: string) =>
    floorText ? "" : ` at or ${dir} ${fmtPrice({ num: BigInt(num), den: BigInt(den) })} ${symbol} per token`,
  );
  const text = plainAmounts(limit, symbol);
  return new Error(floorText ? `${text} (${floorText})` : text, { cause: e });
}

/** dao-poll and dao-vote: the ADA `who`'s wallet added to its position so the datum, one lock longer, fits. */
function lockTopUp(who: string, lovelace: bigint): string {
  return `  ${who}'s wallet added ${fmtAda(lovelace)} to its position: each lock makes the position's datum larger.`;
}

function printTx(label: string, txHash: string): void {
  console.log(`${label}`);
  console.log(`  tx: ${txHash}`);
}

/** Milliseconds as the largest unit that divides them: "10s", "5m", "1d", "10ms". */
function fmtDuration(ms: number): string {
  for (const [unit, n] of [["d", 86_400_000], ["h", 3_600_000], ["m", 60_000], ["s", 1000]] as const) {
    if (ms >= n && ms % n === 0) return `${ms / n}${unit}`;
  }
  return `${ms}ms`;
}

/** `--doc`: a question document (JSON with title, description, sources, voidRule), or an error naming the file. */
function readQuestionDoc(file: string): QuestionDoc {
  if (!existsSync(file)) throw new Error(`--doc ${file}: no such file`);
  let d: Partial<QuestionDoc>;
  try {
    d = JSON.parse(readFileSync(file, "utf-8")) as Partial<QuestionDoc>;
  } catch (e) {
    throw new Error(`--doc ${file} is not valid JSON (${e instanceof Error ? e.message : String(e)}); a question document is {"title", "description", "sources", "voidRule"}`);
  }
  if (d === null || typeof d !== "object" || typeof d.title !== "string" || d.title === "") {
    throw new Error(`${file}: a question document needs a title; it is {"title", "description", "sources", "voidRule"}`);
  }
  return {
    title: d.title,
    description: String(d.description ?? ""),
    sources: Array.isArray(d.sources) ? d.sources.map(String) : [],
    voidRule: String(d.voidRule ?? ""),
  };
}

/** The question documents published for this network. */
function loadQuestions(network: string): Map<string, QuestionDoc> {
  const path = questionsPath(network);
  if (!existsSync(path)) return new Map();
  return questionsByHash(JSON.parse(readFileSync(path, "utf-8")) as (string | QuestionDoc)[]);
}

/** Questions found on chain in earlier rounds, by hash (a hash names one text for good). */
const chainQuestions = new Map<string, QuestionDoc>();

/**
 * The listed questions, plus those of markets created elsewhere (the browser,
 * another machine) that their transactions' CIP-20 messages name and their
 * question hashes confirm: the market's last transaction, or else the one
 * that minted its beacon (keepers/questions.ts). The question hashes the
 * provider's silence left unknown go to `unanswered`: the guardian alerts on
 * those.
 */
async function keeperQuestions(rt: VerdictRuntime, unanswered?: Set<string>): Promise<Map<string, QuestionDoc>> {
  const markets = await listMarkets(rt.provider, rt.scripts);
  return withChainQuestions(markets, loadQuestions(rt.network), (h) => txMessage(rt.provider, h), {
    mintTx: (m) => beaconMintTx(rt.provider, rt.scripts.outcome.hash + m.datum.marketId),
    found: chainQuestions,
    unanswered,
  });
}

function printEvents(who: string, events: KeeperEvent[]): void {
  const stamp = new Date().toISOString().slice(0, 19) + "Z";
  if (events.length === 0) console.log(`${stamp}  ${who}: nothing to do`);
  for (const e of events) {
    const outcome = e.outcome ? ` ${e.outcome}` : "";
    const note = e.note ? ` (${e.note})` : "";
    const alert = e.level === "alert" ? "ALERT " : "";
    console.log(`${stamp}  ${alert}${who}: ${e.action}${outcome} on ${e.marketId.slice(0, 16)}…${note}`);
    if (e.txHash) console.log(`  tx: ${e.txHash}`);
  }
}

/** Where the derived keeper finds formulas of markets created elsewhere: their creation's CIP-20 message. */
function formulaSources(rt: VerdictRuntime) {
  return {
    read: (h: string) => txMessage(rt.provider, h),
    mintTx: (m: MarketUtxo) => beaconMintTx(rt.provider, rt.scripts.outcome.hash + m.datum.marketId),
  };
}

/**
 * `--range low,high` reads as "at or above low and below high" only when both
 * legs are ADA/USD threshold markets on the same minute, the lower one first.
 * Given in the other order the two legs could end Yes and No together only if
 * their resolvers contradicted each other, so the market would be No or Void
 * whatever the price. Anything else is a --combo.
 */
export function checkRangeLegs(questions: (QuestionDoc | null)[]): void {
  const [lo, hi] = questions.map((q) => (q ? adaUsdTerms(q) : null));
  if (!lo || !hi) throw new Error("--range takes two ADA/USD threshold markets (market-create --ada-usd); use --combo for other markets");
  if (lo.observeAt !== hi.observeAt) {
    throw new Error(
      `--range needs both thresholds observed at the same minute, not ${new Date(lo.observeAt).toISOString()} and ${new Date(hi.observeAt).toISOString()}`,
    );
  }
  if (!(Number(lo.threshold) < Number(hi.threshold))) {
    throw new Error(`--range takes the lower threshold's market before the higher one: ${lo.threshold} is not below ${hi.threshold}`);
  }
}

/**
 * market-create with --combo, --range or --given: a market resolved by its
 * legs. The question is written from them (derivedQuestion), so none may be
 * given, and the resolver is the formula's instance, so no --resolver, --dao
 * or --attestor. The instance is registered in the same transaction unless a
 * market already registered it.
 */
async function createDerivedMarket(rt: VerdictRuntime, formula: Formula, args: string[], flags: Flags, creator: Role, ttlMs: number): Promise<void> {
  if (args.length > 0 || flags.doc !== undefined || flags["ada-usd"] !== undefined) {
    throw new Error("A derived market's question is written from its legs: give no question, --doc or --ada-usd");
  }
  if (flags.resolver !== undefined || flags.dao !== undefined || flags.attestor !== undefined) {
    throw new Error("A derived market's resolver is its formula: --resolver, --dao and --attestor do not apply");
  }
  const settings = await readConfig(rt.provider, rt.scripts);
  if (!settings) throw new Error("S_M is not on chain: deploy before this");
  const d = derivedScripts(rt.ctx, formula);
  const markets = await listMarkets(rt.provider, rt.scripts);
  const legs = formulaMarketIds(formula).map((id) => {
    const l = markets.find((m) => m.datum.marketId === id);
    if (!l) throw new Error(`No market ${id} on ${rt.network} to use as a leg`);
    return l;
  });
  const questions = await keeperQuestions(rt);
  if (flags.range !== undefined) checkRangeLegs(legs.map((l) => questions.get(l.datum.questionHash) ?? null));
  const question = derivedQuestion(
    formula,
    legs.map((l) => ({ marketId: l.datum.marketId, question: questions.get(l.datum.questionHash) ?? null })),
    d.hash,
  );
  const now = await rt.now();
  const timeline = derivedTimeline(settings.datum.current, now, legs.map((l) => l.datum), {
    ttlMs,
    tradingMs: typeof flags.trading === "string" ? parseDuration(flags.trading) : undefined,
    resolutionMs: typeof flags.resolution === "string" ? parseDuration(flags.resolution) : undefined,
    claimMs: typeof flags.claim === "string" ? parseDuration(flags.claim) : undefined,
  });
  const utxos = await rt.wallets[creator].wallet.getUtxos();
  const seed = utxos.find((u) => u.output.amount.length === 1 && !u.output.scriptRef);
  if (!seed) throw new Error(`${creator} has no ADA-only UTxO to use as the market seed`);
  const registered =
    loadDerivedRecord(rt.network).markets.some((e) => e.hash === d.hash) || (await isRegistered(rt.provider, d.rewardAddress));
  const questionHash = createHash("sha256").update(questionText(question)).digest("hex");
  const action = createDerivedMarketParts(rt.ctx, d, {
    seed,
    settings,
    terms: {
      questionHash,
      collateral: typeof flags.collateral === "string" ? collateralOf(rt, flags.collateral) : tusdClass(rt.scripts),
      unit: BigInt(typeof flags.unit === "string" ? flags.unit : "2000000"),
      ...timeline,
      // createDerivedMarketParts sets the resolver to the instance.
      resolver: { kind: "single", credential: { kind: "script", hash: d.hash } },
      creator: rt.wallets[creator].address,
    },
    now,
    ttlMs,
    legs,
    registered,
  });
  const built = await rt.send(creator, action);
  recordQuestion(rt.network, question);
  recordDerived(rt.network, { marketId: action.marketId, formula, hash: d.hash, rewardAddress: d.rewardAddress, txs: { create: built.txHash } });
  printTx(`Created derived market ${action.marketId}.`, built.txHash);
  console.log(`  ${question.title}`);
  console.log(`  resolver: derived ${d.hash}${registered ? " (already registered)" : " (registered in this transaction)"}`);
  console.log(`  trading until ${fmtTime(timeline.cutoff)}; resolution by ${fmtTime(timeline.resolutionTimeout)}; claim by ${fmtTime(timeline.claimDeadline)}`);
}

/** Without --min-price a sell takes at least the unit over this per token. */
const SELL_FLOOR_SHARE = 20n;

/**
 * Whether the command, as given, only reads, so it runs without MNEMONIC:
 * the read-only commands, smoke without --tx, and the keepers' report-only
 * modes. resolver-run --dry-run still needs it, to know which markets the
 * resolver key serves.
 */
function readsOnly(command: string, flags: Flags): boolean {
  if (USAGE[command]?.readOnly === true) return true;
  if (command === "smoke") return flags.tx !== true;
  if (command === "guardian-watch") return flags.veto !== true && flags.arbitrate !== true;
  if (command === "attestor-run" || command === "bond-settle") return flags["dry-run"] === true;
  return false;
}

/** Run `round` once, or every `--every` until interrupted. A failed round is reported and retried. */
async function keeperLoop(every: number | undefined, round: () => Promise<void>): Promise<void> {
  for (;;) {
    try {
      await round();
    } catch (e) {
      if (every === undefined) throw e;
      console.log(`round failed: ${safeErrorText(e)}`);
    }
    if (every === undefined) return;
    await new Promise((r) => setTimeout(r, every));
  }
}

export async function runVerdictCommand(command: string, argv: string[]): Promise<void> {
  // Help needs no keys and no network.
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(commandHelp(command));
    return;
  }
  const { args, flags } = parseArgs(argv, command);
  checkArity(command, args, flags);
  const network = typeof flags.network === "string" ? flags.network : undefined;
  const log = (msg: string) => console.log(msg);

  if (command === "deploy") {
    // The code means to do this, but it costs ADA for good: say so before it runs.
    if (flags.vault === true && loadRecord(network ?? defaultNetwork()) !== null) {
      log(
        "This deployment exists already: --vault publishes its six reference scripts again, into reference_vault, where that ADA stays " +
          "locked for good. The old copies stay where they are.",
      );
    }
    const record = await deployFromEnv({ network, vault: flags.vault === true, log });
    console.log(`Deployed Verdict on ${record.network}; record: ${deploymentPath(record.network)}`);
    console.log(`  outcome policy: ${record.policyIds.outcome}`);
    console.log(`  pool policy:    ${record.policyIds.pool}`);
    console.log(`  tUSD unit:      ${record.tusdUnit}`);
    return;
  }

  const ttlMs = typeof flags.ttl === "string" ? parseDuration(flags.ttl) : 120_000;
  // The keeper acts as KEEPER_MNEMONIC and never reads MNEMONIC (src/keeper-node.ts).
  if (command === "keeper" || command === "keeper-id") {
    await runKeeperCommand(command, args, flags, ttlMs);
    return;
  }

  // Commands that only read run without MNEMONIC (smoke trades with --tx).
  const readOnly = readsOnly(command, flags);
  // A shortfall in the role's wallet reads as its balance against the need, in tUSD or ADA.
  const rt = withPlainShortfalls(await runtimeFromEnv(network, log, { readOnly }));
  const as = (fallback: Role) => roleOf(flags.as, fallback);

  if (command === "keeper-fund") {
    await runKeeperFund(rt, args, as("deployer"));
    return;
  }

  if ((DISPUTE_COMMANDS as readonly string[]).includes(command)) {
    await runDisputeCommand(rt, command, args, flags, { parseDuration, outcomeOf, roleOf });
    return;
  }
  if ((LIQUIDITY_COMMANDS as readonly string[]).includes(command)) {
    await runLiquidityCommand(rt, command, args, flags, { parseDuration, roleOf, parseOutRef, fmtPrice });
    return;
  }

  if ((COMBO_COMMANDS as readonly string[]).includes(command)) {
    await runComboCommand(rt, command, args, flags, { parseDuration, outcomeOf, roleOf });
    return;
  }

  if ((EVENT_COMMANDS as readonly string[]).includes(command)) {
    await runEventCommand(rt, command, args, flags, { parseDuration, roleOf, collateralOf, tusd: (r) => tusdClass(r.scripts), fmtPrice });
    return;
  }

  switch (command) {
    case "faucet": {
      const amount = positiveInt(args[0] ?? "1000000000", "The amount (tUSD base units: 1000000 is 1 tUSD)");
      // The tUSD policy refuses more than this per transaction; say so before a script does.
      const max = BigInt(rt.record.params.tusdMaxPerTx);
      if (amount > max) {
        throw new Error(`The faucet mints at most ${fmtPrice(max)} tUSD (${max} base units) per transaction; got ${fmtPrice(amount)} tUSD. Run it more than once for more.`);
      }
      const payer = as("deployer");
      const to = flags.to === undefined || flags.to === true
        ? undefined
        : (ROLES as string[]).includes(flags.to)
          ? rt.wallets[flags.to as Role].address
          : flags.to;
      if (typeof flags.to === "string" && to === flags.to && !/^addr_test1[0-9a-z]+$/.test(flags.to)) {
        throw new Error(
          `--to ${flags.to} is neither a role (${ROLES.join(", ")}) nor a testnet address (addr_test1…)`,
        );
      }
      const built = await rt.send(payer, expiring(rt.ctx, faucetParts(rt.ctx, { amount, to }), await rt.now(), ttlMs));
      printTx(`Minted ${fmtPrice(amount)} tUSD (${amount} base units) to ${to ?? rt.wallets[payer].address}.`, built.txHash);
      return;
    }

    case "markets": {
      const now = await rt.now();
      const markets = await listMarkets(rt.provider, rt.scripts);
      if (markets.length === 0) console.log(`No markets on ${rt.network}.`);
      // The question and the resolver tell markets apart; the datum holds only the question's hash.
      const questions = loadQuestions(rt.network);
      const attestor = loadAttestorRecord(rt.network)?.hash ?? null;
      for (const m of markets) {
        const md = m.datum;
        const pools = await canonicalPools(rt, m);
        const locked = pools.reduce((s, p) => s + p.collateral, 0n);
        console.log(`${md.marketId}  ${phaseOf(md, now)}  (${md.status.kind})`);
        const q = questions.get(md.questionHash);
        console.log(`  question: ${q ? q.title : `not in ${questionsPath(rt.network)} (hash ${md.questionHash.slice(0, 16)}…)`}`);
        console.log(`  resolver: ${resolverText(rt, m, attestor)}`);
        console.log(`  unit ${amountText(rt, md.collateral, md.unit)}, locked ${amountText(rt, md.collateral, locked)} in ${pools.length} pool(s)`);
        console.log(`  cutoff ${fmtTime(md.cutoff)}, timeout ${fmtTime(md.resolutionTimeout)}, claim by ${fmtTime(md.claimDeadline)}`);
      }
      return;
    }

    case "stats": {
      const now = await rt.now();
      const [markets, pools] = await Promise.all([listMarkets(rt.provider, rt.scripts), listPools(rt.provider, rt.scripts)]);
      // Each collateral has its own books, and listOrders classifies against one.
      const collaterals = [tusdClass(rt.scripts), ...markets.map((m) => m.datum.collateral)].filter(
        (c, i, all) => all.findIndex((x) => sameAssetClass(x, c)) === i,
      );
      const orders = rt.scripts.order
        ? ordersOnEveryBook(await Promise.all(collaterals.map((collateral) => listOrders(rt.provider, rt.scripts, { collateral }))))
        : null;
      const s = statsOf({ markets, pools, orders, scripts: rt.scripts, attestorHash: loadAttestorRecord(rt.network)?.hash ?? null, now });
      if (flags.json === true) {
        // locked and lockedOther are in base units (6 decimals); lockedTusd is the same tUSD amount as a decimal.
        console.log(JSON.stringify({ network: rt.network, at: new Date(now).toISOString(), ...s, locked: s.locked.toString(), lockedTusd: fmtPrice(s.locked) }, null, 2));
      } else {
        for (const line of formatStats(s, rt.network)) console.log(line);
      }
      return;
    }

    case "market-create": {
      const formula = formulaOfFlags(flags);
      if (formula) {
        await createDerivedMarket(rt, formula, args, flags, as("creator"), ttlMs);
        return;
      }
      let question: string | QuestionDoc | null = null;
      const adaUsd = typeof flags["ada-usd"] === "string" ? flags["ada-usd"] : undefined;
      if (adaUsd !== undefined) {
        // At most 12 decimals: the keepers refuse finer thresholds (adaUsdTerms), so such a market would never be resolved.
        if (!/^[0-9]+(\.[0-9]{1,12})?$/.test(adaUsd)) throw new Error(`--ada-usd takes a threshold in USD with at most 12 decimals, like 0.1250`);
      } else if (typeof flags.doc === "string") {
        question = readQuestionDoc(flags.doc);
      } else {
        need(args, 1, command);
        question = args[0]!;
      }
      const creator = as("creator");
      // --resolver keeper: the hosted keeper's resolver credential (a script, so no key signs here).
      const keeperResolved = flags.resolver === "keeper";
      const resolver = keeperResolved ? "resolver" : roleOf(flags.resolver, "resolver");
      if (keeperResolved && adaUsd === undefined) {
        throw new Error("--resolver keeper: the hosted keeper answers only the ADA/USD question; add --ada-usd <threshold>");
      }
      const hosted = keeperResolved ? await hostedResolverFor(rt.network) : null;
      const settings = await readConfig(rt.provider, rt.scripts);
      if (!settings) throw new Error("S_M is not on chain: deploy before this");
      const cfg = settings.datum.current;
      // The unit is in base units; say what it must be before the SDK refuses it.
      const unit = typeof flags.unit === "string" ? positiveInt(flags.unit, "--unit (base units: 1000000 is 1 tUSD)") : 2_000_000n;
      if (unit % 2n !== 0n || unit < cfg.minUnit) {
        throw new Error(`--unit is in base units (6 decimals: 1000000 is 1 tUSD); it must be even and at least ${cfg.minUnit} (${fmtPrice(cfg.minUnit)}); got ${unit}`);
      }
      const now = await rt.now();
      const windows = {
        ttlMs,
        tradingMs: typeof flags.trading === "string" ? parseDuration(flags.trading) : undefined,
        resolutionMs: typeof flags.resolution === "string" ? parseDuration(flags.resolution) : undefined,
        claimMs: typeof flags.claim === "string" ? parseDuration(flags.claim) : undefined,
      };
      // An ADA/USD question is observed at the cutoff, on a whole minute.
      const timeline =
        adaUsd === undefined
          ? marketTimeline(settings.datum.current, now, windows)
          : adaUsdTimeline(settings.datum.current, now, windows);
      // The question says how a proposal can be challenged under the live guardian.
      if (adaUsd !== undefined) question = adaUsdQuestion(adaUsd, timeline.cutoff, challengeFor(rt, cfg.guardian));
      if (question === null) throw new Error(usageLine(command));
      // A window shorter than the config's minimum is raised to it: say so, rather than run a market other than the one asked for.
      const raised = (
        [
          ["--trading", windows.tradingMs, cfg.minTradingWindow, "trading"],
          ["--resolution", windows.resolutionMs, cfg.minResolutionWindow, "resolution"],
          ["--claim", windows.claimMs, cfg.minClaimWindow, "claim"],
        ] as const
      ).filter(([, given, min]) => given !== undefined && given < min);
      const collateral = typeof flags.collateral === "string" ? collateralOf(rt, flags.collateral) : tusdClass(rt.scripts);
      const utxos = await rt.wallets[creator].wallet.getUtxos();
      const seed = utxos.find((u) => u.output.amount.length === 1 && !u.output.scriptRef);
      if (!seed) throw new Error(`${creator} has no ADA-only UTxO to use as the market seed`);
      // The question hash is SHA-256 of the question text (32 bytes, C4); a
      // document is hashed as its canonical JSON (see questionText).
      const questionHash = createHash("sha256").update(questionText(question)).digest("hex");
      const create = {
        seed,
        settings,
        terms: {
          questionHash,
          collateral,
          unit,
          ...timeline,
          resolver: {
            kind: "single" as const,
            credential: hosted ? hostedResolverCredential(hosted) : { kind: "key" as const, hash: rt.wallets[resolver].pkh },
          },
          creator: rt.wallets[creator].address,
        },
        now,
        ttlMs,
        // The hosted resolver is a script createMarketParts cannot verify by itself: the keeper record names it.
        knownScriptResolvers: hosted ? [hosted.hash] : undefined,
      };
      // --dao: the resolver is the DAO's three effects for this market
      // (registered in the same transaction). --attestor: the resolver is
      // the attestor group's credential. Either way no resolver key signs.
      const dao = flags.dao === true;
      const attested = flags.attestor === true;
      if ([dao, attested, keeperResolved].filter(Boolean).length > 1) {
        throw new Error("A market has one resolver: --resolver keeper, --dao or --attestor, not two");
      }
      const made = dao
        ? createDaoMarketParts(rt.ctx, requireDao(rt.network), create)
        : attested
          ? createAttestedMarketParts(rt.ctx, requireAttestor(rt), create)
          : createMarketParts(rt.ctx, create);
      // An ADA/USD market states its terms in a CIP-20 message, so anyone can
      // rebuild its question from the chain alone (creationLines).
      const action =
        adaUsd === undefined
          ? made
          : {
              ...made,
              parts: [
                ...made.parts,
                message({
                  text: creationLines({
                    marketId: made.marketId,
                    questionHash,
                    terms: { threshold: adaUsd, observeAt: timeline.cutoff },
                  }),
                }),
              ],
            };
      const built = await rt.send(creator, action, dao || attested || keeperResolved ? [] : [resolver]);
      recordQuestion(rt.network, question);
      const kind = dao ? "DAO-resolved " : attested ? "attestor-resolved " : keeperResolved ? "keeper-resolved " : "";
      printTx(`Created ${kind}market ${action.marketId}.`, built.txHash);
      if (hosted) {
        // Recorded, the keeper serves it before markets strangers open, and alerts if it goes unanswered.
        addKeeperMarket(rt.network, action.marketId);
        console.log(`  resolver: the hosted keeper's credential ${hosted.hash}`);
        console.log(`  recorded in ${keeperPath(rt.network)}: commit it so the hosted keeper serves this market ahead of others`);
      }
      console.log(`  question hash ${questionHash} (text in ${questionsPath(rt.network)})`);
      console.log(
        `  unit ${fmtPrice(unit)} ${assetLabel(collateral)} (${unit} base units): a YES pays it if the result is Yes, a NO if it is No, each half of it if Void; ` +
          `${creator} paid the ${fmtAda(cfg.creationFeeLovelace)} creation fee`,
      );
      console.log(`  trading until ${fmtTime(timeline.cutoff)}; the resolver proposes from ${fmtTime(timeline.resolveAfter)} until ${fmtTime(timeline.resolutionTimeout)}; claim by ${fmtTime(timeline.claimDeadline)}`);
      for (const [flag, given, min, what] of raised) {
        console.log(`  ${flag} ${fmtDuration(given!)} is shorter than the ${what} window's minimum on ${rt.network}, ${fmtDuration(min)}: the market uses ${fmtDuration(min)}`);
      }
      return;
    }

    case "market-mint":
    case "market-burn": {
      need(args, 2, command);
      const who = as("alice");
      const m = await marketOf(rt, args[0]!);
      const md = m.datum;
      const k = positiveInt(args[1], "k (the number of sets)");
      const pools = await canonicalPools(rt, m);
      const now = await rt.now();
      const symbol = assetLabel(md.collateral);
      const mintFee = fee(k, md.unit, md.mintFeeBps);
      let action;
      let ada: Action[] = [];
      if (command === "market-mint") {
        refuseOutOfPhase("mint", md, now);
        await needCollateral(
          rt,
          who,
          md.collateral,
          k * md.unit + mintFee,
          `minting ${k} set(s) (${k} × the ${fmtPrice(md.unit)} ${symbol} unit, plus the ${fmtPrice(mintFee)} ${symbol} mint fee)`,
        );
        const settings = await readConfig(rt.provider, rt.scripts);
        if (!settings) throw new Error("S_M is not on chain");
        action = mintSetParts(rt.ctx, { market: m, settings: settings.utxo, pools, k, now, ttlMs });
        ada = await inAdaFor(rt, m.datum.collateral, { pay: quoteMint(m.datum, k).deposit });
      } else {
        refuseOutOfPhase("burn", md, now);
        // Checked before the build: with too few sets the pools' shortfall would be reported instead, which is not the cause.
        await needPositions(rt, who, md, "sets", k, `burning ${k} set(s)`);
        // burnSetParts states what the pools hold in base units; the CLI states amounts in the collateral.
        try {
          action = burnSetParts(rt.ctx, { market: m, pools, k, now, ttlMs });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const plain = plainAmounts(msg, assetLabel(m.datum.collateral));
          throw plain === msg ? e : new Error(plain, { cause: e });
        }
        ada = await inAdaFor(rt, m.datum.collateral, { receive: k * m.datum.unit });
      }
      const built = await rt.send(who, withAda(action, ada));
      printTx(`${command === "market-mint" ? "Minted" : "Burned"} ${k} set(s) of ${md.marketId} as ${who}.`, built.txHash);
      console.log(
        command === "market-mint"
          ? `  paid ${fmtPrice(k * md.unit + mintFee)} ${symbol}: ${k} × the ${fmtPrice(md.unit)} ${symbol} unit, plus the ${fmtPrice(mintFee)} ${symbol} mint fee`
          : `  returned ${fmtPrice(k * md.unit)} ${symbol}: ${k} × the ${fmtPrice(md.unit)} ${symbol} unit`,
      );
      return;
    }

    case "market-propose": {
      need(args, 2, command);
      const who = as("resolver");
      const m = await marketOf(rt, args[0]!);
      const outcome = outcomeOf(args[1]);
      const now = await rt.now();
      checkResolverKey(rt, m.datum, who);
      refuseOutOfPhase("propose", m.datum, now);
      const action = proposeResolutionParts(rt.ctx, {
        market: m,
        outcome,
        auth: { kind: "key", keyHash: rt.wallets[who].pkh },
        now,
        ttlMs,
      });
      const built = await rt.send(who, action);
      printTx(`Proposed ${args[1]} for ${m.datum.marketId}; final after ${fmtTime(action.finalizeAfter)}.`, built.txHash);
      return;
    }

    case "market-veto":
    case "market-arbitrate": {
      need(args, command === "market-veto" ? 1 : 2, command);
      const m = await marketOf(rt, args[0]!);
      const outcome = command === "market-arbitrate" ? outcomeOf(args[1]) : undefined;
      const now = await rt.now();
      refuseOutOfPhase(command === "market-veto" ? "veto" : "arbitrate", m.datum, now);
      // G_ns, or on a market open to disputes the dispute script acting for its arbiter (G_ns).
      const auth = guardianOf(rt.ctx, disputeOrNull(rt), m.datum, [rt.wallets.g1.pkh, rt.wallets.g2.pkh]);
      if (command === "market-veto") {
        const action = vetoParts(rt.ctx, { market: m, auth, now, ttlMs });
        const built = await rt.send(as("g1"), action, ["g1", "g2"]);
        printTx(`Vetoed ${m.datum.marketId}; the guardian decides by ${fmtTime(action.decideBy)}.`, built.txHash);
      } else {
        const action = arbitrateParts(rt.ctx, { market: m, outcome: outcome!, auth, now, ttlMs });
        const built = await rt.send(as("g1"), action, ["g1", "g2"]);
        printTx(`Decided ${m.datum.marketId}: ${args[1]}.`, built.txHash);
      }
      return;
    }

    case "market-redeem": {
      need(args, 1, command);
      const who = as("alice");
      const m = await marketOf(rt, args[0]!);
      const held = positionsOf(await rt.wallets[who].wallet.getUtxos(), rt.scripts, m.datum.marketId);
      if (held.yes + held.no === 0n) throw new Error(`${who} holds no positions of ${m.datum.marketId}`);
      const now = await rt.now();
      refuseOutOfPhase("redeem", m.datum, now);
      const action = redeemParts(rt.ctx, {
        market: m,
        pools: await canonicalPools(rt, m),
        yes: held.yes,
        no: held.no,
        now,
        ttlMs,
      });
      const built = await rt.send(who, withAda(action, await inAdaFor(rt, m.datum.collateral, { receive: action.payout })));
      printTx(`Redeemed ${held.yes} YES + ${held.no} NO for ${amountText(rt, m.datum.collateral, action.payout)} as ${who}.`, built.txHash);
      return;
    }

    case "market-merge": {
      need(args, 1, command);
      const m = await marketOf(rt, args[0]!);
      const pools = await canonicalPools(rt, m);
      const built = await rt.send(as("deployer"), mergePoolsParts(rt.ctx, { market: m, pools, now: await rt.now(), ttlMs }));
      printTx(`Merged ${pools.length} pools of ${m.datum.marketId}.`, built.txHash);
      return;
    }

    case "market-sweep": {
      need(args, 1, command);
      // A retired market has pools but no market datum: match an id's start against both.
      const id = await marketIdOf(rt, args[0]!, async () => [
        ...(await listMarkets(rt.provider, rt.scripts)).map((x) => x.datum.marketId),
        ...(await listPools(rt.provider, rt.scripts)).map((p) => p.datum.marketId),
      ]);
      const m = await getMarket(rt.provider, rt.scripts, id);
      let pools = await listPools(rt.provider, rt.scripts, id);
      const now = await rt.now();
      if (m) {
        refuseOutOfPhase("sweep", m.datum, now);
        pools = pools.filter((p) => isCanonicalPool(p, m.datum, rt.scripts));
        if (pools.length === 0) throw new Error(`Nothing to sweep: ${id} has no pools left (swept already, or no set was ever minted)`);
      } else {
        if (pools.length === 0) throw new Error(`No market or pools of ${id} on ${rt.network}: nothing to sweep (swept already, or no such market)`);
        // Retired: no market datum is left to compare against, so sweep only a
        // sane snapshot that pays the protocol share to our own fee address.
        const settings = await readConfig(rt.provider, rt.scripts);
        if (!settings) throw new Error("S_M Settings not found");
        pools = retiredPoolGroups(pools, settings.datum.current.feeAddress)[0] ?? [];
        if (pools.length === 0) throw new Error(`Nothing to sweep: the pools left for ${id} do not pay this deployment's fee address`);
      }
      const action = sweepParts(rt.ctx, { pools, now });
      const built = await rt.send(as("deployer"), action);
      const swept = (n: bigint) => amountText(rt, pools[0]!.datum.collateral, n);
      printTx(`Swept ${id}: ${swept(action.protocol)} to the protocol, ${swept(action.creator)} to the creator.`, built.txHash);
      return;
    }

    case "market-retire": {
      need(args, 1, command);
      const who = as("creator");
      const m = await marketOf(rt, args[0]!);
      const md = m.datum;
      checkCreatorKey(rt, md, who);
      const now = await rt.now();
      refuseOutOfPhase("retire", md, now);
      const built = await rt.send(who, retireParts(rt.ctx, { market: m, auth: creatorAuth(md), now }));
      printTx(`Retired ${md.marketId}.`, built.txHash);
      // The orders on its book outlive it, and only their owners can take back what they hold.
      if (rt.scripts.order) {
        const left = (await listOrders(rt.provider, rt.scripts, { marketId: md.marketId, collateral: md.collateral, allowEmpty: true })).filter(
          (o) => o.offered > 0n || o.proceeds > 0n,
        );
        if (left.length > 0) {
          console.log(`  ${left.length} order(s) on its book still hold funds: their owners take them back with order-cancel (just orders ${md.marketId} lists them)`);
        }
      }
      return;
    }

    case "collateral-allow": {
      need(args, 1, command);
      const asset = collateralOf(rt, args[0]!);
      const label = `${assetLabel(asset)} (${assetUnit(asset)})`;
      const [settings, sc] = await Promise.all([readConfig(rt.provider, rt.scripts), readCommittee(rt.provider, rt.scripts)]);
      if (!settings || !sc) throw new Error("S_M or S_C is not on chain: deploy before this");
      const { current, next, nextApply } = settings.datum;
      const has = (c: MarketConfig) => c.allowedCollateral.some((x) => sameAssetClass(x, asset));
      if (has(current)) {
        console.log(`${label} is already allowed.`);
        return;
      }
      const now = await rt.now();
      const signers = [rt.wallets.c1.pkh, rt.wallets.c2.pkh];
      const wanted: MarketConfig = { ...current, allowedCollateral: [...current.allowedCollateral, asset] };
      if (next === null) {
        const a = proposeConfigParts(rt.ctx, { settings, next: wanted, scUtxo: sc.utxo, signers, now });
        const built = await rt.send("deployer", a, ["c1", "c2"]);
        printTx(`The committee proposed allowing ${label}.`, built.txHash);
        console.log(`  rerun after ${fmtTime(a.nextApply)} to apply it`);
        return;
      }
      // Apply only the proposal this command makes: one that adds the asset
      // but changes anything else (a fee, the guardian, a pause) is not ours.
      if (!sameConfig(next, wanted) || nextApply === null) {
        throw new Error(
          `S_M has another proposal pending${has(next) ? ` (it adds ${label} but changes more)` : ""}; apply or replace that one before proposing another`,
        );
      }
      if (now < nextApply) {
        console.log(`${label} is proposed; it can be applied from ${fmtTime(nextApply)}.`);
        return;
      }
      const built = await rt.send("deployer", applyConfigParts(rt.ctx, { settings, scUtxo: sc.utxo, signers, now }), ["c1", "c2"]);
      printTx(`The committee allowed ${label} as market collateral.`, built.txHash);
      return;
    }

    case "smoke": {
      const results = await smoke(
        rt,
        { trader: flags.tx === true ? as("alice") : undefined, site: typeof flags.site === "string" ? flags.site : undefined, ttlMs },
        (r) => console.log(`${r.ok ? "ok  " : "FAIL"} ${r.name}: ${r.detail}`),
      );
      const failed = results.filter((r) => !r.ok).length;
      if (failed > 0) throw new Error(`${failed} of ${results.length} checks failed`);
      console.log(`All ${results.length} checks passed.`);
      return;
    }

    case "stage-demo": {
      const rec = await stageDemo(rt, stageProfileFor(rt.network), nodeStageDeps(rt.network, log));
      console.log(`Stage record: ${stagePath(rt.network)}`);
      for (const m of rec.markets) console.log(`  ${m.label.padEnd(10)} ${m.marketId ?? "(not created)"}`);
      const failed = Object.entries(rec.failed);
      if (failed.length > 0) {
        console.log("Steps given up on:");
        for (const [k, v] of failed) console.log(`  ${k}: ${v}`);
      }
      return;
    }

    case "resolver-run": {
      const who = as("resolver");
      const every = typeof flags.every === "string" ? parseDuration(flags.every) : undefined;
      await keeperLoop(every, async () => {
        const dryRun = flags["dry-run"] === true;
        const events = await resolverRound(rt, await keeperQuestions(rt), { as: who, dryRun, ttlMs });
        printEvents(`resolver (${who})`, events);
        printEvents(`derived (${who} pays)`, await derivedRound(rt, { as: who, dryRun, ttlMs, ...formulaSources(rt) }));
      });
      return;
    }

    case "derived-propose": {
      need(args, 1, "derived-propose <marketId> [--as role]");
      const who = as("resolver");
      const m = await marketOf(rt, args[0]!);
      const d = await findDerived(rt, m, formulaSources(rt));
      if (d === undefined) throw new Error(`The provider did not say how ${m.datum.marketId} was created; try again`);
      if (d === null) {
        throw new Error(`${m.datum.marketId} is not a derived market (or its formula is in neither ${rt.network}.derived.json nor its creation's message)`);
      }
      const done = await proposeDerived(rt, d, m, { payer: who, ttlMs });
      printTx(
        `Proposed ${done.outcome} for derived market ${m.datum.marketId} from ${done.legsRead.length} leg(s); final after ${fmtTime(done.finalizeAfter)}.`,
        done.txHash,
      );
      for (const l of done.legsRead) console.log(`  read leg ${l}`);
      return;
    }

    case "guardian-watch": {
      const every = typeof flags.every === "string" ? parseDuration(flags.every) : undefined;
      await keeperLoop(every, async () => {
        const unanswered = new Set<string>();
        const events = await guardianRound(rt, await keeperQuestions(rt, unanswered), {
          veto: flags.veto === true,
          arbitrate: flags.arbitrate === true,
          ttlMs,
          dispute: disputeOrNull(rt),
          unanswered,
        });
        printEvents("guardian (g1+g2)", events);
      });
      return;
    }

    case "dao-deploy": {
      const d = DEFAULT_DAO_RULES;
      const rec = await deployDao(
        rt,
        {
          thresholds: { ...d.thresholds, execute: typeof flags.execute === "string" ? positiveInt(flags.execute, "--execute") : d.thresholds.execute },
          timings: {
            draftLength: typeof flags.draft === "string" ? parseDuration(flags.draft) : d.timings.draftLength,
            votingLength: typeof flags.voting === "string" ? parseDuration(flags.voting) : d.timings.votingLength,
            tallyLength: typeof flags.tally === "string" ? parseDuration(flags.tally) : d.timings.tallyLength,
          },
        },
        undefined,
        log,
      );
      console.log(`DAO record: ${daoPath(rt.network)}`);
      console.log(`  proposal validator (the policy every market's effects are bound to): ${rec.hashes.proposal}`);
      console.log(`  stake token: ${rec.stakeUnit} (VGOV)`);
      return;
    }

    case "dao-stake": {
      need(args, 1, command);
      const who = as("alice");
      const tx = await stakeVgov(rt, requireDao(rt.network), who, positiveInt(args[0], "amount"));
      printTx(`Staked ${args[0]} VGOV as ${who}.`, tx);
      return;
    }

    case "dao-poll": {
      need(args, 1, command);
      const who = as("creator");
      const m = await marketOf(rt, args[0]!);
      const start = typeof flags.start === "string" ? parseDuration(flags.start) : POLL_START_MS;
      const r = await openPoll(rt, requireDao(rt.network), who, m.datum.marketId, start);
      const t = pollTimes(r.poll.datum);
      printTx(`Opened poll ${r.pollId} on ${m.datum.marketId} as ${who}.`, r.create);
      if (r.topUp > 0n) console.log(lockTopUp(who, r.topUp));
      printTx(`Accepted it: voting until ${fmtTime(t.votingEnd)}, tally until ${fmtTime(t.tallyEnd)}.`, r.accept);
      if (r.others.length > 0) console.log(otherPolls(r.others, await rt.now(), r.unable, who, r.voted));
      return;
    }

    case "dao-vote": {
      need(args, 2, command);
      const who = as("alice");
      const m = await marketOf(rt, args[0]!);
      const pick = typeof flags.poll === "string" ? flags.poll : undefined;
      const dao = requireDao(rt.network);
      // Each vote is its own transaction: say so as each lands, so a later failure leaves the earlier ones printed.
      const r = await castVote(rt, dao, who, m.datum.marketId, outcomeOf(args[1]), pick, (l) => {
        if (l.kind === "prune") {
          printTx(`Pruned ${who}'s expired draft lock on poll ${l.poll.id} (it opened or cosigned the poll).`, l.txHash);
          return;
        }
        const t = pollTimes(l.poll.datum);
        printTx(`${who} voted ${args[1]} on ${m.datum.marketId} in poll ${l.poll.id} (voting until ${fmtTime(t.votingEnd)}).`, l.txHash);
        if (l.topUp > 0n) console.log(lockTopUp(who, l.topUp));
        if (atStakeVariant(l.poll.utxo, dao.proposal)) console.log(`  ${stakeVariantNote(l.poll.utxo.output.address)}`);
      });
      if (r.others.length > 0) console.log(otherPolls(r.others, await rt.now(), r.unable, who, r.voted));
      return;
    }

    case "dao-polls": {
      const dao = requireDao(rt.network);
      const polls = await listPolls(rt.provider, dao);
      const now = await rt.now();
      if (polls.length === 0) console.log(`No polls on ${rt.network}.`);
      const markets = await listMarkets(rt.provider, rt.scripts);
      for (const p of polls) {
        const m = markets.find((x) => pollsForMarket(rt.ctx, dao, x.datum.marketId, [p]).length === 1);
        const t = pollTimes(p.datum);
        const w = pollWinner(p.datum);
        console.log(`${p.id}  ${pollPhase(p.datum, now)}  market ${m?.datum.marketId ?? "(not found)"}`);
        console.log(`  voting until ${fmtTime(t.votingEnd)}, tally until ${fmtTime(t.tallyEnd)}`);
        if (atStakeVariant(p.utxo, dao.proposal)) console.log(`  at ${p.utxo.output.address}: ${stakeVariantNote(p.utxo.output.address)}`);
        const why = m && pollCannotPropose(rt.ctx, dao, m, p);
        if (why) console.log(`  cannot propose: ${why}`);
        if (p.datum.status.kind === "Tally") {
          const [y, n, v] = p.datum.status.votes;
          console.log(`  tally: Yes ${y}, No ${n}, Void ${v}; winner ${w ? w.outcome : "none (tie or below quorum)"}`);
        }
      }
      return;
    }

    case "dao-advance": {
      const who = as("resolver");
      const dao = requireDao(rt.network);
      const every = typeof flags.every === "string" ? parseDuration(flags.every) : undefined;
      // A poll that cannot propose is reported once, not every round.
      const told = new Set<string>();
      await keeperLoop(every, async () => {
        const events = await daoRound(rt, dao, who, { told });
        const stamp = new Date().toISOString().slice(0, 19) + "Z";
        if (events.length === 0) console.log(`${stamp}  dao keeper (${who}): nothing to do`);
        for (const e of events) {
          const on = e.marketId ? ` on ${e.marketId.slice(0, 16)}…` : "";
          const alert = e.level === "alert" ? "ALERT " : "";
          console.log(`${stamp}  ${alert}dao keeper (${who}): ${e.action}${e.outcome ? ` ${e.outcome}` : ""} poll ${e.pollId.slice(0, 16)}…${on}${e.note ? ` (${e.note})` : ""}`);
          if (e.txHash) console.log(`  tx: ${e.txHash}`);
        }
      });
      return;
    }

    case "attest-deploy": {
      const group = {
        threshold: typeof flags.threshold === "string" ? Number(positiveInt(flags.threshold, "threshold")) : DEFAULT_GROUP.threshold,
        size: typeof flags.size === "string" ? Number(positiveInt(flags.size, "size")) : DEFAULT_GROUP.size,
      };
      // A rerun keeps the recorded group: refuse other numbers rather than drop them.
      const recorded = loadAttestorRecord(rt.network);
      const asked = flags.threshold !== undefined || flags.size !== undefined;
      if (recorded && asked && (recorded.threshold !== group.threshold || recorded.size !== group.size)) {
        throw new Error(
          `The attestor group on ${rt.network} is ${recorded.threshold} of ${recorded.size} (${attestorPath(rt.network)}); ` +
            "--threshold and --size apply only when a new group is dealt. Rerun without them to resume or show it.",
        );
      }
      const rec = await deployAttestor(rt, group, undefined, log);
      console.log(`Attestor record: ${attestorPath(rt.network)}`);
      console.log(`  group: ${rec.threshold} of ${rec.size}, network tag "${rec.networkTag}"`);
      console.log(`  group key: ${rec.groupKey}`);
      console.log(`  credential: ${rec.hash} (${rec.rewardAddress})`);
      return;
    }

    case "attest-sign":
    case "attest-propose": {
      need(args, 2, command);
      const attestor = requireAttestor(rt);
      const m = await marketOf(rt, args[0]!);
      const outcome = outcomeOf(args[1]);
      const signers = signersOf(flags.signers, attestor.params.threshold);
      if (command === "attest-sign") {
        const a = await attest(rt, attestor, m.datum.marketId, outcome, signers);
        console.log(`Attestation of ${outcome} on ${m.datum.marketId} (attestors ${signers.join(",")} of ${attestor.params.size}):`);
        console.log(`  message:   ${a.message}`);
        for (const p of a.partials) console.log(`  partial ${p.index}: ${p.signature}`);
        console.log(`  combined:  ${a.signature} (checks against the group key)`);
        return;
      }
      if (!isAttestedMarket(m.datum, attestor)) throw new Error("This market is not resolved by the attestor group");
      refuseOutOfPhase("propose", m.datum, await rt.now());
      const r = await proposeAttested(rt, attestor, m, outcome, signers, { payer: as("resolver"), ttlMs });
      printTx(`Proposed ${args[1]} for ${m.datum.marketId} with attestors ${signers.join(",")}; final after ${fmtTime(r.finalizeAfter)}.`, r.txHash);
      console.log(`  signature: ${r.attestation.signature}`);
      return;
    }

    case "attestor-run": {
      const attestor = requireAttestor(rt);
      const signers = flags.signers === undefined ? undefined : signersOf(flags.signers, attestor.params.threshold);
      const every = typeof flags.every === "string" ? parseDuration(flags.every) : undefined;
      await keeperLoop(every, async () => {
        const events = await attestorRound(rt, attestor, await keeperQuestions(rt), {
          signers,
          payer: as("resolver"),
          dryRun: flags["dry-run"] === true,
          ttlMs,
        });
        printEvents(`attestors (${attestor.params.threshold} of ${attestor.params.size})`, events);
      });
      return;
    }

    case "orders": {
      need(args, 1, command);
      const id = await marketIdOf(rt, args[0]!);
      const found = await getMarket(rt.provider, rt.scripts, id);
      if (!found) {
        await retiredOrders(rt, id);
        return;
      }
      const m = found;
      const book = await marketOrders(rt, m);
      const top = bestBidAsk(book, m.datum.marketId);
      const now = await rt.now();
      console.log(`${m.datum.marketId}  ${phaseOf(m.datum, now)}; unit ${fmtPrice(m.datum.unit)} ${assetLabel(m.datum.collateral)}; prices in ${assetLabel(m.datum.collateral)} per token`);
      for (const [label, s] of [["YES", top.yes], ["NO", top.no]] as const) {
        const best = (l: typeof s.bid) => (l ? `${fmtPrice(l.price)} x ${l.size}` : "-");
        console.log(`${label}  bid ${best(s.bid)}  |  ask ${best(s.ask)}`);
        for (const [kind, levels] of [["ask", s.asks], ["bid", s.bids]] as const) {
          for (const l of levels) {
            const until = l.order.datum.validUntil === null ? "" : `  until ${fmtTime(l.order.datum.validUntil)}`;
            console.log(`  ${kind} ${fmtPrice(l.price).padEnd(9)} x ${String(l.size).padEnd(6)} ${refText(l.order)}  ${roleName(rt, l.order)}${until}`);
          }
        }
      }
      if (book.length === 0) console.log("  (no orders)");
      for (const c of await listCurves(rt.provider, rt.scripts, { marketId: m.datum.marketId })) {
        const at = (side: Side) => fmtPrice({ num: m.datum.unit * curvePrice(c, side).num, den: curvePrice(c, side).den });
        console.log(`curve  YES ${at("Yes")} / NO ${at("No")} at the margin; ${c.yes} YES + ${c.no} NO, fee ${c.datum.feeBps / 100}%  ${c.utxo.input.txHash}#${c.utxo.input.outputIndex}`);
      }
      return;
    }

    case "order-place": {
      need(args, 5, command);
      const who = as("mm");
      const m = await marketOf(rt, args[0]!);
      const side = sideOf(args[1]);
      const kind = (args[2] ?? "").toLowerCase();
      if (kind !== "ask" && kind !== "bid") throw new Error(`The order kind must be ask or bid; got ${args[2]}\n${usageLine(command)}`);
      const qty = positiveInt(args[3], "The quantity");
      const price = parsePrice(args[4]!);
      const minFill = typeof flags["min-fill"] === "string" ? positiveInt(flags["min-fill"], "--min-fill") : 1n;
      // Checked here, in tokens: a bid's min fill goes to placeOrderParts in collateral, and its bound would read in base units.
      if (minFill > qty) throw new Error(`--min-fill counts tokens and must be within 1..${qty} (the order's quantity); got ${minFill}`);
      const now = await rt.now();
      const md = m.datum;
      // A token pays out at most the unit: a bid at or above it can only lose.
      if (kind === "bid" && price >= md.unit) {
        throw new Error(`A bid must be below the unit (${fmtPrice(md.unit)} ${assetLabel(md.collateral)}): a token never pays more`);
      }
      refuseOutOfPhase("trade", md, now);
      if (kind === "ask") await needPositions(rt, who, md, side, qty, `asking ${qty}`);
      else await needCollateral(rt, who, md.collateral, qty * price, `bidding for ${qty} at ${fmtPrice(price)}`);
      const token = { policy: rt.scripts.pool.hash, name: side === "Yes" ? yesName(md.marketId) : noName(md.marketId) };
      const owner = { kind: "key" as const, hash: rt.wallets[who].pkh };
      const common = {
        owner,
        market: md,
        now,
        validUntil: typeof flags.until === "string" ? now + parseDuration(flags.until) : undefined,
      };
      const action =
        kind === "ask"
          ? placeOrderParts(rt.ctx, { ...common, offer: token, amount: qty, ask: md.collateral, price: { num: price, den: 1n }, minFill })
          : placeOrderParts(rt.ctx, { ...common, offer: md.collateral, amount: qty * price, ask: token, price: { num: 1n, den: price }, minFill: minFill * price });
      // A bid on a wADA market locks wADA: wrap it from ADA in the same transaction.
      const ada = kind === "bid" ? await inAdaFor(rt, md.collateral, { pay: qty * price }) : [];
      const built = await rt.send(who, withAda(expiring(rt.ctx, action, now, ttlMs), ada));
      const ix = built.outputs.findIndex((o) => o.label === "order");
      printTx(`Placed a ${side} ${kind}: ${qty} at ${fmtPrice(price)} ${assetLabel(m.datum.collateral)} as ${who} (order ${built.txHash}#${ix}).`, built.txHash);
      console.log(`  min fill ${minFill} token(s); valid until ${action.datum.validUntil === null ? "cancelled" : fmtTime(action.datum.validUntil)}; ${fmtAda(action.lovelace)} locked`);
      return;
    }

    case "order-cancel": {
      need(args, 1, command);
      const who = as("mm");
      const ref = parseOutRef(args[0]!);
      const order = await readOrder(rt.provider, rt.scripts, ref);
      if (!order) throw new Error(`${args[0]} is not an open order on ${rt.network}`);
      if (order.datum.owner.kind !== "key" || order.datum.owner.hash !== rt.wallets[who].pkh) {
        throw new Error(`${args[0]} belongs to ${roleName(rt, order)}, not ${who}`);
      }
      const d = order.datum;
      // wADA coming back (a bid's remainder, an ask's proceeds) is unwrapped to ADA when the vault can pay it out.
      const wadaBack = (isWada(d.offer) ? order.offered : 0n) + (isWada(d.ask) ? order.proceeds : 0n);
      let ada: Action[] = [];
      if (wadaBack > 0n) {
        try {
          ada = await inAdaFor(rt, wadaClass(), { receive: wadaBack });
        } catch (e) {
          console.log(`  (the wADA stays wADA: ${e instanceof Error ? e.message : String(e)}; unwrap it later)`);
        }
      }
      const built = await rt.send(who, withAda(expiring(rt.ctx, cancelOrderParts(rt.ctx, { orders: order }), await rt.now(), ttlMs), ada));
      printTx(`Cancelled ${args[0]} as ${who}: ${amountText(rt, d.offer, order.offered)} offered and ${amountText(rt, d.ask, order.proceeds)} of proceeds returned.`, built.txHash);
      return;
    }

    case "buy":
    case "sell": {
      const limitFlag = command === "buy" ? "max-price" : "min-price";
      need(args, 3, command);
      const who = as("alice");
      const m = await marketOf(rt, args[0]!);
      const side = sideOf(args[1]);
      const qty = positiveInt(args[2], "The quantity");
      refuseOutOfPhase("trade", m.datum, await rt.now());
      if (command === "sell") await needPositions(rt, who, m.datum, side, qty, `selling ${qty}`);
      // Without --max-price a buy pays at most the unit per token, all a token
      // can ever pay out. Without --min-price a sell takes at least a twentieth
      // of the unit: a lower bid on a thin book (a dust bid) is more likely a
      // stray order than a price anyone meant to sell at.
      const given = flags[limitFlag];
      const floor = typeof given !== "string" && command === "sell";
      const limit =
        typeof given === "string"
          ? { num: parsePrice(given), den: 1n }
          : command === "buy"
            ? { num: m.datum.unit, den: 1n }
            : { num: m.datum.unit, den: SELL_FLOOR_SHARE };
      const symbol = assetLabel(m.datum.collateral);
      const floorText = `without --min-price a sell takes at least ${fmtPrice(limit)} ${symbol} per token (a twentieth of the unit); pass --min-price to sell lower`;
      const orders = await marketOrders(rt, m);
      const pools = await canonicalPools(rt, m);
      const now = await rt.now();
      const settings = command === "buy" ? await readConfig(rt.provider, rt.scripts) : null;
      const curves = await listCurves(rt.provider, rt.scripts, { marketId: m.datum.marketId });
      let action;
      try {
        action =
          command === "buy"
            ? buyParts(rt.ctx, { market: m, side, qty, orders, settings: settings?.utxo, pools, curves, maxPrice: limit, now, ttlMs })
            : sellParts(rt.ctx, { market: m, side, qty, orders, pools, curves, minPrice: limit, now, ttlMs });
      } catch (e) {
        throw plainRouteError(e, symbol, floor ? floorText : undefined);
      }
      const ada = await inAdaFor(rt, m.datum.collateral, command === "buy" ? { pay: action.collateral } : { receive: action.collateral });
      const built = await rt.send(who, withAda(action, ada));
      printTx(`${command === "buy" ? "Bought" : "Sold"} ${qty} ${side} of ${m.datum.marketId} as ${who}.`, built.txHash);
      printQuote(rt, action, symbol, command);
      if (floor) console.log(`  (${floorText})`);
      return;
    }

    case "mm-quote": {
      need(args, 1, command);
      const who = as("mm");
      const m = await marketOf(rt, args[0]!);
      const md = m.datum;
      // YES at mid ± spread/2, NO at (unit − mid) ± spread/2, all in collateral base units.
      const mid = typeof flags.mid === "string" ? parsePrice(flags.mid) : md.unit / 2n;
      const spread = typeof flags.spread === "string" ? parsePrice(flags.spread) : 40_000n;
      const size = typeof flags.size === "string" ? positiveInt(flags.size, "--size") : 10n;
      if (mid >= md.unit) throw new Error(`--mid must be below the unit (${fmtPrice(md.unit)} ${assetLabel(md.collateral)})`);
      const half = spread / 2n;
      const prices = { Yes: { ask: mid + half, bid: mid - half }, No: { ask: md.unit - mid + half, bid: md.unit - mid - half } };
      if (prices.Yes.bid <= 0n || prices.No.bid <= 0n) throw new Error("The spread puts a bid at or below zero");
      const now = await rt.now();
      refuseOutOfPhase("trade", md, now);
      const held = positionsOf(await rt.wallets[who].wallet.getUtxos(), rt.scripts, md.marketId);
      const short = [size - held.yes, size - held.no, 0n].reduce((a, b) => (b > a ? b : a));
      // The sets it mints and both bids are paid from the role's collateral.
      const minting = short > 0n ? short * md.unit + fee(short, md.unit, md.mintFeeBps) : 0n;
      await needCollateral(
        rt,
        who,
        md.collateral,
        minting + size * (prices.Yes.bid + prices.No.bid),
        `quoting ${size} a side (${short > 0n ? `minting ${short} set(s) and ` : ""}two bids of ${size})`,
      );
      const actions: Action[] = [];
      if (short > 0n) {
        // Mint the missing sets in the same transaction.
        const settings = await readConfig(rt.provider, rt.scripts);
        if (!settings) throw new Error("S_M is not on chain");
        actions.push(mintSetParts(rt.ctx, { market: m, settings: settings.utxo, pools: await canonicalPools(rt, m), k: short, now, ttlMs }));
      }
      const owner = { kind: "key" as const, hash: rt.wallets[who].pkh };
      actions.push(expiring(rt.ctx, { parts: [], window: {} }, now, ttlMs));
      for (const side of ["Yes", "No"] as const) {
        const token = { policy: rt.scripts.pool.hash, name: side === "Yes" ? yesName(md.marketId) : noName(md.marketId) };
        const p = prices[side];
        actions.push(
          placeOrderParts(rt.ctx, { owner, market: md, now, offer: token, amount: size, ask: md.collateral, price: { num: p.ask, den: 1n }, label: `${side}-ask` }),
          placeOrderParts(rt.ctx, { owner, market: md, now, offer: md.collateral, amount: size * p.bid, ask: token, price: { num: 1n, den: p.bid }, label: `${side}-bid` }),
        );
      }
      // On a wADA market, wrap what the bids lock and the sets cost, in the same transaction.
      const bids = size * (prices.Yes.bid + prices.No.bid);
      actions.push(...(await inAdaFor(rt, md.collateral, { pay: bids + (short > 0n ? quoteMint(md, short).deposit : 0n) })));
      const built = await rt.send(who, actions);
      printTx(`Quoted ${md.marketId} as ${who}${short > 0n ? ` (minted ${short} set(s))` : ""}:`, built.txHash);
      for (const side of ["Yes", "No"] as const) {
        const ix = (kind: string) => built.outputs.findIndex((o) => o.label === `${side}-${kind}`);
        console.log(`  ${side.toUpperCase().padEnd(3)} bid ${fmtPrice(prices[side].bid)} x ${size} (#${ix("bid")})  ask ${fmtPrice(prices[side].ask)} x ${size} (#${ix("ask")})`);
      }
      return;
    }

    default:
      throw new Error(`Unknown Verdict command "${command}"`);
  }
}
