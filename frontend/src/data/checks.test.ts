import { adaUsdQuestion } from "verdict-off-chain";
import { describe, expect, it } from "vitest";
import { isUnverified, marketWarnings, sortMarkets, YEAR_MS } from "./checks";
import type { AttestorInfo, Market, MarketDatum, Resolver, Status } from "./types";

const MIN = 60_000;
const H = 60 * MIN;
const DAY = 24 * H;
/** A whole minute, as questions are written. */
const NOW = Date.UTC(2026, 11, 12, 12, 0);

const GROUP: AttestorInfo = {
  threshold: 3,
  size: 5,
  networkTag: "verdict-preprod",
  groupKey: "aa".repeat(96),
  outcomePolicy: "11".repeat(28),
  hash: "77".repeat(28),
  rewardAddress: "stake_test1group",
  registerTx: null,
  source: "deployments/preprod.attestor.json",
};

const KEY: Resolver = { type: "Single", credential: { type: "VerificationKey", hash: "ff".repeat(28) } };

/** An attestor-resolved ADA/USD market opened the way this app opens them, with overrides. */
function market(
  o: Partial<MarketDatum> & { observeAt?: number; question?: Market["question"]; attestor?: AttestorInfo | null } & Partial<
      Pick<Market, "staged" | "questionError" | "dao">
    > = {},
): Market {
  const { observeAt, question, attestor, staged, questionError, dao, ...over } = o;
  const cutoff = over.cutoff ?? NOW + 2 * H;
  const datum: MarketDatum = {
    marketId: "ab".repeat(32),
    questionHash: "cd".repeat(32),
    collateral: { policy: "ee".repeat(28), name: "74555344" },
    unit: 2_000_000n,
    cutoff,
    resolveAfter: cutoff,
    resolutionTimeout: cutoff + H,
    challengeWindow: 15 * MIN,
    claimDeadline: cutoff + 30 * DAY,
    resolver: { type: "Single", credential: { type: "Script", hash: GROUP.hash } },
    guardian: { type: "Script", hash: "22".repeat(28) },
    mintFeeBps: 50,
    creatorShareBps: 3000,
    feeAddress: "addr_test1fee",
    creator: "addr_test1creator",
    status: { type: "Open" } as Status,
    ...over,
  };
  return {
    datum,
    beaconRef: null,
    question: question === undefined ? adaUsdQuestion("0.45", observeAt ?? cutoff) : question,
    questionVerified: question !== null,
    labels: {},
    pools: [],
    supply: { yes: 0n, no: 0n },
    impliedYes: null,
    createdAt: null,
    dao: dao ?? null,
    attestor: attestor === undefined ? GROUP : attestor,
    staged,
    questionError,
  };
}

const codes = (m: Market) => marketWarnings(m, NOW).map((w) => w.code);

describe("market checks", () => {
  it("pass a market opened the way this app opens them", () => {
    const m = market();
    expect(marketWarnings(m, NOW)).toEqual([]);
    expect(isUnverified({ warnings: marketWarnings(m, NOW) })).toBe(false);
  });

  it("flag an observation before the cutoff: the answer is known while it trades", () => {
    const m = market({ observeAt: NOW - DAY });
    const w = marketWarnings(m, NOW);
    expect(w.map((x) => x.code)).toEqual(["observe-before-cutoff"]);
    expect(w[0]).toMatchObject({ level: "serious", tag: "Observed before cutoff" });
    expect(w[0]!.text).toMatch(/2026-12-11 12:00 UTC, before trading closes at 2026-12-12 14:00 UTC/);
  });

  it("flag an observation after the resolution timeout: the market can only time out (the 30-day trap)", () => {
    expect(codes(market({ observeAt: NOW + 30 * DAY }))).toEqual(["observe-after-timeout"]);
    // At the timeout itself nothing can be proposed in time either.
    const m = market();
    expect(codes(market({ observeAt: m.datum.resolutionTimeout }))).toEqual(["observe-after-timeout"]);
  });

  it("note an observation between the cutoff and the timeout without hiding the market", () => {
    const cutoff = NOW + 2 * H;
    const m = market({ cutoff, observeAt: cutoff + 30 * MIN, resolutionTimeout: cutoff + 7 * DAY });
    const w = marketWarnings(m, NOW);
    expect(w.map((x) => x.code)).toEqual(["observe-not-at-cutoff"]);
    expect(w[0]!.level).toBe("caution");
    expect(isUnverified({ warnings: w })).toBe(false);
    // A market the stage record names was observed late on purpose: no caution.
    expect(codes(market({ cutoff, observeAt: cutoff + 30 * MIN, resolutionTimeout: cutoff + 7 * DAY, staged: true }))).toEqual([]);
  });

  it("flag a resolver this build does not know: a single key, or a script", () => {
    const key = marketWarnings(market({ attestor: null, resolver: KEY }), NOW);
    expect(key.map((x) => x.code)).toEqual(["resolver-key"]);
    expect(key[0]!.text).toMatch(/single key, unknown to this app/);
    const script: Resolver = { type: "Single", credential: { type: "Script", hash: "dd".repeat(28) } };
    expect(codes(market({ attestor: null, resolver: script }))).toEqual(["resolver-unknown"]);
    const per: Resolver = { type: "PerOutcome", yes: script.credential, no: script.credential, void: script.credential };
    expect(codes(market({ attestor: null, resolver: per }))).toEqual(["resolver-unknown"]);
  });

  it("accept this build's DAO and the markets its stage record names", () => {
    const per: Resolver = {
      type: "PerOutcome",
      yes: { type: "Script", hash: "01".repeat(28) },
      no: { type: "Script", hash: "02".repeat(28) },
      void: { type: "Script", hash: "03".repeat(28) },
    };
    const dao = { effects: { yes: "01".repeat(28), no: "02".repeat(28), void: "03".repeat(28) }, version: "current" as const, polls: [] };
    expect(codes(market({ attestor: null, resolver: per, dao }))).toEqual([]);
    expect(codes(market({ attestor: null, resolver: KEY, staged: true }))).toEqual([]);
  });

  it("flag a resolution timeout implausibly far away", () => {
    // Cutoff in 2099 (the market that topped the list for ever), resolved by an unknown key.
    const pinned = market({ attestor: null, resolver: KEY, cutoff: Date.UTC(2099, 0, 1) });
    expect(codes(pinned).sort()).toEqual(["resolver-key", "timeout-far"]);
    // Within the year, but more than a month after trading closes.
    const cutoff = NOW + 2 * H;
    const late = marketWarnings(market({ cutoff, resolutionTimeout: cutoff + 90 * DAY }), NOW);
    expect(late.map((x) => x.code)).toEqual(["timeout-far"]);
    expect(late[0]!.text).toMatch(/90 days after trading closes/);
  });

  it("tell a question nobody can reproduce from one that could not be read", () => {
    const unknown = marketWarnings(market({ question: null }), NOW);
    expect(unknown.map((x) => [x.code, x.level])).toEqual([["question-unknown", "serious"]]);
    const unread = marketWarnings(market({ question: null, questionError: "upstream trouble (HTTP 500)" }), NOW);
    expect(unread.map((x) => [x.code, x.level])).toEqual([["question-unread", "caution"]]);
    expect(unread[0]!.text).toMatch(/could not be read just now: upstream trouble \(HTTP 500\)\. The checks/);
    // A message that ends in a full stop is not doubled.
    const dot = marketWarnings(market({ question: null, questionError: "Check your connection." }), NOW);
    expect(dot[0]!.text).toMatch(/Check your connection\. The checks/);
  });

  it("put serious warnings ahead of cautions", () => {
    const m = market({ attestor: null, resolver: KEY, cutoff: NOW + 2 * H, observeAt: NOW + 3 * H, resolutionTimeout: NOW + 5 * DAY });
    expect(marketWarnings(m, NOW).map((x) => x.level)).toEqual(["serious", "caution"]);
  });
});

describe("market list order", () => {
  const at = (id: string, d: Partial<MarketDatum>) => {
    const m = market(d);
    m.datum.marketId = id;
    return m;
  };

  it("sorts by phase, then by cutoff (latest at the top), ignoring cutoffs more than a year away", () => {
    const list = [
      at("final", { cutoff: NOW - 3 * H, resolveAfter: NOW - 3 * H, resolutionTimeout: NOW + H, status: { type: "Decided", outcome: "Yes" } }),
      at("pinned", { cutoff: NOW + YEAR_MS + DAY, resolutionTimeout: NOW + YEAR_MS + 2 * DAY }),
      at("soon", { cutoff: NOW + H }),
      at("later", { cutoff: NOW + 5 * DAY }),
      at("closed", { cutoff: NOW - H, resolutionTimeout: NOW + H }),
      at("expired", { cutoff: NOW - 40 * DAY, resolutionTimeout: NOW - 39 * DAY, claimDeadline: NOW - DAY }),
    ];
    expect(sortMarkets(list, NOW).map((m) => m.datum.marketId)).toEqual(["later", "soon", "pinned", "closed", "final", "expired"]);
  });
});
