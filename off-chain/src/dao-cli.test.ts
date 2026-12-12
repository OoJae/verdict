// The DAO commands of verdict-cli.ts on the TxEmulator, run exactly as from
// the shell: dao-deploy, dao-stake, market-create --dao, dao-poll, dao-vote,
// dao-polls and the dao-advance keeper, through to the market proposed by
// its poll; then a keeper round in which one poll's step fails and tallies
// go in batches. Then the 2026-12-12 venue review's DAO findings: a decoy
// poll, a poll and a ballot at stake-variant addresses, and a poll's opener
// voting in it. `runtimeFromEnv` is an emulator runtime, and the DAO record
// goes to a temporary directory, so nothing is written under deployments/.

import { ready } from "@cardano-sdk/crypto";
import { MeshWallet, serializePlutusScript, TxBuilder, type TxPart } from "@meshsdk/core";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { describe, expect, it, vi } from "vitest";

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { type Connection, DEPLOYMENTS_DIR as dir, deployOn, roleWallets, runtimeFromEnv, runtimeOn } from "./deploy-node.js";
import type { ChainProvider } from "./node.js";
import { runVerdictCommand } from "./verdict-cli.js";
import {
  type Action,
  createPollParts,
  listMarkets,
  listPolls,
  listPositions,
  listVotes,
  pollsForMarket,
  pollTimes,
  type PollUtxo,
  readDaoSettings,
  votePollParts,
} from "./verdict/index.js";
import { flat } from "./verdict/mutate.testkit.js";
import { choosePolls, daoRound, requireDao } from "./dao-node.js";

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
  return { em, rt, run };
}

describe("DAO commands (emulator)", () => {
  it("deploy, stake, a DAO-resolved market, a poll, votes, and the keeper proposes the winner", async () => {
    const { em, rt, run } = await setup();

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
    for (const q of ["First?", "Second?"]) await run("market-create", q, "--dao", "--trading", "2m", "--resolution", "30m");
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

    // The round's first transaction is refused: that poll is reported as an alert, the other ends its voting.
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

/** A deployed DAO (1-minute drafts, 3-minute voting and tally), `stakers` with 100 VGOV each, and one DAO-resolved market at its event. */
async function daoMarketAt(stakers: string[]) {
  const s = await setup();
  await s.run("dao-deploy", "--draft", "1m", "--voting", "3m", "--tally", "3m");
  for (const who of stakers) await s.run("dao-stake", "100", "--as", who);
  await s.run("market-create", "Will the DAO say yes?", "--dao", "--trading", "2m", "--resolution", "30m");
  const [m] = await listMarkets(s.em, s.rt.scripts);
  s.em.advanceTo({ time: m!.datum.resolveAfter + 1000 });
  const dao = requireDao("devnet", dir);
  const settings = (await readDaoSettings(s.em, dao))!;
  const positionOf = async (who: "mm" | "bob") => (await listPositions(s.em, dao, s.rt.wallets[who].pkh))[0]!;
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
    const at = (id: string, startTime: number, kind: "Draft" | "Voting") =>
      ({
        id,
        datum: {
          startTime,
          timingConfig: { draftLength: 60_000, votingLength: 180_000, tallyLength: 180_000 },
          status: kind === "Draft" ? { kind, cosigningStake: 1n } : { kind },
        },
      }) as unknown as PollUtxo;
    const polls = [at("aa01", 0, "Voting"), at("aa02", 1000, "Voting"), at("bb03", 0, "Draft")];
    expect(() => choosePolls(polls, 10_000, "aa")).toThrow(/aa starts 2 polls on this market: aa01… \(Voting\), aa02… \(Voting\)/);
    expect(choosePolls(polls, 10_000, "AA02").map((p) => p.id)).toEqual(["aa02"]);
    expect(() => choosePolls(polls, 10_000, "nope")).toThrow(/--poll takes a poll id/);
    expect(() => choosePolls([polls[2]!], 10_000)).toThrow(/No poll on this market is taking votes: bb03… \(Draft\)/);
    expect(() => choosePolls([], 10_000, "all")).toThrow(/No poll is open on this market/);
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
