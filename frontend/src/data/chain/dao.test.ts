// The DAO record (deployments/<network>.dao.json) and DAO-market recognition.

import type { UTxO } from "@meshsdk/core";
import {
  blueprintCode,
  daoResolver,
  type DaoParams,
  daoScripts,
  type DaoSettingsUtxo,
  isDaoMarket,
  type MarketDatum,
  type MarketUtxo,
  pollsForMarket,
  type PollUtxo,
  type PositionUtxo,
  type VerdictContext,
} from "verdict-off-chain";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  checkDaoRecord,
  daoEffectsOf,
  DaoResolvers,
  daoInfoOf,
  effectsIfDao,
  type LoadedDao,
  loadDao,
  mayBeDaoResolver,
  parseDaoRecord,
  pollsWithEffects,
} from "./dao";

const h28 = (c: string) => c.repeat(56);
const h32 = (c: string) => c.repeat(64);

const PARAMS: DaoParams = {
  networkId: 0,
  stakeToken: { policy: h28("c"), name: "56474f56" },
  settingsSeed: { txHash: h32("d"), outputIndex: 1 },
  settingsAuth: { kind: "script", hash: h28("a") },
  applyDelay: 300_000,
};

/** A record exactly as the CLI's dao-deploy writes it, for `PARAMS`. */
function record(params: DaoParams = PARAMS) {
  const dao = daoScripts(params);
  return {
    network: "preprod",
    params,
    govKeyHash: h28("7"),
    rules: {
      thresholds: { create: "1", cosign: "1", accept: "1", vote: "1", execute: "150" },
      timings: { draftLength: 120_000, votingLength: 360_000, tallyLength: 360_000 },
    },
    hashes: { settings: dao.settings.hash, stake: dao.stake.hash, proposal: dao.proposal.hash, vote: dao.vote.hash },
    addresses: {
      settings: dao.settings.address,
      stake: dao.stake.address,
      proposal: dao.proposal.address,
      vote: dao.vote.address,
    },
    settingsNftUnit: dao.settings.nftUnit,
    stakeUnit: params.stakeToken.policy + params.stakeToken.name,
    txs: { launch: h32("e") },
  };
}

/** One hex digit changed. */
const flip = (h: string) => (h[0] === "0" ? "1" : "0") + h.slice(1);

let REC: ReturnType<typeof record>;

beforeAll(() => {
  REC = record();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("DAO record", () => {
  it("accepts a record whose parameters rebuild to the scripts it names", () => {
    const c = checkDaoRecord(REC, "preprod");
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(c.dao.scripts.proposal.hash).toBe(REC.hashes.proposal);
    expect(c.dao.record.rules.thresholds.execute).toBe(150n);
    expect(c.dao.record.rules.timings.votingLength).toBe(360_000);
    expect(c.dao.record.launchTx).toBe(h32("e"));
  });

  it("treats a missing or malformed record as no DAO", () => {
    for (const raw of [undefined, null, {}, "dao", [], { ...REC, params: undefined }, { ...REC, hashes: {} }]) {
      expect(checkDaoRecord(raw, "preprod").ok).toBe(false);
    }
    expect(parseDaoRecord(undefined, "preprod")).toEqual({ ok: false, reason: "no DAO record" });
    expect(parseDaoRecord({ ...REC, rules: { thresholds: { execute: "lots" }, timings: {} } }, "preprod").ok).toBe(false);
    expect(parseDaoRecord({ ...REC, params: { ...REC.params, settingsAuth: { kind: "key", hash: "zz" } } }, "preprod").ok).toBe(false);
  });

  it("ignores a record for another network", () => {
    expect(checkDaoRecord(REC, "preview")).toMatchObject({ ok: false, reason: /for preprod, not preview/ });
    expect(checkDaoRecord({ ...REC, network: "mainnet" }, "mainnet").ok).toBe(false); // networkId 0
  });

  it("ignores a record whose hashes, addresses or units do not match its parameters", () => {
    expect(checkDaoRecord({ ...REC, hashes: { ...REC.hashes, proposal: flip(REC.hashes.proposal) } }, "preprod")).toMatchObject({
      ok: false,
      reason: "the proposal script does not match its recorded hash",
    });
    expect(checkDaoRecord({ ...REC, addresses: { ...REC.addresses, vote: REC.addresses.stake } }, "preprod")).toMatchObject({
      ok: false,
      reason: "the vote script does not match its recorded address",
    });
    // Different parameters, same recorded hashes: the settings seed is part of every hash.
    const moved = { ...REC, params: { ...REC.params, settingsSeed: { txHash: h32("f"), outputIndex: 1 } } };
    expect(checkDaoRecord(moved, "preprod")).toMatchObject({ ok: false, reason: /settings script does not match/ });
    expect(checkDaoRecord({ ...REC, stakeUnit: h28("c") + "00" }, "preprod")).toMatchObject({ ok: false, reason: /stake unit/ });
    expect(checkDaoRecord({ ...REC, settingsNftUnit: flip(REC.settingsNftUnit) }, "preprod")).toMatchObject({ ok: false });
  });

  it("loads quietly when there is no file and reports an unusable one", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    expect(loadDao(undefined, "preprod")).toBeNull();
    expect(info).not.toHaveBeenCalled();
    expect(loadDao({ ...REC, hashes: { ...REC.hashes, stake: flip(REC.hashes.stake) } }, "preprod")).toBeNull();
    expect(info).toHaveBeenCalledWith(expect.stringMatching(/ignoring deployments\/preprod\.dao\.json: the stake script/));
    expect(loadDao(REC, "preprod")?.scripts.vote.hash).toBe(REC.hashes.vote);
  });

  // The record the repository ships for preprod, when there is one, must be usable by this build.
  const shipped = import.meta.glob<unknown>("../../../../deployments/preprod.dao.json", { eager: true, import: "default" });
  const preprod = shipped["../../../../deployments/preprod.dao.json"];
  it.skipIf(preprod === undefined)("accepts the repository's preprod DAO record", () => {
    const c = checkDaoRecord(preprod, "preprod");
    expect(c.ok ? "ok" : c.reason).toBe("ok");
  });
});

// ------------------------------------------------------------------ recognition

const key = (hash: string) => ({ kind: "key" as const, hash });
const script = (hash: string) => ({ kind: "script" as const, hash });
const FX = { yes: h28("1"), no: h28("2"), void: h28("3") };
const WANT = { kind: "perOutcome" as const, yes: script(FX.yes), no: script(FX.no), void: script(FX.void) };

function poll(id: string, results: string[]): PollUtxo {
  return {
    utxo: { input: { txHash: h32("9"), outputIndex: 0 }, output: { address: "addr_test1x", amount: [] } } as UTxO,
    id,
    datum: {
      thresholds: { create: 1n, cosign: 1n, accept: 1n, vote: 1n, execute: 150n },
      timingConfig: { draftLength: 60_000, votingLength: 60_000, tallyLength: 60_000 },
      startTime: 0,
      status: { kind: "Voting" },
      results,
    },
  };
}

describe("DAO market recognition", () => {
  it("recognises exactly the DAO's resolver for the market", () => {
    expect(effectsIfDao(WANT, WANT)).toEqual(FX);
    expect(effectsIfDao({ ...WANT, void: script(h28("4")) }, WANT)).toBeNull();
    expect(effectsIfDao({ ...WANT, yes: key(FX.yes) }, WANT)).toBeNull(); // a key, not the script
    expect(effectsIfDao({ kind: "single", credential: script(FX.yes) }, WANT)).toBeNull();
    expect(effectsIfDao(WANT, null)).toBeNull();
  });

  it("only applies scripts for resolvers made of three script credentials", () => {
    expect(mayBeDaoResolver(WANT)).toBe(true);
    expect(mayBeDaoResolver({ ...WANT, no: key(FX.no) })).toBe(false);
    expect(mayBeDaoResolver({ kind: "single", credential: script(FX.yes) })).toBe(false);
  });

  it("matches polls whose options are the market's effects, in Yes, No, Void order", () => {
    const polls = [
      poll("a1", [FX.yes, FX.no, FX.void]),
      poll("a2", [FX.no, FX.yes, FX.void]), // same hashes, other order: another poll
      poll("a3", [FX.yes, FX.no]),
      poll("a4", [FX.yes, FX.no, FX.void, h28("4")]),
      poll("a5", [FX.yes, FX.no, FX.void]),
    ];
    expect(pollsWithEffects(FX, polls).map((p) => p.id)).toEqual(["a1", "a5"]);
    expect(pollsWithEffects(FX, [])).toEqual([]);
  });

  const hasBlueprint = (() => {
    try {
      return blueprintCode("resolve_effect.resolve_effect").length > 0;
    } catch {
      return false;
    }
  })();

  it.skipIf(!hasBlueprint)("agrees with the SDK's isDaoMarket and pollsForMarket", () => {
    const dao = daoScripts(PARAMS);
    const outcome = h28("5");
    const id = h32("a");
    const resolvers = new DaoResolvers(dao.proposal.hash, outcome);
    const want = resolvers.of(id)!;
    expect(want).toEqual(daoResolver(dao.proposal.hash, outcome, id));
    expect(resolvers.of(id.toUpperCase())).toBe(want); // cached by id

    const ctx = { scripts: { outcome: { hash: outcome } } } as unknown as VerdictContext;
    const market = (resolver: MarketDatum["resolver"]) =>
      ({ utxo: {} as UTxO, datum: { marketId: id, resolver } as MarketDatum }) as MarketUtxo;
    const fx = effectsIfDao(want, want)!;
    expect(isDaoMarket(ctx, dao, market(want))).toBe(true);
    expect(effectsIfDao(daoResolver(dao.proposal.hash, outcome, h32("b")), want)).toBeNull(); // another market's effects
    expect(isDaoMarket(ctx, dao, market(daoResolver(dao.proposal.hash, outcome, h32("b"))))).toBe(false);

    const polls = [poll("b1", [fx.yes, fx.no, fx.void]), poll("b2", [fx.void, fx.no, fx.yes]), poll("b3", [FX.yes, FX.no, FX.void])];
    expect(pollsWithEffects(fx, polls)).toEqual(pollsForMarket(ctx, dao, id, polls));
    expect(pollsWithEffects(fx, polls).map((p) => p.id)).toEqual(["b1"]);
  });

  it.skipIf(!hasBlueprint)("recognises a market that names the original (v1) effects build, preferring the current build", () => {
    const dao = daoScripts(PARAMS);
    const outcome = h28("5");
    const id = h32("a");
    const resolvers = new DaoResolvers(dao.proposal.hash, outcome);
    const current = daoResolver(dao.proposal.hash, outcome, id);
    const v1 = daoResolver(dao.proposal.hash, outcome, id, "v1");
    expect(resolvers.of(id, "v1")).toEqual(v1);
    expect(daoEffectsOf(current, resolvers, id)).toEqual({ effects: effectsIfDao(current, current), version: "current" });
    expect(daoEffectsOf(v1, resolvers, id)).toEqual({ effects: effectsIfDao(v1, v1), version: "v1" });
    expect(daoEffectsOf(daoResolver(dao.proposal.hash, outcome, h32("b"), "v1"), resolvers, id)).toBeNull();
    expect(daoEffectsOf({ kind: "single", credential: script(FX.yes) }, resolvers, id)).toBeNull();
  });

  it("recognises nothing when the effects cannot be built, and says so once", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const r = new DaoResolvers(h28("4"), h28("5"), () => {
      throw new Error("No blueprint was bundled.");
    });
    expect(r.of(h32("a"))).toBeNull();
    expect(r.of(h32("b"))).toBeNull();
    expect(info).toHaveBeenCalledTimes(1);
  });
});

// ------------------------------------------------------------------ the DAO for display

describe("DAO info", () => {
  const loaded = (): LoadedDao => {
    const c = checkDaoRecord(REC, "preprod");
    if (!c.ok) throw new Error(c.reason);
    return c.dao;
  };
  const settings = (d: LoadedDao, execute: bigint, own = true): DaoSettingsUtxo => ({
    utxo: { input: { txHash: h32("8"), outputIndex: 2 }, output: { address: d.scripts.settings.address, amount: [] } } as UTxO,
    settings: {
      thresholds: { create: 2n, cosign: 2n, accept: 2n, vote: 2n, execute },
      timings: { draftLength: 1, votingLength: 2, tallyLength: 3 },
      stakeValidator: d.scripts.stake.hash,
      proposalValidator: own ? d.scripts.proposal.hash : h28("0"),
      voteValidator: d.scripts.vote.hash,
    },
  });
  const position = (stake: bigint) => ({ stake }) as PositionUtxo;

  it("reads the rules from the DAO's Settings UTxO, and the stake from its positions", () => {
    const d = loaded();
    const info = daoInfoOf(d, settings(d, 200n), [position(100n), position(50n)], "deployments/preprod.dao.json");
    expect(info.rulesSource).toBe("chain");
    expect(info.thresholds.execute).toBe(200n);
    expect(info.timings).toEqual({ draftLength: 1, votingLength: 2, tallyLength: 3 });
    expect(info.settingsRef).toEqual({ txHash: h32("8"), outputIndex: 2 });
    expect(info.staked).toEqual({ positions: 2, total: 150n });
    expect(info.stakeToken).toEqual({ policy: h28("c"), name: "56474f56", unit: h28("c") + "56474f56", label: "VGOV" });
    expect(info.validators.map((v) => [v.key, v.hash])).toEqual([
      ["settings", REC.hashes.settings],
      ["stake", REC.hashes.stake],
      ["proposal", REC.hashes.proposal],
      ["vote", REC.hashes.vote],
    ]);
    expect(info.settingsAuth).toEqual({ type: "Script", hash: h28("a") });
    expect(info.launchTx).toBe(h32("e"));
  });

  it("falls back to the record's rules when the Settings UTxO is missing or names other validators", () => {
    const d = loaded();
    for (const s of [null, settings(d, 999n, false)]) {
      const info = daoInfoOf(d, s, null, "deployments/preprod.dao.json");
      expect(info.rulesSource).toBe("record");
      expect(info.thresholds.execute).toBe(150n);
      expect(info.settingsRef).toBeNull();
      expect(info.staked).toBeNull();
    }
  });
});
