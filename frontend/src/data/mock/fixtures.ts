// Demo fixtures: one market per lifecycle phase, laid out relative to `now`
// so every phase is visible whenever the app is opened. All questions are
// ADA/USD threshold documents in the exact form the resolver keeper writes
// (the SDK's `adaUsdQuestion`), with simulated source closes and the evidence
// each resolution step stated. Three more markets are DAO-resolved (L2): one
// whose poll is voting, one whose poll is being counted, and one the poll
// already proposed. One is attestor-resolved (L3), with a proposal signed by
// a demo group. Nothing here is real chain or market data.

import type { UTxO } from "@meshsdk/core";
import { adaUsdQuestion, type PollUtxo } from "verdict-off-chain";

import { DAO_SCRIPT_KEYS, DAO_VALIDATOR_LABELS } from "../chain/dao";
import { pollOf } from "../chain/map";
import { assetLabel, totalsOf } from "../dao";
import { feeOf } from "../phase";
import type {
  AssetClass,
  AttestorInfo,
  Credential,
  DaoInfo,
  DaoThresholds,
  DaoTimings,
  Hex,
  Market,
  MarketDao,
  MarketConfig,
  MarketDatum,
  Observation,
  Outcome,
  Pool,
  ProtocolConfig,
  QuestionDoc,
  Resolver,
  Status,
} from "../types";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Observation times are whole minutes (the question title names the minute). */
const atMinute = (ms: number) => Math.floor(ms / MIN) * MIN;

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

// ------------------------------------------------------------------ the demo DAO

const DAO_HASH = (k: string) => demoHex("dao:" + k, 28);
const VGOV = { policy: demoHex("vgov-policy", 28), name: "56474f56" };

/** The demo DAO's rules: the preprod thresholds, with phase lengths long enough to watch. */
export const DEMO_DAO_RULES: { thresholds: DaoThresholds; timings: DaoTimings } = {
  thresholds: { create: 1n, cosign: 1n, accept: 1n, vote: 1n, execute: 150n },
  timings: { draftLength: 1 * HOUR, votingLength: 24 * HOUR, tallyLength: 12 * HOUR },
};

export function demoDaoInfo(): DaoInfo {
  return {
    stakeToken: { ...VGOV, unit: VGOV.policy + VGOV.name, label: assetLabel(VGOV.name) },
    thresholds: { ...DEMO_DAO_RULES.thresholds },
    timings: { ...DEMO_DAO_RULES.timings },
    rulesSource: "chain",
    validators: DAO_SCRIPT_KEYS.map((k) => ({
      key: k,
      label: DAO_VALIDATOR_LABELS[k],
      hash: DAO_HASH(k),
      address: "addr_test1w" + demoHex("dao-address:" + k, 27).slice(0, 52),
    })),
    settingsNftUnit: DAO_HASH("settings") + "73657474696e6773",
    settingsRef: { txHash: DEMO_TX("dao-settings"), outputIndex: 0 },
    settingsAuth: COMMITTEE,
    applyDelay: 5 * MIN,
    launchTx: DEMO_TX("dao-launch"),
    staked: { positions: 3, total: 300n },
    source: "demo fixtures",
  };
}

// ------------------------------------------------------------------ the demo attestor group
//
// A 3-of-5 group dealt by the SDK's `dealSharing` from DEMO_ATTESTOR_SEED, a
// public test seed (anyone can rebuild its shares: it is a test vector, not a
// group). Attestors 1, 3 and 5 signed Yes on the "attested" market
// (`partialSign`, `combinePartials`) over `attestationMessage("verdict-demo",
// DEMO_OUTCOME_POLICY, its market id, "Yes")`. ../attestor.test.ts deals the
// group again and checks the key and the signature.

export const DEMO_ATTESTOR_SEED = "verdict demo attestor group (public test seed)";
/** The outcome policy the demo group's messages name. */
export const DEMO_OUTCOME_POLICY = demoHex("outcome-policy", 28);
const DEMO_GROUP_KEY =
  "842fe88c3703996763ad053defb8d4f720dda1f4b4b19b0c776cb0c45a9f1e1de9661cdbd0ada6c2869e491729c83b3c03bc4612a17ba088182488a5c9a54ee94dd58f1d260d8f80d6cb1936370b82a783edbc84857c353d6eb5605e9adec0d2";
/** The group's signature of Yes on the "attested" market. */
export const DEMO_ATTESTATION_YES =
  "91a57aca17a69e6013414eb72a58809be89348619a3f7fd6c19e36ed19897e84c1b51c8abfdc8b1ea6d7a7c887ea6d3c";

export function demoAttestorInfo(): AttestorInfo {
  return {
    threshold: 3,
    size: 5,
    networkTag: "verdict-demo",
    groupKey: DEMO_GROUP_KEY,
    outcomePolicy: DEMO_OUTCOME_POLICY,
    hash: demoHex("attestor", 28),
    rewardAddress: "stake_test17" + demoHex("attestor-reward", 26).slice(0, 50),
    registerTx: DEMO_TX("attestor-register"),
    source: "demo fixtures",
  };
}

/** A poll of a demo DAO market, as its datum would hold it. */
interface DemoPoll {
  start: number;
  status: { kind: "Draft"; cosigningStake: bigint } | { kind: "Voting" } | { kind: "Tally"; votes: bigint[] };
  /** Ballots cast and not yet counted: stake on [Yes, No, Void], and how many. */
  uncounted?: { stake: [bigint, bigint, bigint]; votes: number };
}

/** The resolve_effect hashes of a demo DAO market, one per side. */
const demoEffects = (key: string): MarketDao["effects"] => ({
  yes: demoHex(`effect:${key}:yes`, 28),
  no: demoHex(`effect:${key}:no`, 28),
  void: demoHex(`effect:${key}:void`, 28),
});

function demoDaoOf(key: string, polls: DemoPoll[], now: number): MarketDao {
  const effects = demoEffects(key);
  return {
    effects,
    version: "current",
    polls: polls.map((p, i) => {
      const utxo = {
        input: { txHash: DEMO_TX(`${key}:poll:${i}`), outputIndex: 0 },
        output: { address: "addr_test1w" + demoHex("dao-address:proposal", 27).slice(0, 52), amount: [] },
      } as UTxO;
      const poll: PollUtxo = {
        utxo,
        id: demoHex(`poll:${key}:${i}`, 32),
        datum: {
          thresholds: { ...DEMO_DAO_RULES.thresholds },
          timingConfig: { ...DEMO_DAO_RULES.timings },
          startTime: p.start,
          status: p.status,
          results: [effects.yes, effects.no, effects.void],
        },
      };
      const uncounted = p.uncounted ? { totals: totalsOf(p.uncounted.stake), votes: p.uncounted.votes } : null;
      return pollOf(poll, now, uncounted);
    }),
  };
}

/** A resolution step's evidence, as its CIP-20 message would state it. */
export interface DemoEvidence {
  action: "propose" | "veto" | "decide";
  outcome: Outcome;
  observation: Observation;
}

interface Spec {
  key: string;
  question: QuestionDoc;
  threshold: string;
  observeAt: number;
  /** The simulated sources' true closes at `observeAt` (absent while it is in the future). */
  closes?: Observation;
  /** Evidence the market's resolution transactions carry, in order. */
  evidence?: DemoEvidence[];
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
  /** DAO-resolved: the market's polls. Its resolver is then its three demo effects. */
  dao?: { polls: DemoPoll[] };
  /** Attestor-resolved: its resolver is the demo group's credential; `signature` is the group's on its proposal. */
  attestor?: { signature: Hex | null };
}

/** An ADA/USD question observed at `observeAt`, exactly as the keeper writes it. */
function ada(threshold: string, observeAt: number): Pick<Spec, "question" | "threshold" | "observeAt"> {
  const at = atMinute(observeAt);
  return { question: adaUsdQuestion(threshold, at), threshold, observeAt: at };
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
  const dao = spec.dao ? demoDaoOf(spec.key, spec.dao.polls, now) : null;
  const script = (hash: Hex): Credential => ({ type: "Script", hash });
  const attestor = spec.attestor ? demoAttestorInfo() : null;
  const resolver: Resolver = dao
    ? { type: "PerOutcome", yes: script(dao.effects.yes), no: script(dao.effects.no), void: script(dao.effects.void) }
    : attestor
      ? { type: "Single", credential: script(attestor.hash) }
      : (spec.resolver ?? { type: "Single", credential: RESOLVER_KEY });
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
    resolver,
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
      resolver: dao
        ? "DAO poll"
        : attestor
          ? `attestor group, ${attestor.threshold} of ${attestor.size}`
          : (spec.resolverLabel ?? "Price resolver key"),
      guardian: "Guardian, 2-of-3 native multisig",
    },
    pools: spec.claimDeadline < now ? [] : buildPools(spec, datum),
    supply: { yes: spec.supply + extraYes, no: spec.supply + extraNo },
    impliedYes: spec.impliedYes,
    createdAt: spec.createdAt,
    dao,
    attestor,
    // The demo's own markets: its operator staged every one its DAO or attestor group does not resolve.
    staged: !dao && !attestor,
  };
}

/** The demo market specs, one per phase, relative to `now`. */
function demoSpecs(now: number): Spec[] {
  const cw = 15 * MIN;
  const specs: Spec[] = [];
  const C = (kraken: number, coinbase: number): Observation => ({ kraken, coinbase });

  // Trading. The order book (./orders.ts) quotes YES around 0.62.
  {
    const cutoff = now + 19 * DAY;
    const q = ada("0.6500", cutoff + DAY);
    specs.push({
      key: "open",
      ...q,
      cutoff,
      resolveAfter: q.observeAt + 5 * MIN,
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
  // Closed: cutoff passed, the observation is still ahead.
  {
    const cutoff = now - 2 * HOUR;
    const q = ada("0.6000", cutoff + 3 * DAY);
    specs.push({
      key: "closed",
      ...q,
      cutoff,
      resolveAfter: q.observeAt + 5 * MIN,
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
  // Challenge: Yes proposed a day after the observation, window still open.
  // The observation is a day old: Kraken's 1-minute history no longer covers it.
  {
    const cutoff = now - 2 * DAY;
    const q = ada("0.5800", cutoff + DAY);
    const closes = C(0.6012, 0.6009);
    specs.push({
      key: "challenge",
      ...q,
      closes,
      evidence: [{ action: "propose", outcome: "Yes", observation: closes }],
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
  // Dispute: the resolver proposed No although its own closes give Yes; the
  // guardian vetoed, and the arbitration window is open.
  {
    const cutoff = now - 3 * DAY;
    const q = ada("0.6000", cutoff + DAY);
    const closes = C(0.6105, 0.6101);
    specs.push({
      key: "dispute",
      ...q,
      closes,
      evidence: [
        { action: "propose", outcome: "No", observation: closes },
        { action: "veto", outcome: "Yes", observation: closes },
      ],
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
  // Final(Yes): the proposal passed its challenge window without a veto.
  {
    const cutoff = atMinute(now - 2 * HOUR);
    const q = ada("0.5500", cutoff);
    const closes = C(0.602, 0.6024);
    specs.push({
      key: "final",
      ...q,
      closes,
      evidence: [{ action: "propose", outcome: "Yes", observation: closes }],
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
  // Arbitrated: a wrong Yes proposal was vetoed, and the guardian decided No.
  {
    const cutoff = atMinute(now - 5 * HOUR);
    const q = ada("0.6100", cutoff);
    const closes = C(0.605, 0.6047);
    specs.push({
      key: "arbitrated",
      ...q,
      closes,
      evidence: [
        { action: "propose", outcome: "Yes", observation: closes },
        { action: "veto", outcome: "No", observation: closes },
        { action: "decide", outcome: "No", observation: closes },
      ],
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
  // Void: the resolver proposed No stating a wrong Kraken close; vetoed, and
  // the guardian did not decide before decide_by.
  {
    const cutoff = atMinute(now - 4 * HOUR);
    const q = ada("0.6000", cutoff);
    const closes = C(0.6031, 0.6029);
    specs.push({
      key: "void",
      ...q,
      closes,
      evidence: [
        { action: "propose", outcome: "No", observation: C(0.5968, 0.6029) },
        { action: "veto", outcome: "Yes", observation: closes },
      ],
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
    const cutoff = atMinute(now - 7 * HOUR);
    const q = ada("1.0000", cutoff);
    specs.push({
      key: "timeout",
      ...q,
      closes: C(0.601, 0.6013),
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
  // Expired: past the claim deadline, pools swept. Proposed before the
  // keeper attached evidence, and observed too long ago for Kraken.
  {
    const cutoff = atMinute(now - 4 * DAY);
    const q = ada("0.5000", cutoff);
    specs.push({
      key: "swept",
      ...q,
      closes: C(0.599, 0.5987),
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
  // DAO-resolved, poll voting: opened after resolution opened, accepted, and
  // three ballots cast (counted once voting closes).
  {
    const cutoff = atMinute(now - 6 * HOUR);
    const q = ada("0.6300", cutoff);
    specs.push({
      key: "dao-voting",
      ...q,
      closes: C(0.6342, 0.6338),
      cutoff,
      resolveAfter: cutoff + 5 * MIN,
      resolutionTimeout: cutoff + 3 * DAY,
      claimDeadline: cutoff + 60 * DAY,
      challengeWindow: 24 * HOUR,
      status: { type: "Open" },
      supply: 380n,
      pools: 2,
      impliedYes: null,
      createdAt: now - 3 * DAY,
      dao: {
        polls: [{ start: now - 3 * HOUR, status: { kind: "Voting" }, uncounted: { stake: [200n, 100n, 0n], votes: 3 } }],
      },
    });
  }
  // DAO-resolved, poll counted: No leads with 200 VGOV (the winner needs 150);
  // the tally window is still open.
  {
    const cutoff = atMinute(now - 40 * HOUR);
    const q = ada("0.6400", cutoff);
    specs.push({
      key: "dao-tally",
      ...q,
      closes: C(0.6281, 0.6279),
      cutoff,
      resolveAfter: cutoff + 5 * MIN,
      resolutionTimeout: cutoff + 4 * DAY,
      claimDeadline: cutoff + 60 * DAY,
      challengeWindow: 24 * HOUR,
      status: { type: "Open" },
      supply: 450n,
      pools: 2,
      impliedYes: null,
      createdAt: now - 4 * DAY,
      dao: {
        polls: [
          {
            start: now - 31 * HOUR,
            status: { kind: "Tally", votes: [0n, 200n, 100n] },
            uncounted: { stake: [0n, 0n, 0n], votes: 0 },
          },
        ],
      },
    });
  }
  // DAO-resolved, poll ended: ending it proposed Yes; the challenge window is open.
  {
    const cutoff = atMinute(now - 3 * DAY);
    const q = ada("0.5900", cutoff);
    specs.push({
      key: "dao-proposed",
      ...q,
      closes: C(0.6012, 0.6015),
      cutoff,
      resolveAfter: cutoff + 5 * MIN,
      resolutionTimeout: cutoff + 5 * DAY,
      claimDeadline: cutoff + 60 * DAY,
      challengeWindow: 24 * HOUR,
      status: { type: "Proposed", outcome: "Yes", finalizeAfter: now + 10 * HOUR },
      supply: 220n,
      pools: 1,
      impliedYes: null,
      createdAt: now - 5 * DAY,
      dao: { polls: [] },
    });
  }
  // Attestor-resolved: the demo group proposed Yes with its signature; the
  // challenge window is open.
  {
    const cutoff = atMinute(now - 8 * HOUR);
    const q = ada("0.5700", cutoff);
    const closes = C(0.6031, 0.6027);
    specs.push({
      key: "attested",
      ...q,
      closes,
      evidence: [{ action: "propose", outcome: "Yes", observation: closes }],
      cutoff,
      resolveAfter: cutoff + 5 * MIN,
      resolutionTimeout: cutoff + 2 * DAY,
      claimDeadline: cutoff + 60 * DAY,
      challengeWindow: 24 * HOUR,
      status: { type: "Proposed", outcome: "Yes", finalizeAfter: now + 16 * HOUR + 10 * MIN },
      supply: 330n,
      pools: 2,
      impliedYes: null,
      createdAt: now - 4 * DAY,
      attestor: { signature: DEMO_ATTESTATION_YES },
    });
  }
  return specs;
}

/** The demo market set, one per phase, relative to `now`. */
export function demoMarkets(now: number): Market[] {
  return demoSpecs(now).map((s) => toMarket(s, now));
}

/** A market opened in the demo by `MockClient.createMarket`: attestor-resolved, trading, nothing minted yet. */
export function demoCreatedMarket(
  p: {
    key: string;
    threshold: string;
    creator: string;
    cutoff: number;
    resolutionTimeout: number;
    claimDeadline: number;
    challengeWindow: number;
  },
  now: number,
): Market {
  const m = toMarket(
    {
      key: p.key,
      ...ada(p.threshold, p.cutoff),
      cutoff: p.cutoff,
      resolveAfter: p.cutoff,
      resolutionTimeout: p.resolutionTimeout,
      claimDeadline: p.claimDeadline,
      challengeWindow: p.challengeWindow,
      status: { type: "Open" },
      supply: 0n,
      pools: 0,
      impliedYes: null,
      createdAt: now,
      attestor: { signature: null },
    },
    now,
  );
  m.datum.creator = p.creator;
  return m;
}

/** The demo id of a fixture market by its key ("open", "closed", "challenge", …). */
export const demoMarketId = (key: string): Hex => demoHex("market:" + key, 32);

/** Simulated resolution data of a demo market. */
export interface DemoResolution {
  marketId: Hex;
  threshold: string;
  observeAt: number;
  closes: Observation | null;
  evidence: (DemoEvidence & { txHash: Hex })[];
  /** The attestor group's signature on the proposal, in the proposing transaction, for an attestor-resolved market. */
  attestation: { txHash: Hex; signature: Hex | null; outcome: Outcome } | null;
}

/** Each demo market's observation, true closes and stated evidence. */
export function demoResolutions(now: number): DemoResolution[] {
  return demoSpecs(now).map((s) => ({
    marketId: demoMarketId(s.key),
    threshold: s.threshold,
    observeAt: s.observeAt,
    closes: s.closes ?? null,
    evidence: (s.evidence ?? []).map((e) => ({ ...e, txHash: DEMO_TX(`${s.key}:${e.action}`) })),
    attestation: attestationOf(s),
  }));
}

/** The proposal an attestor-resolved spec's group signed, in the same transaction as its CIP-20 evidence. */
function attestationOf(s: Spec): DemoResolution["attestation"] {
  const proposed = s.evidence?.find((e) => e.action === "propose");
  if (!s.attestor || !proposed) return null;
  return { txHash: DEMO_TX(`${s.key}:propose`), signature: s.attestor.signature, outcome: proposed.outcome };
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
    "dao-voting": [6n, 2n],
    "dao-tally": [0n, 5n],
    "dao-proposed": [3n, 0n],
    attested: [5n, 1n],
  };
  const live = new Set(markets.map((m) => m.datum.marketId));
  const out = new Map<Hex, { yes: bigint; no: bigint }>();
  for (const [key, [yes, no]] of Object.entries(plan)) {
    const id = demoMarketId(key);
    if (live.has(id)) out.set(id, { yes, no });
  }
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
