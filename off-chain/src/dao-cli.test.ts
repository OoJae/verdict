// The DAO commands of verdict-cli.ts on the TxEmulator, run exactly as from
// the shell: dao-deploy, dao-stake, market-create --dao, dao-poll, dao-vote,
// dao-polls and the dao-advance keeper, through to the market proposed by
// its poll; then a keeper round in which one poll's step fails and tallies
// go in batches, and one that takes the polls by deadline. Then the
// 2026-12-12 venue review's DAO findings: a decoy poll, a poll and a ballot
// at stake-variant addresses, and a poll's opener voting in it. Then the
// follow-ups: a decoy whose draft ends before the event, a position that
// already voted, a provider that lags behind a confirmed transaction, a poll
// at a pointer address, and a cosigner voting. Then more: a vote in three
// polls, the third of which needs more ada on the position; a vote that
// fails after another landed; a position at a stake-variant address; and
// dao-poll on a market of the original effects build. Last, dao-poll from a
// position whose ada no longer covers another lock.
// `runtimeFromEnv` is an emulator runtime, and the DAO record goes to a
// temporary directory, so nothing is written under deployments/.

import { ready } from "@cardano-sdk/crypto";
import { cosignProposalParts, nftNameFromRef } from "@contracts-library/meshjs";
import { MeshWallet, serializePlutusScript, TxBuilder, type TxPart, type UTxO } from "@meshsdk/core";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { describe, expect, it, vi } from "vitest";

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  type Connection,
  DEPLOYMENTS_DIR as dir,
  deployOn,
  type Role,
  roleWallets,
  runtimeFromEnv,
  runtimeOn,
  type VerdictRuntime,
} from "./deploy-node.js";
import type { ChainProvider } from "./node.js";
import { runVerdictCommand, stakeVariantNote } from "./verdict-cli.js";
import {
  type Action,
  bech32Of,
  createMarketParts,
  createPollParts,
  DAO_MARKET_LOVELACE,
  daoEffects,
  daoResolver,
  type DaoScripts,
  type DaoSettingsUtxo,
  getMarket,
  govTokenScript,
  listMarkets,
  listPolls,
  listPositions,
  listVotes,
  marketTimeline,
  openPositionParts,
  pollsForMarket,
  pollTimes,
  type PollUtxo,
  type PositionUtxo,
  readConfig,
  readDaoSettings,
  TUSD_NAME,
  votePollParts,
} from "./verdict/index.js";
import { flat } from "./verdict/mutate.testkit.js";
import { castVote, choosePolls, daoRound, requireDao } from "./dao-node.js";

vi.mock("./deploy-node.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./deploy-node.js")>();
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  return { ...actual, DEPLOYMENTS_DIR: mkdtempSync(`${tmpdir()}/verdict-dao-`), runtimeFromEnv: vi.fn(), recordQuestion: vi.fn() };
});

/** An emulator runtime behind `runtimeFromEnv`, with no DAO record yet, and `run` for the CLI's output. */
async function setup() {
  await ready();
  expect(dir).toMatch(/verdict-dao-/);
  rmSync(join(dir, "devnet.dao.json"), { force: true });
  const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
  const provider = em as unknown as ChainProvider;
  const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
  const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
  em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
  for (const r of ["creator", "resolver", "alice", "bob", "mm"] as const) em.fund(wallets[r].address, { lovelace: 300_000_000n });
  const conn: Connection = { network: "devnet", provider, networkInput: "preprod", builder, wallets, now: async () => em.time, waitFor: async () => {} };
  const { record } = await deployOn(conn);
  const rt = await runtimeOn(conn, record);
  vi.mocked(runtimeFromEnv).mockResolvedValue(rt);
  const out: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  const run = async (cmd: string, ...argv: string[]) => {
    out.length = 0;
    await runVerdictCommand(cmd, argv);
    return out.join("\n");
  };
  // What the last command printed, also when it threw.
  const printed = () => out.join("\n");
  return { em, rt, run, printed };
}

describe("DAO commands (emulator)", () => {
  it("deploy, stake, a DAO-resolved market, a poll, votes, and the keeper proposes the winner", async () => {
    const { em, rt, run } = await setup();

    await expect(run("market-create", "Q?", "--dao")).rejects.toThrow(/^No DAO on devnet: run dao-deploy before this$/);
    expect(await run("dao-deploy", "--draft", "1m", "--voting", "3m", "--tally", "3m")).toMatch(/DAO record/);
    expect(existsSync(join(dir, "devnet.dao.json"))).toBe(true);
    const rec = JSON.parse(readFileSync(join(dir, "devnet.dao.json"), "utf-8"));
    expect(rec.rules.thresholds.execute).toBe("150");
    expect(rec.txs.launch).toMatch(/^[0-9a-f]{64}$/);
    // A rerun is a no-op.
    expect(await run("dao-deploy")).toMatch(/DAO record/);

    for (const who of ["creator", "alice", "bob", "mm"]) {
      expect(await run("dao-stake", "100", "--as", who)).toMatch(/Staked 100 VGOV/);
    }
    await expect(run("dao-stake", "5", "--as", "alice")).rejects.toThrow(/already has a stake position/);

    expect(await run("market-create", "Will the DAO say yes?", "--dao", "--trading", "2m", "--resolution", "30m")).toMatch(
      /Created DAO-resolved market/,
    );
    const [m] = await listMarkets(em, rt.scripts);
    const id = m!.datum.marketId;
    expect(m!.datum.resolver.kind).toBe("perOutcome");

    em.advanceTo({ time: m!.datum.resolveAfter + 1000 });
    expect(await run("dao-poll", id, "--start", "30s")).toMatch(/Accepted it: voting until/);
    for (const [who, o] of [["alice", "yes"], ["bob", "yes"], ["mm", "no"]] as const) {
      expect(await run("dao-vote", id, o, "--as", who)).toMatch(new RegExp(`${who} voted ${o}`));
    }
    const dao = requireDao("devnet", dir);
    const [poll] = await listPolls(em, dao);
    const t = pollTimes(poll!.datum);

    em.advanceTo({ time: t.votingEnd + 1000 });
    expect(await run("dao-advance")).toMatch(/end-voting poll/);
    expect(await run("dao-advance")).toMatch(/tally poll .*3 vote\(s\)/);
    expect(await run("dao-polls")).toMatch(/tally: Yes 200, No 100, Void 0; winner Yes/);

    em.advanceTo({ time: t.tallyEnd + 1000 });
    expect(await run("dao-advance")).toMatch(/end\+propose Yes poll/);
    const [after] = await listMarkets(em, rt.scripts);
    expect(after!.datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });
    expect(await run("dao-polls")).toMatch(/No polls/);
    expect(await run("dao-advance")).toMatch(/nothing to do/);
  }, 120_000);

  it("dao-advance: a poll whose step fails is an alert and the other polls go on; a tally goes in batches", async () => {
    const { em, rt, run } = await setup();
    await run("dao-deploy", "--draft", "1m", "--voting", "3m", "--tally", "3m");
    for (const who of ["creator", "alice", "bob", "mm"]) await run("dao-stake", "100", "--as", who);
    for (const q of ["One?", "Two?"]) await run("market-create", q, "--dao", "--trading", "2m", "--resolution", "30m");
    const markets = await listMarkets(em, rt.scripts);
    expect(markets).toHaveLength(2);
    em.advanceTo({ time: Math.max(...markets.map((m) => m.datum.resolveAfter)) + 1000 });
    // The same stakers vote in both polls.
    for (const m of markets) {
      const id = m.datum.marketId;
      expect(await run("dao-poll", id, "--start", "30s")).toMatch(/Accepted it/);
      for (const [who, o] of [["alice", "yes"], ["bob", "yes"], ["mm", "no"]] as const) await run("dao-vote", id, o, "--as", who);
    }
    const dao = requireDao("devnet", dir);
    const polls = await listPolls(em, dao);
    expect(polls).toHaveLength(2);
    em.advanceTo({ time: Math.max(...polls.map((p) => pollTimes(p.datum).votingEnd)) + 1000 });

    // The round's opening transaction is refused: that poll is reported as an alert, the other ends its voting.
    const send = rt.send;
    let refuse = 1;
    rt.send = async (...a) => {
      if (refuse-- > 0) throw new Error("Transaction refused: Value not conserved\nmore detail");
      return send(...a);
    };
    const out = await run("dao-advance");
    const failed = /ALERT dao keeper \(resolver\): failed poll ([0-9a-f]{16})… on [0-9a-f]{16}… \(Transaction refused: Value not conserved\)/.exec(out);
    expect(failed).not.toBeNull();
    expect(out).toMatch(/dao keeper \(resolver\): end-voting poll/);
    const late = polls.find((p) => p.id.startsWith(failed![1]!))!.id;
    const early = polls.find((p) => p.id !== late)!.id;

    // Two votes per transaction: the poll that ended its voting tallies 2, then 1; the other ends its voting.
    const refunds = (actions: unknown) =>
      (([actions].flat() as { parts?: unknown[] }[]).flatMap((x) => x.parts ?? []).flat(4) as { kind?: string; label?: string }[]).filter(
        (p) => p?.kind === "output" && p.label?.startsWith("refund-"),
      ).length;
    const tallies = (r: Awaited<ReturnType<typeof daoRound>>, id: string) => r.filter((e) => e.pollId === id).map((e) => [e.action, e.note ?? null]);
    rt.send = send;
    const r1 = await daoRound(rt, dao, "resolver", { tallyBatch: 2 });
    expect(tallies(r1, early)).toEqual([
      ["tally", "2 vote(s)"],
      ["tally", "1 vote(s)"],
    ]);
    expect(tallies(r1, late)).toEqual([["end-voting", null]]);
    // A tally of more than one vote is refused (too large, say): the keeper halves the batch down to one vote.
    rt.send = async (payer, actions, signers) => {
      if (refunds(actions) > 1) throw new Error("Maximum transaction size exceeded");
      return send(payer, actions, signers);
    };
    const r2 = await daoRound(rt, dao, "resolver");
    expect(tallies(r2, late)).toEqual([
      ["tally", "1 vote(s)"],
      ["tally", "1 vote(s)"],
      ["tally", "1 vote(s)"],
    ]);
    rt.send = send;
    expect((await run("dao-polls")).match(/tally: Yes 200, No 100, Void 0; winner Yes/g)).toHaveLength(2);
    em.advanceTo({ time: Math.max(...polls.map((p) => pollTimes(p.datum).tallyEnd)) + 1000 });
    expect((await run("dao-advance")).match(/end\+propose Yes poll/g)).toHaveLength(2);
  }, 180_000);

  it("dao-advance takes the polls by deadline, whatever order the provider lists them in", async () => {
    const { em, rt, run } = await setup();
    await run("dao-deploy", "--draft", "1m", "--voting", "3m", "--tally", "3m");
    for (const who of ["creator", "alice", "bob", "mm", "resolver"]) await run("dao-stake", "100", "--as", who);
    // Markets 1 and 2 take proposals for 60 minutes after resolve_after, market 3 for 20.
    const made = async (q: string, resolution: string) =>
      /Created DAO-resolved market ([0-9a-f]{64})/.exec(await run("market-create", q, "--dao", "--trading", "2m", "--resolution", resolution))![1]!;
    const m1 = await made("One?", "60m");
    const m2 = await made("Two?", "60m");
    const m3 = await made("Three?", "20m");
    const markets = await listMarkets(em, rt.scripts);
    em.advanceTo({ time: Math.max(...markets.map((m) => m.datum.resolveAfter)) + 1000 });
    // Polls 1 and 3 open in 30 s, poll 2 in 3 minutes; two stakers vote yes in each. No position takes part in more than
    // two polls: each adds a lock to its datum, and the 2 ADA it holds covers two without more from the wallet.
    const poll = async (id: string, start: string, opener: string, voters: string[]) => {
      const p = /Opened poll ([0-9a-f]+) on/.exec(await run("dao-poll", id, "--start", start, "--as", opener))![1]!;
      for (const who of voters) await run("dao-vote", id, "yes", "--as", who);
      return p;
    };
    const p1 = await poll(m1, "30s", "creator", ["alice", "bob"]);
    const p3 = await poll(m3, "30s", "mm", ["alice", "bob"]);
    const p2 = await poll(m2, "3m", "resolver", ["creator", "mm"]);
    const dao = requireDao("devnet", dir);
    const times = Object.fromEntries((await listPolls(em, dao)).map((p) => [p.id, pollTimes(p.datum)]));
    // Polls 1 and 3 end their voting and are tallied.
    em.advanceTo({ time: times[p1]!.votingEnd + 1000 });
    await daoRound(rt, dao, "resolver");
    await daoRound(rt, dao, "resolver");
    expect((await listPolls(em, dao)).filter((p) => p.datum.status.kind === "Tally").map((p) => p.id).sort()).toEqual([p1, p3].sort());

    // Past their tally windows, polls 1 and 3 are due to end and propose, each before its market's window ends (60 and
    // 20 minutes on); poll 2's voting has closed, and its tally window ends sooner than both.
    em.advanceTo({ time: times[p1]!.tallyEnd + 1000 });
    expect(times[p2]!.votingEnd).toBeLessThan(em.time);
    // Every order a provider may list them in, as a dry run that submits nothing: among them [p3, p2, p1], whose
    // reverse is not the answer, so a keeper that only reversed the provider's order fails here.
    const answer = [
      [p2, "end-voting"],
      [p3, "end+propose"],
      [p1, "end+propose"],
    ];
    for (const ids of [[p1, p2, p3], [p1, p3, p2], [p2, p1, p3], [p2, p3, p1], [p3, p1, p2], [p3, p2, p1]]) {
      const listed = listedIn(rt, dao, ids);
      expect((await listPolls(listed.provider, dao)).map((p) => p.id)).toEqual(ids);
      const dry: VerdictRuntime = { ...listed, send: async () => ({ txHash: "dry" }) as unknown as Awaited<ReturnType<VerdictRuntime["send"]>> };
      expect((await daoRound(dry, dao, "resolver")).map((e) => [e.pollId, e.action])).toEqual(answer);
    }
    // The hosted keeper's dry run names the same steps as "would …" and submits nothing.
    const none: VerdictRuntime = {
      ...rt,
      send: async () => {
        throw new Error("a dry run submits nothing");
      },
    };
    expect((await daoRound(none, dao, "resolver", { dryRun: true })).map((e) => [e.pollId, e.action, e.txHash ?? null])).toEqual(
      answer.map(([p, a]) => [p, `would ${a}`, null]),
    );
    // Then for real, listed backwards.
    const backwards = listedIn(rt, dao, [p1, p3, p2]);
    expect((await listPolls(backwards.provider, dao)).map((p) => p.id)).toEqual([p1, p3, p2]);
    const r = await daoRound(backwards, dao, "resolver");
    expect(r.map((e) => [e.pollId, e.action])).toEqual([
      [p2, "end-voting"],
      [p3, "end+propose"],
      [p1, "end+propose"],
    ]);
  }, 180_000);
});

/** A poll as `choosePolls` reads it: an id, a start and a status. */
const at = (id: string, startTime: number, kind: "Draft" | "Voting") =>
  ({
    id,
    datum: {
      startTime,
      timingConfig: { draftLength: 60_000, votingLength: 180_000, tallyLength: 180_000 },
      status: kind === "Draft" ? { kind, cosigningStake: 1n } : { kind },
    },
  }) as unknown as PollUtxo;

/** A poll id as the commands list it. */
const short = (id: string) => `${id.slice(0, 16)}…`;

/** An ADA amount the CLI printed ("0.12345") as lovelace. */
const lovelaceOf = (ada: string) => {
  const [whole, frac = ""] = ada.split(".");
  return BigInt(whole!) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
};

/** `rt` reading through a provider that lists the DAO's polls in the order of `ids`. */
function listedIn(rt: VerdictRuntime, dao: DaoScripts, ids: string[]): VerdictRuntime {
  const provider = new Proxy(rt.provider, {
    get: (target, key) => {
      if (key === "fetchAddressUTxOs") {
        return async (address: string, asset?: string) => {
          const utxos = await target.fetchAddressUTxOs(address, asset);
          if (address !== dao.proposal.address) return utxos;
          const ref = (u: { input: { txHash: string; outputIndex: number } }) => `${u.input.txHash}#${u.input.outputIndex}`;
          const idOf = new Map((await listPolls(target, dao)).map((p) => [ref(p.utxo), p.id]));
          const rank = (u: (typeof utxos)[number]) => ids.indexOf(idOf.get(ref(u)) ?? "");
          return [...utxos].sort((x, y) => rank(x) - rank(y));
        };
      }
      const v: unknown = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { ...rt, provider };
}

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

/**
 * A deployed DAO (1-minute drafts, 3-minute voting and tally), `stakers` with
 * 100 VGOV each, and one DAO-resolved market, at its event unless `atEvent` is false.
 */
async function daoMarketAt(stakers: string[], atEvent = true) {
  const s = await setup();
  await s.run("dao-deploy", "--draft", "1m", "--voting", "3m", "--tally", "3m");
  for (const who of stakers) await s.run("dao-stake", "100", "--as", who);
  await s.run("market-create", "Will the DAO say yes?", "--dao", "--trading", "2m", "--resolution", "30m");
  const [m] = await listMarkets(s.em, s.rt.scripts);
  if (atEvent) s.em.advanceTo({ time: m!.datum.resolveAfter + 1000 });
  const dao = requireDao("devnet", dir);
  const settings = (await readDaoSettings(s.em, dao))!;
  const positionOf = async (who: Role) => (await listPositions(s.em, dao, s.rt.wallets[who].pkh))[0]!;
  return { ...s, m: m!, id: m!.datum.marketId, dao, settings, positionOf };
}

describe("the venue review's DAO findings (emulator)", () => {
  it("a decoy poll locks nobody out: dao-vote takes the poll whose voting ends soonest, the one --poll names, or all", async () => {
    const { em, rt, run, m, id, dao, settings, positionOf } = await daoMarketAt(["creator", "alice", "bob", "resolver", "mm"]);
    // mm opens a poll earlier with its stake (the decoy); the keeper accepts it.
    const decoy = createPollParts(rt.ctx, dao, { marketId: id, resolveAfter: m.datum.resolveAfter, position: await positionOf("mm"), settings, now: em.time, startInMs: 30_000 });
    await rt.send("mm", decoy);
    expect(await run("dao-advance")).toMatch(/accept poll/);
    em.advanceTo({ time: em.time + 20_000 });

    // dao-poll opens and accepts the creator's poll all the same, and names the other.
    const opened = await run("dao-poll", id, "--start", "30s");
    expect(opened).toMatch(/Accepted it: voting until/);
    expect(opened).toMatch(new RegExp(`1 other poll\\(s\\) on this market[^\\n]*\\n  ${decoy.pollId}  Voting`));
    const polls = pollsForMarket(rt.ctx, dao, id, await listPolls(em, dao));
    expect(polls).toHaveLength(2);
    const honest = polls.find((p) => p.id !== decoy.pollId)!.id;

    // By default, the poll whose voting ends soonest: the decoy, which would propose sooner.
    const alice = await run("dao-vote", id, "yes", "--as", "alice");
    expect(alice).toMatch(new RegExp(`alice voted yes on ${id} in poll ${decoy.pollId}`));
    expect(alice).toMatch(new RegExp(`1 other poll\\(s\\)[^\\n]*\\n  ${honest}  Voting`));
    // --poll names one by the start of its id; --poll all votes in each.
    expect(await run("dao-vote", id, "yes", "--as", "bob", "--poll", honest.slice(0, 10))).toMatch(new RegExp(`bob voted yes on ${id} in poll ${honest}`));
    const all = await run("dao-vote", id, "no", "--as", "resolver", "--poll", "all");
    expect(all.match(/resolver voted no on/g)).toHaveLength(2);
    expect(all).not.toMatch(/other poll/);
    await expect(run("dao-vote", id, "yes", "--as", "creator", "--poll", "ffff")).rejects.toThrow(/No poll on this market starts with ffff/);

    const ballots = async (pollId: string) => (await listVotes(em, dao, pollId)).map((v) => [v.datum.votedOption, v.datum.stake]).sort();
    expect(await ballots(decoy.pollId)).toEqual([[0, 100n], [1, 100n]]);
    expect(await ballots(honest)).toEqual([[0, 100n], [1, 100n]]);
  }, 180_000);

  it("choosePolls: an ambiguous --poll, and no poll taking votes", () => {
    const polls = [at("aa01", 0, "Voting"), at("aa02", 1000, "Voting"), at("bb03", 0, "Draft")];
    expect(() => choosePolls(polls, 10_000, "aa")).toThrow(/aa starts 2 polls on this market: aa01… \(Voting\), aa02… \(Voting\)/);
    expect(choosePolls(polls, 10_000, "AA02").map((p) => p.id)).toEqual(["aa02"]);
    expect(() => choosePolls(polls, 10_000, "nope")).toThrow(/--poll takes a poll id/);
    expect(() => choosePolls([polls[2]!], 10_000)).toThrow(/No poll on this market is taking votes: bb03… \(Draft\)/);
    expect(() => choosePolls([], 10_000, "all")).toThrow(/No poll is open on this market/);
  });

  it("choosePolls leaves out a poll that cannot propose and one the position voted in, and refuses either by name", () => {
    const polls = [at("aa01", 0, "Voting"), at("bb02", 1000, "Voting"), at("cc03", 2000, "Voting")];
    const skip = { unable: new Map([["aa01", "its draft ends before the event (RE4)"]]), voted: new Set(["bb02"]) };
    expect(choosePolls(polls, 10_000, undefined, skip).map((p) => p.id)).toEqual(["cc03"]);
    expect(choosePolls(polls, 10_000, "all", skip).map((p) => p.id)).toEqual(["cc03"]);
    expect(() => choosePolls(polls, 10_000, "aa", skip)).toThrow(
      /^Poll aa01… cannot propose this market: its draft ends before the event \(RE4\)\. A vote in it decides nothing; --poll <id> names another: cc03… \(Voting\)$/,
    );
    expect(() => choosePolls(polls, 10_000, "bb", skip)).toThrow(
      /^This position already voted in poll bb02…, and it votes once in each poll; --poll <id> names another: cc03… \(Voting\)$/,
    );
    const two = polls.slice(0, 2);
    expect(() => choosePolls(two, 10_000, undefined, skip)).toThrow(
      /^No poll on this market is left to vote in: aa01… \(Voting, cannot propose\), bb02… \(Voting, voted in\)\. .*--poll <id> names it$/,
    );
    expect(() => choosePolls(two, 10_000, "bb", skip)).toThrow(/voted in poll bb02…, .*; no other poll on this market is left for it; .*--poll <id> names it$/);
    // Without them, the poll whose voting ends soonest, as before.
    expect(choosePolls(polls, 10_000).map((p) => p.id)).toEqual(["aa01"]);
  });

  it("a poll and a ballot at stake-variant addresses: dao-polls shows the poll, dao-vote votes in it, the keeper counts the ballot", async () => {
    const { em, rt, run, m, id, dao, settings, positionOf } = await daoMarketAt(["creator", "alice", "bob", "mm"]);
    // mm opens a poll at the proposal script with its own stake key attached.
    const variant = serializePlutusScript(dao.proposal.script, rt.wallets.mm.pkh, 0).address;
    const create = createPollParts(rt.ctx, dao, { marketId: id, resolveAfter: m.datum.resolveAfter, position: await positionOf("mm"), settings, now: em.time, startInMs: 30_000 });
    await rt.send("mm", movedTo(create, dao.proposal.address, variant));

    const listed = await run("dao-polls");
    expect(listed).toMatch(new RegExp(`${create.pollId}  Draft  market ${id}`));
    expect(listed).toContain(`at ${variant}: this poll sits at the proposal script with a stake key attached`);
    // The keeper moves it along like any poll, and says where it is.
    const round = await run("dao-advance");
    expect(round).toContain(`watch poll ${create.pollId.slice(0, 16)}… on ${id.slice(0, 16)}… (at a stake-variant address, ${variant})`);
    expect(round).toMatch(/accept poll/);

    for (const who of ["alice", "creator"] as const) {
      const out = await run("dao-vote", id, who === "alice" ? "yes" : "no", "--as", who);
      expect(out).toMatch(new RegExp(`${who} voted (yes|no) on ${id} in poll ${create.pollId}`));
      expect(out).toMatch(/\n  this poll sits at the proposal script with a stake key attached/);
    }
    // bob's ballot sits at the vote script with bob's stake key attached; it decides the poll.
    const [poll] = await listPolls(em, dao);
    const ballot = votePollParts(rt.ctx, dao, { poll: poll!, position: await positionOf("bob"), option: "No", settings, now: em.time });
    await rt.send("bob", movedTo(ballot, dao.vote.address, serializePlutusScript(dao.vote.script, rt.wallets.bob.pkh, 0).address));
    expect(await listVotes(em, dao, create.pollId)).toHaveLength(3);

    const t = pollTimes(poll!.datum);
    em.advanceTo({ time: t.votingEnd + 1000 });
    expect(await run("dao-advance")).toMatch(/end-voting poll/);
    expect(await run("dao-advance")).toMatch(/tally poll .*3 vote\(s\)/);
    expect(await run("dao-polls")).toMatch(/tally: Yes 100, No 200, Void 0; winner No/);
    em.advanceTo({ time: t.tallyEnd + 1000 });
    expect(await run("dao-advance")).toMatch(/end\+propose No poll/);
    const [after] = await listMarkets(em, rt.scripts);
    expect(after!.datum.status).toMatchObject({ kind: "Proposed", outcome: "No" });
  }, 180_000);

  it("a poll's opener votes in it: dao-vote prunes its draft lock once the draft is over", async () => {
    const { em, run, id, dao } = await daoMarketAt(["creator", "alice"]);
    await run("dao-poll", id, "--start", "30s");
    const [poll] = await listPolls(em, dao);
    await expect(run("dao-vote", id, "yes", "--as", "creator")).rejects.toThrow(/lock names it until .*\(the end of the draft\)/);
    em.advanceTo({ time: pollTimes(poll!.datum).draftEnd });
    const out = await run("dao-vote", id, "yes", "--as", "creator");
    expect(out).toMatch(new RegExp(`Pruned creator's expired draft lock on poll ${poll!.id}`));
    expect(out).toMatch(new RegExp(`creator voted yes on ${id} in poll ${poll!.id}`));
    expect((await listVotes(em, dao, poll!.id)).map((v) => [v.datum.votedOption, v.datum.stake])).toEqual([[0, 100n]]);
  }, 120_000);
});

/**
 * `rt` behind a provider that lags: the next read of `address` after each
 * transaction, and the next read by payment credential (the TxEmulator's
 * whole ledger), list what they did before that transaction, as an indexer
 * that has not caught up may. `stale()`: how many reads of `address` it
 * served so.
 */
function lagging(rt: VerdictRuntime, address: string): { rt: VerdictRuntime; stale: () => number } {
  let before: UTxO[] | null = null;
  let ledger: UTxO[] | null = null;
  let served = 0;
  const utxosOf = (p: object) => (p as { utxos(): UTxO[] }).utxos();
  const provider = new Proxy(rt.provider, {
    get: (target, key) => {
      if (key === "fetchAddressUTxOs") {
        return async (a: string, asset?: string) => {
          if (a !== address || asset !== undefined || !before) return target.fetchAddressUTxOs(a, asset);
          const old = before;
          before = null;
          served++;
          return old;
        };
      }
      if (key === "utxos") {
        return () => {
          if (!ledger) return utxosOf(target);
          const old = ledger;
          ledger = null;
          return old;
        };
      }
      const v: unknown = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const send: VerdictRuntime["send"] = async (payer, actions, signers) => {
    const snapshot = await rt.provider.fetchAddressUTxOs(address);
    const whole = [...utxosOf(rt.provider)];
    const built = await rt.send(payer, actions, signers);
    before = snapshot;
    ledger = whole;
    return built;
  };
  return { rt: { ...rt, provider, send }, stale: () => served };
}

/** `position` cosigns the draft `poll`: the library's Cosign, with the draft lock the stake validator pushes, until the end of the draft. */
function cosignParts(dao: DaoScripts, settings: DaoSettingsUtxo, poll: PollUtxo, position: PositionUtxo): Action {
  const d = poll.datum;
  if (d.status.kind !== "Draft") throw new Error("Only a draft can be cosigned");
  const lock = { proposalId: poll.id, unlockTime: pollTimes(d).draftEnd, stake: position.stake };
  return {
    window: {},
    parts: cosignProposalParts({
      script: dao.proposal.script,
      proposalUtxo: poll.utxo,
      settingsUtxo: settings.utxo,
      datum: d,
      stakeScript: dao.stake.script,
      stakeUtxo: position.utxo,
      stakeDatum: { ...position.datum, locks: [lock, ...position.datum.locks] },
      proposalDatum: { ...d, status: { kind: "Draft", cosigningStake: d.status.cosigningStake + position.stake } },
    }),
  };
}

describe("follow-ups of the DAO review (emulator)", () => {
  it("a poll whose draft ends before the event cannot propose: dao-vote leaves it out, dao-polls says why, the keeper closes it later", async () => {
    const { em, rt, run, m, id, dao, settings, positionOf } = await daoMarketAt(["creator", "alice", "bob", "resolver", "mm"], false);
    const event = m.datum.resolveAfter;
    // Two minutes before the event, mm opens a poll whose draft ends 30 s before it (createPollParts is told the
    // event is a minute earlier, so its own check passes). The keeper accepts it.
    em.advanceTo({ time: event - 120_000 });
    const decoy = createPollParts(rt.ctx, dao, { marketId: id, resolveAfter: event - 60_000, position: await positionOf("mm"), settings, now: em.time, startInMs: 30_000 });
    await rt.send("mm", decoy);
    expect(await run("dao-advance")).toMatch(/accept poll/);
    em.advanceTo({ time: event + 1000 });
    const why = `cannot propose: its draft ends at [^,]+, before the market's resolve_after \\(${new Date(event).toISOString()}\\), so the market's effects refuse it \\(RE4\\)`;

    // The creator's poll opens after the event; the decoy is still taking votes, and its voting ends sooner.
    const opened = await run("dao-poll", id, "--start", "30s");
    const honest = /Opened poll ([0-9a-f]{64})/.exec(opened)![1]!;
    const pollOf = async (pollId: string) => (await listPolls(em, dao)).find((p) => p.id === pollId)!;
    const t = pollTimes((await pollOf(decoy.pollId)).datum);
    expect(t.draftEnd).toBeLessThan(event);
    expect(t.votingEnd).toBeLessThan(pollTimes((await pollOf(honest)).datum).votingEnd);

    // dao-vote takes the creator's poll by default all the same.
    for (const who of ["alice", "bob"]) {
      expect(await run("dao-vote", id, "no", "--as", who)).toMatch(new RegExp(`${who} voted no on ${id} in poll ${honest}`));
    }
    // dao-poll listed the decoy as one that cannot propose, and dao-polls says why, for the decoy alone.
    expect(opened).toMatch(new RegExp(`\\n  ${decoy.pollId}  Voting, voting until [^;]+; ${why}`));
    const listed = await run("dao-polls");
    expect(listed.match(/cannot propose/g)).toHaveLength(1);
    expect(listed).toMatch(new RegExp(`${decoy.pollId}  Voting  market ${id}\\n  voting until [^\\n]+\\n  ${why}`));
    // --poll on the decoy is refused, and --poll all leaves it out.
    await expect(run("dao-vote", id, "yes", "--as", "resolver", "--poll", decoy.pollId.slice(0, 12))).rejects.toThrow(
      new RegExp(`Poll ${short(decoy.pollId)} cannot propose this market: its draft ends .*\\(RE4\\)\\. A vote in it decides nothing; --poll <id> names another: ${short(honest)} \\(Voting\\)`),
    );
    const all = await run("dao-vote", id, "no", "--as", "resolver", "--poll", "all");
    expect(all.match(/resolver voted no on/g)).toHaveLength(1);
    expect(all).toContain(`in poll ${honest}`);
    // alice and bob vote yes in the decoy all the same, through the SDK: it wins, but can never propose.
    for (const who of ["alice", "bob"] as const) {
      await rt.send(who, votePollParts(rt.ctx, dao, { poll: await pollOf(decoy.pollId), position: await positionOf(who), option: "Yes", settings, now: em.time }));
    }

    // The keeper ends the decoy's voting and counts it. Past its tally window, it does not try to propose with it while
    // the market can take a proposal, and says so once; the creator's poll goes on.
    const told = new Set<string>();
    const round = async () =>
      (await daoRound(rt, dao, "resolver", { told })).map((e) => [e.pollId === honest ? "honest" : "decoy", e.action, e.outcome ?? null, e.level ?? null]);
    em.advanceTo({ time: t.votingEnd + 1000 });
    expect(await round()).toEqual([["decoy", "end-voting", null, null]]);
    expect(await round()).toEqual([["decoy", "tally", null, null]]);
    expect(await run("dao-polls")).toMatch(/tally: Yes 200, No 0, Void 0; winner Yes/);
    em.advanceTo({ time: t.tallyEnd + 1000 });
    expect(await round()).toEqual([
      ["honest", "end-voting", null, null],
      ["decoy", "skip", "Yes", null],
    ]);
    expect(await round()).toEqual([["honest", "tally", null, null]]);
    // A keeper started afresh says it once too, as a plain line.
    const fresh = await run("dao-advance");
    expect(fresh).toMatch(
      new RegExp(`dao keeper \\(resolver\\): skip Yes poll ${short(decoy.pollId)} on ${short(id)} \\(${why}; it closes once the market can no longer take a proposal\\)`),
    );
    expect(fresh).not.toMatch(/ALERT/);

    // The creator's poll proposes No; then the decoy closes, its market no longer able to take a proposal.
    em.advanceTo({ time: pollTimes((await pollOf(honest)).datum).tallyEnd + 1000 });
    expect(await round()).toEqual([["honest", "end+propose", "No", null]]);
    expect((await getMarket(em, rt.scripts, id))!.datum.status).toMatchObject({ kind: "Proposed", outcome: "No" });
    expect(await round()).toEqual([["decoy", "close", "Yes", null]]);
    expect(await listPolls(em, dao)).toEqual([]);
  }, 180_000);

  it("dao-vote leaves out the polls a position has voted in, and naming one says how to name another", async () => {
    const { em, run, id, dao } = await daoMarketAt(["creator", "alice", "bob", "mm"]);
    const early = /Opened poll ([0-9a-f]{64})/.exec(await run("dao-poll", id, "--start", "30s"))![1]!;
    expect(await run("dao-vote", id, "yes", "--as", "alice")).toContain(`in poll ${early}`);
    await expect(run("dao-vote", id, "yes", "--as", "alice")).rejects.toThrow(
      new RegExp(`No poll on this market is left to vote in: ${short(early)} \\(Voting, voted in\\)\\. .*--poll <id> names it`),
    );
    // mm opens another poll. alice's rerun takes it, though the early one ends sooner.
    em.advanceTo({ time: em.time + 20_000 });
    const late = /Opened poll ([0-9a-f]{64})/.exec(await run("dao-poll", id, "--start", "30s", "--as", "mm"))![1]!;
    expect(await run("dao-vote", id, "yes", "--as", "alice")).toContain(`in poll ${late}`);
    // bob votes in the early one, then names it again: the error names --poll and the poll left to him.
    expect(await run("dao-vote", id, "no", "--as", "bob")).toContain(`in poll ${early}`);
    await expect(run("dao-vote", id, "no", "--as", "bob", "--poll", early.slice(0, 10))).rejects.toThrow(
      new RegExp(`This position already voted in poll ${short(early)}, and it votes once in each poll; --poll <id> names another: ${short(late)} \\(Voting\\)$`),
    );
    const all = await run("dao-vote", id, "no", "--as", "bob", "--poll", "all");
    expect(all.match(/bob voted no on/g)).toHaveLength(1);
    expect(all).toContain(`in poll ${late}`);
    for (const p of [early, late]) expect((await listVotes(em, dao, p)).map((v) => v.datum.votedOption).sort()).toEqual([0, 1]);
  }, 180_000);

  it("dao-vote waits while the provider still lists the position its last transaction spent", async () => {
    const { em, rt, run, id, dao } = await daoMarketAt(["creator", "alice", "mm"]);
    const early = /Opened poll ([0-9a-f]{64})/.exec(await run("dao-poll", id, "--start", "30s"))![1]!;
    em.advanceTo({ time: em.time + 20_000 });
    const late = /Opened poll ([0-9a-f]{64})/.exec(await run("dao-poll", id, "--start", "30s", "--as", "mm"))![1]!;
    const [p1] = (await listPolls(em, dao)).filter((p) => p.id === early);
    em.advanceTo({ time: pollTimes(p1!.datum).draftEnd });
    // The creator prunes its draft lock on the early poll and votes in both: the position is reread after the prune
    // and after the vote in the early one, and each time the provider lists the one just spent at its next read.
    const lag = lagging(rt, dao.stake.address);
    const r = await castVote(lag.rt, dao, "creator", id, "Yes", "all");
    expect(r.votes.map((v) => [v.poll.id, v.pruned !== undefined])).toEqual([
      [early, true],
      [late, false],
    ]);
    expect(lag.stale()).toBe(2);
    for (const p of [early, late]) expect((await listVotes(em, dao, p)).map((v) => [v.datum.votedOption, v.datum.stake])).toEqual([[0, 100n]]);
  }, 120_000);

  it("the stake-variant caution names the stake part: a key, a script or a pointer", async () => {
    const { em, rt, run, m, id, dao, settings, positionOf } = await daoMarketAt(["creator", "mm"]);
    // mm opens a poll at a pointer address whose payment credential is the proposal script; dao-polls lists it.
    const pointer = bech32Of("addr_test", `50${dao.proposal.hash}010203`);
    const create = createPollParts(rt.ctx, dao, { marketId: id, resolveAfter: m.datum.resolveAfter, position: await positionOf("mm"), settings, now: em.time, startInMs: 30_000 });
    await rt.send("mm", movedTo(create, dao.proposal.address, pointer));
    const listed = await run("dao-polls");
    expect(listed).toMatch(new RegExp(`${create.pollId}  Draft  market ${id}`));
    expect(listed).toContain(`at ${pointer}: this poll sits at the proposal script with a stake pointer attached, not at the DAO's poll address.`);
    expect(listed).not.toContain("stake key");
    const script = dao.proposal.script;
    expect(stakeVariantNote(serializePlutusScript(script, rt.wallets.mm.pkh, 0).address)).toMatch(/^this poll sits at the proposal script with a stake key attached, /);
    expect(stakeVariantNote(serializePlutusScript(script, dao.stake.hash, 0, true).address)).toMatch(/ with a stake script attached, /);
    expect(stakeVariantNote(pointer)).toMatch(/ with a stake pointer attached, /);
  }, 120_000);

  it("a poll's cosigner votes in it: dao-vote prunes its draft lock once the draft is over, as for the opener", async () => {
    const { em, rt, run, m, id, dao, settings, positionOf } = await daoMarketAt(["creator", "alice", "bob", "mm"]);
    // mm opens a draft and bob cosigns it, which puts a lock naming the poll on bob's position. The keeper accepts it.
    const create = createPollParts(rt.ctx, dao, { marketId: id, resolveAfter: m.datum.resolveAfter, position: await positionOf("mm"), settings, now: em.time, startInMs: 30_000 });
    await rt.send("mm", create);
    const [draft] = await listPolls(em, dao);
    const t = pollTimes(draft!.datum);
    await rt.send("bob", cosignParts(dao, settings, draft!, await positionOf("bob")));
    expect((await positionOf("bob")).datum.locks).toEqual([{ proposalId: draft!.id, unlockTime: t.draftEnd, stake: 100n }]);
    expect(await run("dao-advance")).toMatch(/accept poll/);
    expect((await listPolls(em, dao))[0]!.datum.status).toEqual({ kind: "Voting" });

    await expect(run("dao-vote", id, "no", "--as", "bob")).rejects.toThrow(/lock names it until .*\(the end of the draft\)/);
    em.advanceTo({ time: t.draftEnd });
    for (const who of ["bob", "mm"]) {
      const out = await run("dao-vote", id, "no", "--as", who);
      expect(out).toMatch(new RegExp(`Pruned ${who}'s expired draft lock on poll ${draft!.id}`));
      expect(out).toMatch(new RegExp(`${who} voted no on ${id} in poll ${draft!.id}`));
    }
    expect((await positionOf("bob")).datum.locks).toEqual([{ proposalId: draft!.id, unlockTime: t.votingEnd, stake: 100n }]);
    expect((await listVotes(em, dao, draft!.id)).map((v) => [v.datum.votedOption, v.datum.stake])).toEqual([
      [1, 100n],
      [1, 100n],
    ]);
  }, 120_000);
});

/** A DAO-resolved market of the original effects build (`daoVersionOf` "v1"), as markets created before RE4 are. */
async function originalBuildMarket(rt: VerdictRuntime, em: TxEmulator, dao: DaoScripts): Promise<string> {
  const settings = (await readConfig(em, rt.scripts))!;
  const seed = (await rt.wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
  const marketId = nftNameFromRef(seed.input);
  const resolver = daoResolver(dao.proposal.hash, rt.scripts.outcome.hash, marketId, "v1");
  const fx = daoEffects(dao.proposal.hash, rt.scripts.outcome.hash, marketId, 0, "v1");
  const create = createMarketParts(rt.ctx, {
    seed,
    settings,
    terms: {
      questionHash: "ab".repeat(32),
      collateral: { policy: rt.scripts.testUsd.hash, name: TUSD_NAME },
      unit: 1_000_000n,
      ...marketTimeline(settings.datum.current, em.time, { ttlMs: 60_000, tradingMs: 2 * 60_000, resolutionMs: 30 * 60_000 }),
      resolver,
      creator: rt.wallets.creator.address,
    },
    now: em.time,
    ttlMs: 60_000,
    knownScriptResolvers: [fx.Yes.hash, fx.No.hash, fx.Void.hash],
    marketLovelace: DAO_MARKET_LOVELACE,
  });
  await rt.send("creator", create);
  return create.marketId;
}

describe("more follow-ups of the DAO review (emulator)", () => {
  it("--poll all in three polls: the wallet adds the ada the third lock needs; the other polls list marks those voted in", async () => {
    const { em, rt, run, m, id, dao, settings, positionOf } = await daoMarketAt(["creator", "alice", "bob", "resolver", "mm"]);
    for (const who of ["mm", "resolver"] as const) {
      await rt.send(who, createPollParts(rt.ctx, dao, { marketId: id, resolveAfter: m.datum.resolveAfter, position: await positionOf(who), settings, now: em.time, startInMs: 30_000 }));
    }
    expect(await run("dao-advance")).toMatch(/accept poll/);
    em.advanceTo({ time: em.time + 20_000 });
    await run("dao-poll", id, "--start", "30s");
    const polls = pollsForMarket(rt.ctx, dao, id, await listPolls(em, dao));
    expect(polls).toHaveLength(3);
    // bob's position holds the 2 ADA dao-stake gives it, room for two locks; it votes in all three.
    expect((await positionOf("bob")).utxo.output.amount.find((a) => a.unit === "lovelace")!.quantity).toBe("2000000");
    const all = await run("dao-vote", id, "yes", "--as", "bob", "--poll", "all");
    expect(all.match(/bob voted yes on/g)).toHaveLength(3);
    const added = /bob's wallet added (\d+(?:\.\d+)?) ADA to its position: each lock makes the position's datum larger/g;
    const topUps = [...all.matchAll(added)].map((x) => lovelaceOf(x[1]!));
    expect(topUps).toHaveLength(1);
    const bob = await positionOf("bob");
    expect(bob.datum.locks.map((l) => l.proposalId).sort()).toEqual(polls.map((p) => p.id).sort());
    expect(BigInt(bob.utxo.output.amount.find((a) => a.unit === "lovelace")!.quantity)).toBe(2_000_000n + topUps[0]!);
    for (const p of polls) {
      expect((await listVotes(em, dao, p.id)).filter((v) => v.datum.stakeOwner.hash === rt.wallets.bob.pkh)).toHaveLength(1);
    }

    // alice votes by default, then names another poll: the list of the rest marks the one she voted in.
    const first = /in poll ([0-9a-f]{64})/.exec(await run("dao-vote", id, "no", "--as", "alice"))![1]!;
    const [named, left] = polls.map((p) => p.id).filter((p) => p !== first) as [string, string];
    const out = await run("dao-vote", id, "no", "--as", "alice", "--poll", named.slice(0, 12));
    expect(out).toContain(`alice voted no on ${id} in poll ${named}`);
    expect(out).toContain("dao-vote --poll <id> votes in one, --poll all in each that can propose and alice has not voted in:");
    expect(out).toMatch(new RegExp(`\\n  ${first}  Voting, voting until [^;\\n]+; alice voted in it(\\n|$)`));
    expect(out).toMatch(new RegExp(`\\n  ${left}  Voting, voting until [^;\\n]+(\\n|$)`));
    const rest = await run("dao-vote", id, "no", "--as", "alice", "--poll", "all");
    expect(rest.match(/alice voted no on/g)).toHaveLength(1);
    expect(rest).toContain(`in poll ${left}`);
  }, 180_000);

  it("when a later vote fails, the votes that landed are printed, then the error says how many", async () => {
    const { em, rt, run, printed, m, id, dao, settings, positionOf } = await daoMarketAt(["creator", "alice", "mm"]);
    await rt.send("mm", createPollParts(rt.ctx, dao, { marketId: id, resolveAfter: m.datum.resolveAfter, position: await positionOf("mm"), settings, now: em.time, startInMs: 30_000 }));
    await run("dao-advance");
    em.advanceTo({ time: em.time + 20_000 });
    await run("dao-poll", id, "--start", "30s");
    const [early, late] = pollsForMarket(rt.ctx, dao, id, await listPolls(em, dao)).sort((a, b) => pollTimes(a.datum).votingEnd - pollTimes(b.datum).votingEnd);
    // The second vote's transaction is refused.
    const send = rt.send;
    let sent = 0;
    rt.send = async (...a) => {
      if (++sent === 2) throw new Error("Transaction refused: the node is out of sync");
      return send(...a);
    };
    try {
      await expect(run("dao-vote", id, "yes", "--as", "alice", "--poll", "all")).rejects.toThrow(
        `1 of 2 votes landed (each its own transaction); the vote in poll ${short(late!.id)} failed: Transaction refused: the node is out of sync`,
      );
    } finally {
      rt.send = send;
    }
    expect(printed()).toMatch(new RegExp(`^alice voted yes on ${id} in poll ${early!.id} \\(voting until [^)]+\\)\\.\\n  tx: [0-9a-f]{64}$`));
    expect((await listVotes(em, dao, early!.id)).map((v) => v.datum.stakeOwner.hash)).toEqual([rt.wallets.alice.pkh]);
    // A rerun votes in the one left.
    expect(await run("dao-vote", id, "yes", "--as", "alice", "--poll", "all")).toContain(`alice voted yes on ${id} in poll ${late!.id}`);
  }, 180_000);

  it("a position at a stake-variant address: dao-stake sees it, dao-vote votes with it, and it counts in the stake", async () => {
    const { em, rt, run, id, dao } = await daoMarketAt(["creator", "alice"]);
    // The resolver opens a position at the stake script with its own stake key attached; the deployer's key mints the VGOV.
    const variant = serializePlutusScript(dao.stake.script, rt.wallets.resolver.pkh, 0).address;
    const seed = (await rt.wallets.resolver.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
    const open = openPositionParts(dao, { seed, owner: rt.wallets.resolver.pkh, amount: 100n, mintWith: govTokenScript(rt.wallets.deployer.pkh).script });
    await rt.send("resolver", movedTo(open, dao.stake.address, variant), ["deployer"]);
    await expect(run("dao-stake", "5", "--as", "resolver")).rejects.toThrow(/resolver already has a stake position \(100 VGOV\)/);
    const staked = await listPositions(em, dao);
    expect([staked.length, staked.reduce((t, p) => t + p.stake, 0n)]).toEqual([3, 300n]);

    const poll = /Opened poll ([0-9a-f]{64})/.exec(await run("dao-poll", id, "--start", "30s"))![1]!;
    expect(await run("dao-vote", id, "yes", "--as", "resolver")).toContain(`resolver voted yes on ${id} in poll ${poll}`);
    const [after] = await listPositions(em, dao, rt.wallets.resolver.pkh);
    expect(after!.utxo.output.address).toBe(variant);
    expect((await listVotes(em, dao, poll)).map((v) => [v.datum.stakeOwner.hash, v.datum.stake])).toEqual([[rt.wallets.resolver.pkh, 100n]]);
  }, 120_000);

  it("dao-poll refuses a market of the original effects build, and a market the DAO does not resolve", async () => {
    const { em, rt, run, dao } = await daoMarketAt(["creator"], false);
    const original = await originalBuildMarket(rt, em, dao);
    const keyed = /Created market ([0-9a-f]{64})/.exec(await run("market-create", "Will a key say yes?", "--trading", "2m", "--resolution", "30m"))![1]!;
    const event = Math.max(...(await listMarkets(em, rt.scripts)).map((x) => x.datum.resolveAfter));
    em.advanceTo({ time: event + 1000 });
    await expect(run("dao-poll", original, "--start", "30s")).rejects.toThrow(
      `Market ${original} names the original build of the effect scripts. dao-poll opens polls with the current build's effects`,
    );
    await expect(run("dao-poll", keyed, "--start", "30s")).rejects.toThrow(`Market ${keyed} is not resolved by this DAO`);
    expect(await listPolls(em, dao)).toEqual([]);
  }, 120_000);
});

describe("dao-poll's own lock (emulator)", () => {
  it("a position that voted in two polls opens a third: the wallet adds the ada its draft lock needs, and dao-poll says how much", async () => {
    const { em, rt, run, m, id, dao, settings, positionOf } = await daoMarketAt(["creator", "bob", "resolver", "mm"]);
    for (const who of ["mm", "resolver"] as const) {
      await rt.send(who, createPollParts(rt.ctx, dao, { marketId: id, resolveAfter: m.datum.resolveAfter, position: await positionOf(who), settings, now: em.time, startInMs: 30_000 }));
    }
    expect(await run("dao-advance")).toMatch(/accept poll/);
    // bob's 2 ADA hold two locks: its two votes add none.
    expect(await run("dao-vote", id, "yes", "--as", "bob", "--poll", "all")).not.toMatch(/wallet added/);
    const before = await positionOf("bob");
    expect(before.datum.locks).toHaveLength(2);
    expect(before.utxo.output.amount.find((a) => a.unit === "lovelace")!.quantity).toBe("2000000");

    // The poll it opens puts a third lock on it.
    const out = await run("dao-poll", id, "--as", "bob", "--start", "30s");
    const added = /^ {2}bob's wallet added (\d+(?:\.\d+)?) ADA to its position: each lock makes the position's datum larger\.$/m.exec(out);
    expect(added).not.toBeNull();
    expect(out.split("\n").slice(0, 4).join("\n")).toMatch(
      new RegExp(`^Opened poll [0-9a-f]{64} on ${id} as bob\\.\\n  tx: [0-9a-f]{64}\\n  bob's wallet added [\\d.]+ ADA[^\\n]+\\nAccepted it: `),
    );
    const after = await positionOf("bob");
    expect(after.datum.locks).toHaveLength(3);
    expect(BigInt(after.utxo.output.amount.find((a) => a.unit === "lovelace")!.quantity)).toBe(2_000_000n + lovelaceOf(added![1]!));
    expect(pollsForMarket(rt.ctx, dao, id, await listPolls(em, dao))).toHaveLength(3);
  }, 180_000);
});
