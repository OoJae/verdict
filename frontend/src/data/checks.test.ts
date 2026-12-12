import { adaUsdQuestion, comboFormula, derivedQuestion, givenFormula } from "verdict-off-chain";
import { describe, expect, it } from "vitest";
import { challengeStated, isUnverified, marketWarnings, sortMarkets, YEAR_MS } from "./checks";
import type { AttestorInfo, DerivedLeg, KeeperInfo, Market, MarketDatum, MarketDerived, MarketDispute, Resolver, Status } from "./types";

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
      Pick<Market, "staged" | "questionError" | "dao" | "derived">
    > = {},
): Market {
  const { observeAt, question, attestor, staged, questionError, dao, derived, ...over } = o;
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
    derived,
  };
}

const codes = (m: Market) => marketWarnings(m, NOW).map((w) => w.code);

describe("market checks", () => {
  it("pass a market opened the way this app opens them", () => {
    const m = market();
    expect(marketWarnings(m, NOW)).toEqual([]);
    expect(isUnverified({ warnings: marketWarnings(m, NOW) })).toBe(false);
  });

  it("caution when the question's challenge sentence disagrees with the guardian the market recorded", () => {
    const dispute = { info: { hash: "22".repeat(28) }, bond: null, standFrom: null } as unknown as MarketDispute;
    const at = NOW + 2 * H;
    const veto = adaUsdQuestion("0.45", at, "veto");
    const open = adaUsdQuestion("0.45", at, "dispute");
    expect(challengeStated(veto, "0.45", at)).toBe("veto");
    expect(challengeStated(open, "0.45", at)).toBe("dispute");
    // The older template on a market whose guardian is the dispute script, as market 4931902d was opened.
    const w = marketWarnings({ ...market({ question: veto }), dispute }, NOW);
    expect(w.map((x) => x.code)).toEqual(["challenge-text"]);
    expect(w[0]!.level).toBe("caution");
    expect(isUnverified({ warnings: w })).toBe(false);
    // The matching pairs pass, and so does a market whose guardian was not looked up (undefined, not null).
    expect(codes({ ...market({ question: open }), dispute })).toEqual([]);
    expect(codes({ ...market({ question: veto }), dispute: null })).toEqual([]);
    expect(codes(market({ question: open }))).toEqual([]);
    // The newer template under a guardian that is not the dispute script.
    expect(codes({ ...market({ question: open }), dispute: null })).toEqual(["challenge-text"]);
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

  it("accept the hosted keeper on an ADA/USD question it reads, and flag one it cannot read", () => {
    const keeper: KeeperInfo = {
      keyHash: "06".repeat(28),
      hash: "f4".repeat(28),
      rewardAddress: "stake_test1keeper",
      runs: "https://github.com/OoJae/verdict/actions/workflows/keeper.yml",
      recorded: true,
      source: "deployments/preprod.keeper.json",
    };
    const resolver: Resolver = { type: "Single", credential: { type: "Script", hash: keeper.hash } };
    const keeperMarket = (o: Partial<Market> = {}) => ({ ...market({ attestor: null, resolver }), keeper, ...o });
    // Opened by `market-create --resolver keeper`: observed at the cutoff.
    expect(marketWarnings(keeperMarket(), NOW)).toEqual([]);
    // A question that is not an ADA/USD threshold: the keeper never proposes, so the market is a trap.
    const other = keeperMarket({ question: { title: "Will it rain in Lisbon on Friday?", description: "", sources: [], voidRule: "" } });
    const w = marketWarnings(other, NOW);
    expect(w.map((x) => x.code)).toEqual(["keeper-terms"]);
    expect(w[0]!.tag).toBe("Keeper cannot read");
    expect(isUnverified({ warnings: w })).toBe(true);
    // The keeper's other refusals are the checks every market gets: observed before trading closes.
    expect(marketWarnings({ ...market({ attestor: null, resolver, observeAt: NOW + H }), keeper }, NOW).map((x) => x.code)).toEqual(["observe-before-cutoff"]);
    // A market that only claims the keeper (the client found no recorded credential): unknown resolver.
    expect(codes(market({ attestor: null, resolver }))).toEqual(["resolver-unknown"]);
  });

  it("accept, in practice mode, a market one of the session's wallets resolves", () => {
    expect(codes({ ...market({ attestor: null, resolver: KEY }), practiceResolver: true })).toEqual([]);
  });

  it("know a market resolved by other markets, and flag one that trades after a leg closes or names a leg not found", () => {
    const [A, B] = ["a1".repeat(32), "b2".repeat(32)];
    const hash = "dd".repeat(28);
    const resolver: Resolver = { type: "Single", credential: { type: "Script", hash } };
    const cutoff = NOW + 2 * H;
    const leg = (marketId: string, legCutoff: number): DerivedLeg => ({ marketId, cutoff: legCutoff, resolutionTimeout: legCutoff + H, status: { type: "Open" }, title: null });
    const f = comboFormula([{ marketId: A, side: "Yes" }, { marketId: B, side: "Yes" }]);
    const derived = (legs: DerivedLeg[] | null): MarketDerived => ({ formula: f, hash, legs });
    const at = (legs: DerivedLeg[] | null, over: Partial<MarketDatum> = {}) =>
      market({ attestor: null, resolver, cutoff, question: derivedQuestion(f, [], hash), derived: derived(legs), ...over });
    // Its formula's instance is its resolver: no "Unknown resolver". Closing with the earliest leg is the rule.
    expect(codes(at([leg(A, cutoff), leg(B, cutoff + H)]))).toEqual([]);
    expect(codes(at([leg(A, cutoff + H), leg(B, cutoff + 2 * H)]))).toEqual([]);
    // The legs could not be read: the resolver is still known.
    expect(codes(at(null))).toEqual([]);
    // Trading after a leg closes: its answer can be known while this market trades.
    const late = marketWarnings(at([leg(A, cutoff - MIN), leg(B, cutoff + H)]), NOW);
    expect(late.map((w) => [w.code, w.level])).toEqual([["derived-leg-closes-first", "serious"]]);
    expect(late[0]!.text).toMatch(new RegExp(`after market ${A.slice(0, 10)}…, one of the markets it is resolved by, closes at 2026-12-12 13:59 UTC`));
    // A leg not among this deployment's markets, while the market is open.
    const missing = marketWarnings(at([leg(A, cutoff)]), NOW);
    expect(missing.map((w) => [w.code, w.level])).toEqual([["derived-leg-missing", "serious"]]);
    expect(missing[0]!.text).toMatch(new RegExp(`One of the markets it is resolved by \\(${B.slice(0, 10)}…\\) is not among`));
    expect(marketWarnings(at([]), NOW).find((w) => w.code === "derived-leg-missing")!.text).toMatch(/2 of the markets .* are not among .* or were retired/);
    // Once proposed, a missing leg no longer matters.
    expect(codes(at([leg(A, cutoff)], { status: { type: "Proposed", outcome: "No", finalizeAfter: cutoff + H } }))).toEqual([]);
    // A conditional is known the same way.
    const g = givenFormula(A, B);
    expect(codes(market({ attestor: null, resolver, cutoff, question: derivedQuestion(g, [], hash), derived: { formula: g, hash, legs: [leg(A, cutoff), leg(B, cutoff)] } }))).toEqual([]);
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
