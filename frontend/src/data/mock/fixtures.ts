// Demo fixtures: one market per lifecycle phase, laid out relative to `now`
// so every phase is visible whenever the app is opened. All questions are
// ADA/USD thresholds, as in the preprod staging plan. Nothing here is real
// chain data.

import { feeOf } from "../phase";
import type {
  AssetClass,
  Credential,
  Hex,
  Market,
  MarketConfig,
  MarketDatum,
  Pool,
  ProtocolConfig,
  QuestionDoc,
  Resolver,
  Status,
} from "../types";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Deterministic pseudo-hex of `bytes` bytes derived from a seed string. */
export function demoHex(seed: string, bytes: number): Hex {
  let h = 0x811c9dc5;
  let out = "";
  let i = 0;
  while (out.length < bytes * 2) {
    for (const ch of seed + ":" + i) {
      h ^= ch.charCodeAt(0);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    out += h.toString(16).padStart(8, "0");
    i++;
  }
  return out.slice(0, bytes * 2);
}

export const TUSD: AssetClass = { policy: demoHex("tusd-policy", 28), name: "74555344" };
export const UNIT = 1_000_000n; // 1.00 tUSD (6 decimals)

const GUARDIAN: Credential = { type: "Script", hash: demoHex("guardian", 28) };
const RESOLVER_KEY: Credential = { type: "VerificationKey", hash: demoHex("resolver", 28) };
const COMMITTEE: Credential = { type: "Script", hash: demoHex("committee", 28) };
const FEE_ADDRESS = "addr_test1vq" + demoHex("fee-address", 26).slice(0, 50);
const CREATOR = "addr_test1vr" + demoHex("creator", 26).slice(0, 50);

const DEMO_TX = (seed: string) => demoHex("tx:" + seed, 32);

interface Spec {
  key: string;
  question: QuestionDoc;
  cutoff: number;
  resolveAfter: number;
  resolutionTimeout: number;
  claimDeadline: number;
  challengeWindow: number;
  status: Status;
  supply: bigint;
  /** Extra unpaired tokens on one side after redemptions (yes, no). */
  extra?: [bigint, bigint];
  pools: number;
  impliedYes: number | null;
  resolver?: Resolver;
  resolverLabel?: string;
  createdAt: number;
}

function adaQuestion(price: string, date: string): QuestionDoc {
  return {
    title: `Will ADA/USD be above $${price} at ${date} 00:00 UTC?`,
    description:
      `Resolves Yes if the ADA/USD reference price at ${date} 00:00 UTC is strictly above $${price}, ` +
      "No otherwise. The resolver reads two independent price sources and proposes only when they agree within 0.5%.",
    sources: ["CoinGecko ADA/USD spot", "Kraken ADAUSD last trade"],
    voidRule:
      "Void if the two sources disagree by more than 0.5% at the reference time, or if either source is unavailable for the whole hour.",
  };
}

function fmtDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function buildPools(spec: Spec, datum: MarketDatum): Pool[] {
  const [extraYes, extraNo] = spec.extra ?? [0n, 0n];
  const minted = spec.supply + (extraYes > extraNo ? extraYes : extraNo);
  // Fees stay in the pools; collateral never drops below the liability.
  const total =
    spec.supply * UNIT + (extraYes > extraNo ? extraYes : extraNo) * UNIT + feeOf(minted, UNIT, datum.mintFeeBps);
  const n = BigInt(spec.pools);
  const pools: Pool[] = [];
  let left = total;
  for (let i = 0; i < spec.pools; i++) {
    const share = i === spec.pools - 1 ? left : (total * BigInt(spec.pools - i)) / ((n * (n + 1n)) / 2n);
    left -= share;
    pools.push({
      ref: { txHash: DEMO_TX(`${spec.key}:pool:${i}`), outputIndex: i % 3 },
      datum: {
        marketId: datum.marketId,
        collateral: datum.collateral,
        claimDeadline: datum.claimDeadline,
        feeAddress: datum.feeAddress,
        creator: datum.creator,
        creatorShareBps: datum.creatorShareBps,
      },
      collateral: share,
      lovelace: 2_000_000n,
    });
  }
  return pools;
}

function toMarket(spec: Spec, now: number): Market {
  const datum: MarketDatum = {
    marketId: demoHex("market:" + spec.key, 32),
    questionHash: demoHex("question:" + spec.key, 32),
    collateral: TUSD,
    unit: UNIT,
    cutoff: spec.cutoff,
    resolveAfter: spec.resolveAfter,
    resolutionTimeout: spec.resolutionTimeout,
    challengeWindow: spec.challengeWindow,
    claimDeadline: spec.claimDeadline,
    resolver: spec.resolver ?? { type: "Single", credential: RESOLVER_KEY },
    guardian: GUARDIAN,
    mintFeeBps: 50,
    creatorShareBps: 2000,
    feeAddress: FEE_ADDRESS,
    creator: CREATOR,
    status: spec.status,
  };
  const [extraYes, extraNo] = spec.extra ?? [0n, 0n];
  return {
    datum,
    beaconRef: { txHash: DEMO_TX(`${spec.key}:beacon`), outputIndex: 0 },
    question: spec.question,
    questionVerified: true,
    labels: {
      resolver: spec.resolverLabel ?? "Price resolver key",
      guardian: "Guardian, 2-of-3 native multisig",
    },
    pools: spec.claimDeadline < now ? [] : buildPools(spec, datum),
    supply: { yes: spec.supply + extraYes, no: spec.supply + extraNo },
    impliedYes: spec.impliedYes,
    createdAt: spec.createdAt,
  };
}

/** The demo market set, one per phase, relative to `now`. */
export function demoMarkets(now: number): Market[] {
  const cw = 15 * MIN;
  const specs: Spec[] = [];

  // Trading
  {
    const cutoff = now + 19 * DAY;
    specs.push({
      key: "open",
      question: adaQuestion("0.80", fmtDate(cutoff + DAY)),
      cutoff,
      resolveAfter: cutoff + DAY + 5 * MIN,
      resolutionTimeout: cutoff + 8 * DAY,
      claimDeadline: cutoff + 90 * DAY,
      challengeWindow: 24 * HOUR,
      status: { type: "Open" },
      supply: 1_240n,
      pools: 3,
      impliedYes: 0.62,
      createdAt: now - 2 * DAY,
    });
  }
  // Closed: cutoff passed, waiting for resolve_after.
  {
    const cutoff = now - 2 * HOUR;
    specs.push({
      key: "closed",
      question: adaQuestion("0.75", fmtDate(cutoff + 3 * DAY)),
      cutoff,
      resolveAfter: cutoff + 3 * DAY,
      resolutionTimeout: cutoff + 10 * DAY,
      claimDeadline: cutoff + 60 * DAY,
      challengeWindow: 24 * HOUR,
      status: { type: "Open" },
      supply: 860n,
      pools: 2,
      impliedYes: 0.41,
      createdAt: now - 6 * DAY,
    });
  }
  // Challenge: Yes proposed, window still open.
  {
    const cutoff = now - 2 * DAY;
    specs.push({
      key: "challenge",
      question: adaQuestion("0.70", fmtDate(cutoff + DAY)),
      cutoff,
      resolveAfter: cutoff + DAY,
      resolutionTimeout: cutoff + 7 * DAY,
      claimDeadline: cutoff + 45 * DAY,
      challengeWindow: 24 * HOUR,
      status: { type: "Proposed", outcome: "Yes", finalizeAfter: now + 9 * HOUR },
      supply: 540n,
      pools: 2,
      impliedYes: null,
      createdAt: now - 9 * DAY,
    });
  }
  // Dispute: guardian vetoed a No proposal; arbitration window open.
  {
    const cutoff = now - 3 * DAY;
    specs.push({
      key: "dispute",
      question: adaQuestion("0.65", fmtDate(cutoff + DAY)),
      cutoff,
      resolveAfter: cutoff + DAY,
      resolutionTimeout: cutoff + 7 * DAY,
      claimDeadline: cutoff + 45 * DAY,
      challengeWindow: 24 * HOUR,
      status: { type: "Disputed", proposed: "No", decideBy: now + 14 * HOUR },
      supply: 310n,
      pools: 1,
      impliedYes: null,
      createdAt: now - 10 * DAY,
    });
  }
  // Final(Yes): proposal passed its challenge window without a veto.
  {
    const cutoff = now - 2 * HOUR;
    specs.push({
      key: "final",
      question: adaQuestion("0.55", fmtDate(cutoff)),
      cutoff,
      resolveAfter: cutoff + 5 * MIN,
      resolutionTimeout: cutoff + 25 * MIN,
      claimDeadline: now + 20 * DAY,
      challengeWindow: cw,
      status: { type: "Proposed", outcome: "Yes", finalizeAfter: cutoff + 21 * MIN },
      supply: 420n,
      extra: [0n, 35n],
      pools: 2,
      impliedYes: null,
      createdAt: now - 3 * HOUR,
    });
  }
  // Arbitrated: wrong proposal vetoed, guardian decided No.
  {
    const cutoff = now - 5 * HOUR;
    specs.push({
      key: "arbitrated",
      question: adaQuestion("0.90", fmtDate(cutoff)),
      cutoff,
      resolveAfter: cutoff + 5 * MIN,
      resolutionTimeout: cutoff + 25 * MIN,
      claimDeadline: now + 20 * DAY,
      challengeWindow: cw,
      status: { type: "Decided", outcome: "No" },
      supply: 275n,
      pools: 1,
      impliedYes: null,
      createdAt: now - 6 * HOUR,
    });
  }
  // Void: vetoed, no arbitration before decide_by.
  {
    const cutoff = now - 4 * HOUR;
    specs.push({
      key: "void",
      question: adaQuestion("0.60", fmtDate(cutoff)),
      cutoff,
      resolveAfter: cutoff + 5 * MIN,
      resolutionTimeout: cutoff + 25 * MIN,
      claimDeadline: now + 20 * DAY,
      challengeWindow: cw,
      status: { type: "Disputed", proposed: "No", decideBy: cutoff + 40 * MIN },
      supply: 190n,
      pools: 1,
      impliedYes: null,
      createdAt: now - 5 * HOUR,
    });
  }
  // TimedOut: nobody proposed before the resolution timeout.
  {
    const cutoff = now - 7 * HOUR;
    specs.push({
      key: "timeout",
      question: adaQuestion("1.00", fmtDate(cutoff)),
      cutoff,
      resolveAfter: cutoff + 5 * MIN,
      resolutionTimeout: cutoff + 25 * MIN,
      claimDeadline: now + 20 * DAY,
      challengeWindow: cw,
      status: { type: "Open" },
      supply: 150n,
      pools: 1,
      impliedYes: null,
      resolver: { type: "Single", credential: COMMITTEE },
      resolverLabel: "Committee credential (M-of-N)",
      createdAt: now - 8 * HOUR,
    });
  }
  // Expired: past the claim deadline, pools swept.
  {
    const cutoff = now - 4 * DAY;
    specs.push({
      key: "swept",
      question: adaQuestion("0.50", fmtDate(cutoff)),
      cutoff,
      resolveAfter: cutoff + 5 * MIN,
      resolutionTimeout: cutoff + 25 * MIN,
      claimDeadline: now - DAY,
      challengeWindow: cw,
      status: { type: "Proposed", outcome: "Yes", finalizeAfter: cutoff + 20 * MIN },
      supply: 60n,
      pools: 1,
      impliedYes: null,
      createdAt: now - 5 * DAY,
    });
  }
  return specs.map((s) => toMarket(s, now));
}

/** Starter positions for a demo account: something in every phase. */
export function demoPositions(markets: Market[]): Map<Hex, { yes: bigint; no: bigint }> {
  const plan: Record<string, [bigint, bigint]> = {
    open: [25n, 10n],
    closed: [8n, 8n],
    challenge: [12n, 0n],
    dispute: [0n, 6n],
    final: [10n, 3n],
    arbitrated: [4n, 9n],
    void: [7n, 2n],
    timeout: [5n, 5n],
    swept: [2n, 0n],
  };
  const keys = Object.keys(plan);
  const out = new Map<Hex, { yes: bigint; no: bigint }>();
  markets.forEach((m, i) => {
    const p = plan[keys[i]];
    if (p) out.set(m.datum.marketId, { yes: p[0], no: p[1] });
  });
  return out;
}

const baseConfig: MarketConfig = {
  paused: false,
  feeAddress: FEE_ADDRESS,
  guardian: GUARDIAN,
  allowedCollateral: [TUSD],
  minUnit: 1_000_000n,
  creationFeeLovelace: 5_000_000n,
  mintFeeBps: 50,
  creatorShareBps: 2000,
  challengeWindow: 15 * MIN,
  minTradingWindow: 10 * MIN,
  minResolutionWindow: 10 * MIN,
  minClaimWindow: 30 * MIN,
};

export function demoConfig(now: number): ProtocolConfig {
  return {
    current: baseConfig,
    next: { ...baseConfig, challengeWindow: 24 * HOUR },
    nextApply: now + 6 * HOUR + 12 * MIN,
    settingsRef: { txHash: DEMO_TX("settings"), outputIndex: 0 },
  };
}

/** Largest faucet mint per transaction (test_usd `max_per_tx`). */
export const FAUCET_MAX = 1_000n * UNIT;
