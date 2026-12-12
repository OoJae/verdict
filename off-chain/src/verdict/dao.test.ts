// DAO-resolved markets (L2) on the Mesh TxEmulator: a ContractsLibrary DAO
// (its stake, proposal and vote validators, precompiled in
// @contracts-library/meshjs) resolves a Verdict market through
// resolve_effect. The full path is: stake, open a poll on the market, vote,
// end voting, tally, then end the poll and propose its winner in one
// transaction. The must-reject cases show that only the poll's winner, on
// its own market, can be proposed. The readers list each poll and position
// once, also when the address read lags the read by payment credential.

import { writeAttackReport } from "./attacks.testkit.js";
import {
  guard,
  type IFetcher,
  mConStr0,
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
  serializePlutusScript,
  type TxPart,
  type UTxO,
  withdrawal,
} from "@meshsdk/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  atStakeVariant,
  closePollParts,
  createDaoMarketParts,
  createPollParts,
  acceptPollParts,
  daoScripts,
  type DaoScripts,
  endVotingParts,
  GOV_NAME,
  govTokenScript,
  isDaoMarket,
  launchDaoParts,
  listPolls,
  listPositions,
  listVotes,
  openPositionParts,
  pollCreationParts,
  pollPhase,
  pollsForMarket,
  pollTimes,
  pollWinner,
  type PollUtxo,
  pruneLocksParts,
  readDaoSettings,
  resolveByPollParts,
  tallyPollParts,
  votePollParts,
} from "./dao.js";
import { type Key, setupWorld, type World } from "./emulator.testkit.js";
import { flat } from "./mutate.testkit.js";
import { type Action, marketTimeline, proposeResolutionParts, redeemParts } from "./parts.js";
import { phaseOf } from "./readers.js";
import {
  faucet,
  market,
  mintSets,
  pools,
  positions,
  questionHash,
  TTL,
  tusdOf,
  UNIT,
  walletUtxos,
} from "./scenario.testkit.js";
import { daoEffects } from "./scripts.js";
import type { Outcome } from "./types.js";

const RULES = {
  thresholds: { create: 1n, cosign: 1n, accept: 1n, vote: 1n, execute: 150n },
  timings: { draftLength: 60_000, votingLength: 120_000, tallyLength: 120_000 },
};

type DaoWorld = World & { dao: DaoScripts; voters: Key[]; proposer: Key };

let base: DaoWorld;

/** Deploy Verdict, then the DAO (key-governed Settings), then stake 100 VGOV each for the proposer and three voters. */
async function setupDao(): Promise<DaoWorld> {
  const w = await setupWorld();
  const gov = govTokenScript(w.deployer.pkh);
  const seed = walletUtxos(w, w.deployer)[0]!;
  const dao = daoScripts({
    networkId: 0,
    stakeToken: { policy: gov.policy, name: GOV_NAME },
    settingsSeed: seed.input,
    settingsAuth: { kind: "key", hash: w.deployer.pkh },
    applyDelay: 60_000,
  });
  await w.send(w.deployer, launchDaoParts(dao, { seed, rules: RULES, auth: [guard.pubKey({ keyHash: w.deployer.pkh })] }));

  const proposer = w.creator;
  const voters = w.traders.slice(0, 3);
  for (const who of [proposer, ...voters]) {
    const a = openPositionParts(dao, {
      seed: walletUtxos(w, who)[0]!,
      owner: who.pkh,
      amount: 100n,
      mintWith: gov.script,
    });
    await w.send(who, a, [who, w.deployer]);
  }
  return Object.assign(w, { dao, voters, proposer });
}

async function fork(): Promise<DaoWorld> {
  const w = await base.fork();
  return Object.assign(w, { dao: base.dao, voters: base.voters, proposer: base.proposer });
}

/** A DAO-resolved market, trading for 2 minutes (or `tradingMs`), with a 30-minute resolution window; trader 0 holds 4 sets. */
async function daoMarket(w: DaoWorld, opts: { tradingMs?: number } = {}) {
  const settings = await w.config();
  const now = w.now();
  const action = createDaoMarketParts(w.ctx, w.dao, {
    seed: walletUtxos(w, w.creator).find((u) => u.output.amount.length === 1)!,
    settings,
    terms: {
      questionHash: questionHash(`dao-${now}`),
      collateral: w.tusd,
      unit: UNIT,
      ...marketTimeline(settings.datum.current, now, { ttlMs: TTL, tradingMs: opts.tradingMs ?? 120_000, resolutionMs: 30 * 60_000 }),
      resolver: { kind: "single", credential: { kind: "key", hash: w.resolver.pkh } }, // replaced by the DAO's effects
      creator: w.creator.address,
    },
    now,
    ttlMs: TTL,
  });
  await w.send(w.creator, action);
  const trader = w.resolver; // unused as a resolver here: DAO markets need none
  await faucet(w, trader, 1_000_000_000n);
  await mintSets(w, trader, action.marketId, 4n);
  return { marketId: action.marketId, trader };
}

async function poll(w: DaoWorld, marketId: string): Promise<PollUtxo> {
  const ps = pollsForMarket(w.ctx, w.dao, marketId, await listPolls(w.em, w.dao));
  expect(ps).toHaveLength(1);
  return ps[0]!;
}

async function position(w: DaoWorld, who: Key) {
  const ps = await listPositions(w.em, w.dao, who.pkh);
  expect(ps).toHaveLength(1);
  return ps[0]!;
}

/** Open a poll after the cutoff, accept it, cast `ballots`, end voting and tally: the poll is ready to end. */
async function runPoll(w: DaoWorld, marketId: string, ballots: Outcome[]): Promise<PollUtxo> {
  const m = await market(w, marketId);
  w.advanceTo(m.datum.resolveAfter);
  const settings = (await readDaoSettings(w.em, w.dao))!;
  const create = createPollParts(w.ctx, w.dao, {
    marketId,
    resolveAfter: m.datum.resolveAfter,
    position: await position(w, w.proposer),
    settings,
    now: w.now(),
    startInMs: 30_000,
  });
  await w.send(w.proposer, create);
  let p = await poll(w, marketId);
  expect(p.id).toBe(create.pollId);
  expect(pollPhase(p.datum, w.now())).toBe("Draft");

  await w.send(w.deployer, acceptPollParts(w.ctx, w.dao, { poll: p, now: w.now() }));
  p = await poll(w, marketId);
  expect(pollPhase(p.datum, w.now())).toBe("Voting");

  for (const [i, option] of ballots.entries()) {
    const voter = w.voters[i]!;
    await w.send(
      voter,
      votePollParts(w.ctx, w.dao, { poll: p, position: await position(w, voter), option, settings, now: w.now() }),
    );
  }
  const times = pollTimes(p.datum);
  w.advanceTo(times.votingEnd + 1000);
  await w.send(w.deployer, endVotingParts(w.ctx, w.dao, { poll: p, now: w.now() }));
  p = await poll(w, marketId);
  const votes = await listVotes(w.em, w.dao, p.id);
  expect(votes).toHaveLength(ballots.length);
  await w.send(w.deployer, tallyPollParts(w.ctx, w.dao, { poll: p, votes, settings, now: w.now() }));
  w.advanceTo(times.tallyEnd + 1000);
  p = await poll(w, marketId);
  expect(pollPhase(p.datum, w.now())).toBe("Ended");
  return p;
}

/**
 * Open a poll with any `results` now, with no market checks, then accept it,
 * cast `ballots` (by option index: Yes = 0, No = 1, Void = 2), end voting and
 * tally: the poll is ready to end. For the polls a market's effects refuse.
 */
async function heldPoll(w: DaoWorld, results: string[], ballots: Outcome[]): Promise<PollUtxo> {
  const settings = (await readDaoSettings(w.em, w.dao))!;
  const create = pollCreationParts(w.ctx, w.dao, {
    results,
    position: await position(w, w.proposer),
    settings,
    now: w.now(),
    startInMs: 30_000,
  });
  await w.send(w.proposer, create);
  const byId = async () => (await listPolls(w.em, w.dao)).find((x) => x.id === create.pollId)!;
  await w.send(w.deployer, acceptPollParts(w.ctx, w.dao, { poll: await byId(), now: w.now() }));
  let p = await byId();
  for (const [i, option] of ballots.entries()) {
    const voter = w.voters[i]!;
    await w.send(voter, votePollParts(w.ctx, w.dao, { poll: p, position: await position(w, voter), option, settings, now: w.now() }));
  }
  const times = pollTimes(p.datum);
  w.advanceTo(times.votingEnd + 1000);
  await w.send(w.deployer, endVotingParts(w.ctx, w.dao, { poll: p, now: w.now() }));
  p = await byId();
  await w.send(w.deployer, tallyPollParts(w.ctx, w.dao, { poll: p, votes: await listVotes(w.em, w.dao, p.id), settings, now: w.now() }));
  w.advanceTo(times.tallyEnd + 1000);
  return byId();
}

beforeAll(async () => {
  base = await setupDao();
}, 120_000);

describe("DAO-resolved markets on the TxEmulator (L2)", () => {
  it("the DAO's Settings and stake positions are live", async () => {
    const w = await fork();
    const s = await readDaoSettings(w.em, w.dao);
    expect(s?.settings.thresholds).toEqual(RULES.thresholds);
    expect(s?.settings.proposalValidator).toBe(w.dao.proposal.hash);
    for (const who of [w.proposer, ...w.voters]) expect((await position(w, who)).stake).toBe(100n);
  });

  it("a poll decides the market: end + propose in one transaction, then the winners redeem", async () => {
    const w = await fork();
    const { marketId, trader } = await daoMarket(w);
    const m0 = await market(w, marketId);
    expect(isDaoMarket(w.ctx, w.dao, m0)).toBe(true);

    const p = await runPoll(w, marketId, ["Yes", "Yes", "No"]);
    expect(p.datum.status).toEqual({ kind: "Tally", votes: [200n, 100n, 0n] });
    expect(pollWinner(p.datum)).toEqual({ index: 0, outcome: "Yes", votes: 200n });

    const r = resolveByPollParts(w.ctx, w.dao, { market: await market(w, marketId), poll: p, now: w.now(), ttlMs: TTL });
    expect(r.outcome).toBe("Yes");
    // Nobody signs for the market: the winning effect's withdraw-0 authorizes it.
    const built = await w.send(w.deployer, r);
    // Proposal (5.9 KB) and effect (2.4 KB) inline, outcome by reference.
    expect(built.tx.length / 2).toBeLessThan(16_384);
    const m = await market(w, marketId);
    expect(m.datum.status).toEqual({ kind: "Proposed", outcome: "Yes", finalizeAfter: r.finalizeAfter });
    expect(await listPolls(w.em, w.dao)).toHaveLength(0); // the proposal NFT was burned

    // The usual safety net still applies; after the window the market is final.
    w.advanceTo(r.finalizeAfter + 1000);
    const fin = await market(w, marketId);
    expect(phaseOf(fin.datum, w.now())).toBe("Final");
    const before = tusdOf(w, trader);
    await w.send(trader, redeemParts(w.ctx, { market: fin, pools: await pools(w, marketId), yes: 4n, no: 4n, now: w.now(), ttlMs: TTL }));
    expect(tusdOf(w, trader) - before).toBe(4n * UNIT);
    expect(positions(w, trader, marketId)).toEqual({ yes: 0n, no: 0n });
  });

  it("only the poll's winner can be proposed", async () => {
    const w = await fork();
    const { marketId } = await daoMarket(w);
    const p = await runPoll(w, marketId, ["Yes", "Yes", "No"]);
    const m = await market(w, marketId);
    const fx = daoEffects(w.dao.proposal.hash, w.scripts.outcome.hash, marketId);
    const [propose, end] = resolveByPollParts(w.ctx, w.dao, { market: m, poll: p, now: w.now(), ttlMs: TTL });

    // The poll ends with YES, but the market is proposed NO: RE2a (the YES
    // effect) and PR3 (the market wants the NO effect) both fail.
    const proposeNo = proposeResolutionParts(w.ctx, { market: m, outcome: "No", auth: { kind: "parts", parts: [] }, now: w.now(), ttlMs: TTL });
    const f1 = await w.reject(w.deployer, [proposeNo, end!], "RE2a, PR3: the poll ends with Yes but the market is proposed No");
    expect(f1.map((f) => f.tag)).toContain("SPEND");

    // Declaring NO the winner, with the NO effect running and the market
    // proposed NO, contradicts the tally: the DAO's proposal validator refuses.
    const fakeEnd = resolveByPollParts(w.ctx, w.dao, {
      market: m,
      poll: { ...p, datum: { ...p.datum, status: { kind: "Tally", votes: [0n, 300n, 0n] } } },
      now: w.now(),
      ttlMs: TTL,
    });
    expect(fakeEnd.outcome).toBe("No");
    const f2 = await w.reject(w.deployer, fakeEnd, "RE1: No declared the winner against a Yes tally (the DAO's proposal validator refuses it)");
    expect(f2.map((f) => f.tag)).toContain("SPEND");

    // The YES effect without the poll ending: RE1 fails.
    const alone = {
      window: {},
      parts: [withdrawal.plutus({ script: fx.Yes.script, redeemer: { data: mConStr0([]) }, amount: 0n, label: "effect:Yes" })],
    };
    const f3 = await w.reject(w.deployer, [propose, alone], "RE1: the Yes effect run without its poll ending");
    expect(f3.map((f) => f.tag)).toContain("REWARD");

    // The honest transaction still goes through.
    await w.send(w.deployer, [propose, end!]);
    expect((await market(w, marketId)).datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });
  });

  it("another market's poll cannot resolve this market", async () => {
    const w = await fork();
    const a = await daoMarket(w);
    const b = await daoMarket(w);
    const p = await runPoll(w, a.marketId, ["No", "No"]);
    const mb = await market(w, b.marketId);
    expect(() => resolveByPollParts(w.ctx, w.dao, { market: mb, poll: p, now: w.now(), ttlMs: TTL })).toThrow(/not about this market/);
    // Forced through anyway (market B proposed with poll A's winning effect): rejected.
    const [, endA] = resolveByPollParts(w.ctx, w.dao, { market: await market(w, a.marketId), poll: p, now: w.now(), ttlMs: TTL });
    const proposeB = proposeResolutionParts(w.ctx, { market: mb, outcome: "No", auth: { kind: "parts", parts: [] }, now: w.now(), ttlMs: TTL });
    const f = await w.reject(w.deployer, [proposeB, endA!], "RE2a: market B proposed with poll A's winning effect");
    expect(f.length).toBeGreaterThan(0);
  });

  it("the effects refuse a poll held before the event (RE4)", async () => {
    const w = await fork();
    // Fifteen minutes of trading: a whole five-minute poll fits before the event.
    const { marketId } = await daoMarket(w, { tradingMs: 15 * 60_000 });
    const m0 = await market(w, marketId);
    const settings = (await readDaoSettings(w.em, w.dao))!;
    const pos = await position(w, w.proposer);
    // The SDK does not open such a poll.
    expect(() =>
      createPollParts(w.ctx, w.dao, { marketId, resolveAfter: m0.datum.resolveAfter, position: pos, settings, now: w.now() }),
    ).toThrow(
      `: its scheduled draft end (start time plus draft length) must be no earlier than the market's resolve_after, ${new Date(m0.datum.resolveAfter).toISOString()} (RE4)`,
    );

    // Held anyway, with the market's three options: drafted, voted No and
    // tallied before the event, then ended at it to propose No.
    const fx = daoEffects(w.dao.proposal.hash, w.scripts.outcome.hash, marketId);
    const p = await heldPoll(w, [fx.Yes.hash, fx.No.hash, fx.Void.hash], ["No", "No"]);
    expect(pollTimes(p.datum).tallyEnd).toBeLessThan(m0.datum.resolveAfter);
    w.advanceTo(m0.datum.resolveAfter);
    const r = resolveByPollParts(w.ctx, w.dao, { market: await market(w, marketId), poll: p, now: w.now(), ttlMs: TTL });
    expect(r.outcome).toBe("No");
    const f = await w.reject(w.deployer, r, "RE4: a poll voted and tallied before the event proposes No at it");
    expect(f.map((x) => x.tag)).toContain("REWARD");
    expect((await market(w, marketId)).datum.status).toEqual({ kind: "Open" });
  });

  it("the effects refuse a poll that does not list the market's three options (RE4)", async () => {
    const w = await fork();
    const { marketId } = await daoMarket(w);
    const m0 = await market(w, marketId);
    w.advanceTo(m0.datum.resolveAfter);
    const fx = daoEffects(w.dao.proposal.hash, w.scripts.outcome.hash, marketId);
    // A poll whose only option is No: nobody can vote against it. Two
    // ballots (200 VGOV, above the execute threshold of 150) carry it.
    const p = await heldPoll(w, [fx.No.hash], ["Yes", "Yes"]);
    expect(p.datum.status).toEqual({ kind: "Tally", votes: [200n] });
    // The SDK refuses it as not this market's poll...
    const m = await market(w, marketId);
    expect(() => resolveByPollParts(w.ctx, w.dao, { market: m, poll: p, now: w.now(), ttlMs: TTL })).toThrow(/not about this market/);
    // ...so build the transaction from a three-option view of it: the DAO's
    // proposal validator ends the real poll (No really won it), and the No
    // effect refuses to propose.
    const view = { ...p, datum: { ...p.datum, results: [fx.Yes.hash, fx.No.hash, fx.Void.hash], status: { kind: "Tally" as const, votes: [0n, 200n, 0n] } } };
    const r = resolveByPollParts(w.ctx, w.dao, { market: m, poll: view, now: w.now(), ttlMs: TTL });
    expect(r.outcome).toBe("No");
    const f = await w.reject(w.deployer, r, "RE4: a one-option poll, No, proposes No");
    expect(f.map((x) => x.tag)).toContain("REWARD");
    expect((await market(w, marketId)).datum.status).toEqual({ kind: "Open" });
  });

  it("a poll without a winner closes and leaves the market open", async () => {
    const w = await fork();
    const { marketId } = await daoMarket(w);
    // 100 YES vs 100 NO: a tie, so EndProposal declares no winner.
    const p = await runPoll(w, marketId, ["Yes", "No"]);
    expect(pollWinner(p.datum)).toBeNull();
    const open = await market(w, marketId);
    expect(() => resolveByPollParts(w.ctx, w.dao, { market: open, poll: p, now: w.now() })).toThrow(/no winner/);
    await w.send(w.deployer, closePollParts(w.ctx, w.dao, { poll: p, now: w.now() }));
    expect(await listPolls(w.em, w.dao)).toHaveLength(0);
    expect((await market(w, marketId)).datum.status).toEqual({ kind: "Open" });
  });

  it("a poll that ends after the market timed out can still close (RE2b)", async () => {
    const w = await fork();
    const { marketId } = await daoMarket(w);
    const p = await runPoll(w, marketId, ["Yes", "Yes"]);
    const m = await market(w, marketId);
    // Proposing is no longer possible once the resolution window has passed...
    w.advanceTo(m.datum.resolutionTimeout + 2000);
    expect(phaseOf(m.datum, w.now())).toBe("TimedOut");
    // ...but the poll closes with its winner's effect, reading the market.
    await w.send(w.deployer, closePollParts(w.ctx, w.dao, { poll: p, market: m, now: w.now() }));
    expect(await listPolls(w.em, w.dao)).toHaveLength(0);
    expect((await market(w, marketId)).datum.status).toEqual({ kind: "Open" });
  });
});

describe("tallying votes", () => {
  it("refunds a script-owned vote to its script's enterprise address, as it does a key's", () => {
    // The vote validator checks only the refund's payment credential (stake_owner).
    const id = "dd".repeat(32);
    const utxo = (i: number, address: string) => ({
      input: { txHash: String(i).padStart(64, "e"), outputIndex: 0 },
      output: { address, amount: [{ unit: "lovelace", quantity: "3000000" }] },
    });
    const poll = {
      utxo: utxo(0, base.dao.proposal.address),
      id,
      datum: {
        thresholds: RULES.thresholds,
        // In its tally window now.
        timingConfig: { draftLength: 1, votingLength: 1, tallyLength: 3_600_000 },
        startTime: base.now() - 10_000,
        status: { kind: "Tally", votes: [0n, 0n, 0n] },
        results: [],
      },
    } as unknown as PollUtxo;
    const key = "11".repeat(28);
    const script = "22".repeat(28);
    const vote = (i: number, stakeOwner: { kind: "key" | "script"; hash: string }) => ({
      utxo: utxo(i, base.dao.vote.address),
      datum: { stakeOwner, proposal: id, votedOption: 0, stake: 100n },
    });
    const settings = { utxo: utxo(9, base.dao.settings.address), settings: {} } as never;
    const a = tallyPollParts(base.ctx, base.dao, {
      poll,
      votes: [vote(1, { kind: "key", hash: key }), vote(2, { kind: "script", hash: script })],
      settings,
      now: base.now(),
    });
    type Out = { kind?: string; label?: string; output?: { address: string } };
    const refunds = (a.parts as unknown[]).flat(4) as Out[];
    expect(refunds.filter((p) => p?.kind === "output" && p.label?.startsWith("refund-")).map((p) => p.output!.address)).toEqual([
      serializeAddressObj(pubKeyAddress(key), 0),
      serializeAddressObj(scriptAddress(script), 0),
    ]);
  });
});

/** The same action, its one output to `from` sent to `to` (the same script with a stake key attached). */
function movedTo(a: Action, from: string, to: string): Action {
  let n = 0;
  const parts = flat(a).map((p) => {
    const o = p as unknown as { kind: string; output?: { address: string } };
    if (o.kind !== "output" || o.output?.address !== from) return p;
    n++;
    return { ...p, output: { ...o.output, address: to } } as unknown as TxPart;
  });
  expect(n).toBe(1);
  return { ...a, parts };
}

// The library's validators and resolve_effect check only a poll's or a
// ballot's payment credential, so both count at the script's address with any
// stake key attached (2026-12-12 venue review, finding 1). The readers list
// by payment credential, so neither is hidden.
describe("polls and ballots at a stake-variant address", () => {
  it("a poll at the proposal script with another stake key is listed at every step, and its winner proposes", async () => {
    const w = await fork();
    const { marketId } = await daoMarket(w);
    const m = await market(w, marketId);
    w.advanceTo(m.datum.resolveAfter);
    const settings = (await readDaoSettings(w.em, w.dao))!;
    const variant = serializePlutusScript(w.dao.proposal.script, w.resolver.pkh, 0).address;
    expect(variant).not.toBe(w.dao.proposal.address);
    const create = createPollParts(w.ctx, w.dao, {
      marketId,
      resolveAfter: m.datum.resolveAfter,
      position: await position(w, w.proposer),
      settings,
      now: w.now(),
      startInMs: 30_000,
    });
    await w.send(w.proposer, movedTo(create, w.dao.proposal.address, variant));
    let p = await poll(w, marketId);
    expect(p.id).toBe(create.pollId);
    expect(p.utxo.output.address).toBe(variant);
    expect(atStakeVariant(p.utxo, w.dao.proposal)).toBe(true);

    // The library keeps the poll at its address through every step, and the readers keep finding it.
    await w.send(w.deployer, acceptPollParts(w.ctx, w.dao, { poll: p, now: w.now() }));
    p = await poll(w, marketId);
    for (const voter of w.voters.slice(0, 2)) {
      await w.send(voter, votePollParts(w.ctx, w.dao, { poll: p, position: await position(w, voter), option: "No", settings, now: w.now() }));
    }
    const times = pollTimes(p.datum);
    w.advanceTo(times.votingEnd + 1000);
    await w.send(w.deployer, endVotingParts(w.ctx, w.dao, { poll: p, now: w.now() }));
    p = await poll(w, marketId);
    await w.send(w.deployer, tallyPollParts(w.ctx, w.dao, { poll: p, votes: await listVotes(w.em, w.dao, p.id), settings, now: w.now() }));
    w.advanceTo(times.tallyEnd + 1000);
    p = await poll(w, marketId);
    expect(p.utxo.output.address).toBe(variant);
    expect(pollWinner(p.datum)).toMatchObject({ outcome: "No", votes: 200n });
    await w.send(w.deployer, resolveByPollParts(w.ctx, w.dao, { market: await market(w, marketId), poll: p, now: w.now(), ttlMs: TTL }));
    expect((await market(w, marketId)).datum.status).toMatchObject({ kind: "Proposed", outcome: "No" });
  });

  it("a ballot at the vote script with another stake key is listed and counted", async () => {
    const w = await fork();
    const { marketId } = await daoMarket(w);
    const m = await market(w, marketId);
    w.advanceTo(m.datum.resolveAfter);
    const settings = (await readDaoSettings(w.em, w.dao))!;
    const create = createPollParts(w.ctx, w.dao, {
      marketId,
      resolveAfter: m.datum.resolveAfter,
      position: await position(w, w.proposer),
      settings,
      now: w.now(),
      startInMs: 30_000,
    });
    await w.send(w.proposer, create);
    await w.send(w.deployer, acceptPollParts(w.ctx, w.dao, { poll: await poll(w, marketId), now: w.now() }));
    let p = await poll(w, marketId);
    const [yes, no1, no2] = w.voters as [Key, Key, Key];
    await w.send(yes, votePollParts(w.ctx, w.dao, { poll: p, position: await position(w, yes), option: "Yes", settings, now: w.now() }));
    for (const voter of [no1, no2]) {
      const variant = serializePlutusScript(w.dao.vote.script, voter.pkh, 0).address;
      const v = votePollParts(w.ctx, w.dao, { poll: p, position: await position(w, voter), option: "No", settings, now: w.now() });
      await w.send(voter, movedTo(v, w.dao.vote.address, variant));
    }
    const votes = await listVotes(w.em, w.dao, p.id);
    expect(votes.map((v) => [v.datum.votedOption, atStakeVariant(v.utxo, w.dao.vote)])).toEqual([
      [0, false],
      [1, true],
      [1, true],
    ]);
    const times = pollTimes(p.datum);
    w.advanceTo(times.votingEnd + 1000);
    await w.send(w.deployer, endVotingParts(w.ctx, w.dao, { poll: p, now: w.now() }));
    p = await poll(w, marketId);
    await w.send(w.deployer, tallyPollParts(w.ctx, w.dao, { poll: p, votes, settings, now: w.now() }));
    expect((await poll(w, marketId)).datum.status).toEqual({ kind: "Tally", votes: [100n, 200n, 0n] });
    expect(await listVotes(w.em, w.dao, p.id)).toHaveLength(0);
  });

  it("the readers refuse a fetcher that cannot list by payment credential", async () => {
    const bare = { fetchAddressUTxOs: (a: string, x?: string) => base.em.fetchAddressUTxOs(a, x) } as unknown as IFetcher;
    await expect(listPolls(bare, base.dao)).rejects.toThrow(/payment credential/);
    await expect(listVotes(bare, base.dao, "00".repeat(32))).rejects.toThrow(/payment credential/);
  });
});

describe("an address read and a credential read that disagree", () => {
  it("a poll or a position that moved between the two reads is listed once, at its new UTxO", async () => {
    const w = await fork();
    const { marketId } = await daoMarket(w);
    const m = await market(w, marketId);
    w.advanceTo(m.datum.resolveAfter);
    const settings = (await readDaoSettings(w.em, w.dao))!;
    const create = createPollParts(w.ctx, w.dao, {
      marketId,
      resolveAfter: m.datum.resolveAfter,
      position: await position(w, w.proposer),
      settings,
      now: w.now(),
      startInMs: 30_000,
    });
    await w.send(w.proposer, create);
    // What the poll and stake addresses hold before the poll is accepted and a voter votes, both of which move a UTxO.
    const stale = new Map<string, UTxO[]>();
    for (const a of [w.dao.proposal.address, w.dao.stake.address]) stale.set(a, await w.em.fetchAddressUTxOs(a));
    await w.send(w.deployer, acceptPollParts(w.ctx, w.dao, { poll: await poll(w, marketId), now: w.now() }));
    const p = await poll(w, marketId);
    const voter = w.voters[0]!;
    await w.send(voter, votePollParts(w.ctx, w.dao, { poll: p, position: await position(w, voter), option: "Yes", settings, now: w.now() }));

    // A fetcher whose address read is a moment behind its credential read: a cache, a replica, a block between the two.
    const behind = through(w, { fetchAddressUTxOs: (t) => async (a: string, x?: string) => stale.get(a) ?? t.fetchAddressUTxOs(a, x) });
    const polls = await listPolls(behind, w.dao);
    expect(polls.map((x) => [x.id, x.datum.status.kind, x.utxo.input.txHash])).toEqual([[p.id, "Voting", p.utxo.input.txHash]]);
    const mine = await listPositions(behind, w.dao, voter.pkh);
    expect(mine.map((x) => x.datum.locks.map((l) => l.proposalId))).toEqual([[p.id]]);
    expect(await listPositions(behind, w.dao)).toHaveLength(4);

    // A credential read that misses the poll: the address read still lists it.
    const missing = through(w, { utxos: (t) => () => t.utxos().filter((u) => u.input.txHash !== p.utxo.input.txHash) });
    expect((await listPolls(missing, w.dao)).map((x) => x.id)).toEqual([p.id]);
  });
});

/** `w`'s emulator as a fetcher, with some of its reads replaced. */
function through(w: DaoWorld, replaced: Partial<Record<"fetchAddressUTxOs" | "utxos", (t: DaoWorld["em"]) => unknown>>): IFetcher {
  return new Proxy(w.em, {
    get(t, k) {
      const r = replaced[k as keyof typeof replaced];
      if (r) return r(t);
      const v: unknown = Reflect.get(t, k, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  }) as unknown as IFetcher;
}

describe("a poll's opener", () => {
  it("votes in its own poll once its draft lock is pruned", async () => {
    const w = await fork();
    const { marketId } = await daoMarket(w);
    const m = await market(w, marketId);
    w.advanceTo(m.datum.resolveAfter);
    const settings = (await readDaoSettings(w.em, w.dao))!;
    const create = createPollParts(w.ctx, w.dao, {
      marketId,
      resolveAfter: m.datum.resolveAfter,
      position: await position(w, w.proposer),
      settings,
      now: w.now(),
      startInMs: 30_000,
    });
    await w.send(w.proposer, create);
    await w.send(w.deployer, acceptPollParts(w.ctx, w.dao, { poll: await poll(w, marketId), now: w.now() }));
    const p = await poll(w, marketId);
    const { draftEnd } = pollTimes(p.datum);
    const vote = async (now: number) =>
      votePollParts(w.ctx, w.dao, { poll: p, position: await position(w, w.proposer), option: "Yes", settings, now });

    // Voting is open, but the opener's draft lock names the poll until the draft ends.
    const opener = await position(w, w.proposer);
    expect(opener.datum.locks).toEqual([{ proposalId: p.id, unlockTime: draftEnd, stake: 100n }]);
    await expect(vote(w.now())).rejects.toThrow(/names it until .*prune it/);
    expect(() => pruneLocksParts(w.ctx, w.dao, { position: opener, now: w.now() })).toThrow(/earliest expires at/);

    // Expired, the lock still names the poll: the stake validator refuses the vote until it is pruned.
    w.advanceTo(draftEnd);
    await expect(vote(w.now())).rejects.toThrow(/expired at .*Prune it \(pruneLocksParts/);
    await w.send(w.proposer, pruneLocksParts(w.ctx, w.dao, { position: opener, now: w.now() }));
    const pruned = await position(w, w.proposer);
    expect(pruned.datum.locks).toEqual([]);
    expect(pruned.stake).toBe(100n);
    await w.send(w.proposer, await vote(w.now()));
    expect((await listVotes(w.em, w.dao, p.id)).map((v) => [v.datum.votedOption, v.datum.stake])).toEqual([[0, 100n]]);
  });
});

afterAll(() => writeAttackReport("dao", "off-chain/src/verdict/dao.test.ts"));
