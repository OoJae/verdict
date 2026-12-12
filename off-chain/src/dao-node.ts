// The DAO side of DAO-resolved markets (L2), for the CLI: the DAO record in
// deployments/<network>.dao.json, its deploy, staking, polls and votes, and
// a keeper round that moves every poll along as its windows open.
//
// Every step but staking, opening a poll and voting is permissionless, so
// the keeper can run as any funded role.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { DEPLOYMENTS_DIR, type Role, ROLES, type VerdictRuntime } from "./deploy-node.js";
import {
  acceptPollParts,
  adminAuth,
  atStakeVariant,
  authParts,
  closePollParts,
  createPollParts,
  type DaoParams,
  daoScripts,
  type DaoSettingsUtxo,
  type DaoScripts,
  endVotingParts,
  getMarket,
  GOV_NAME,
  govTokenScript,
  launchDaoParts,
  listMarkets,
  listPolls,
  listPositions,
  listVotes,
  type MarketUtxo,
  openPositionParts,
  type Outcome,
  pollPhase,
  pollsForMarket,
  POLL_START_MS,
  pollTimes,
  pollWinner,
  type PollUtxo,
  pruneLocksParts,
  readDaoSettings,
  resolveByPollParts,
  tallyPollParts,
  votePollParts,
} from "./verdict/index.js";

export type DaoRules = {
  thresholds: { create: bigint; cosign: bigint; accept: bigint; vote: bigint; execute: bigint };
  timings: { draftLength: number; votingLength: number; tallyLength: number };
};

export type DaoRecord = {
  network: string;
  params: DaoParams;
  /** The key whose `sig` policy mints the demo governance token (VGOV). */
  govKeyHash: string;
  rules: { thresholds: Record<keyof DaoRules["thresholds"], string>; timings: DaoRules["timings"] };
  hashes: { settings: string; stake: string; proposal: string; vote: string };
  addresses: { settings: string; stake: string; proposal: string; vote: string };
  settingsNftUnit: string;
  stakeUnit: string;
  txs: { launch?: string };
};

/** Preprod defaults: 1 VGOV opens or votes; a winner needs 150 (two of three 100-VGOV voters). */
export const DEFAULT_DAO_RULES: DaoRules = {
  thresholds: { create: 1n, cosign: 1n, accept: 1n, vote: 1n, execute: 150n },
  timings: { draftLength: 2 * 60_000, votingLength: 6 * 60_000, tallyLength: 6 * 60_000 },
};

export function daoPath(network: string, dir = DEPLOYMENTS_DIR): string {
  return join(dir, `${network}.dao.json`);
}

export function loadDaoRecord(network: string, dir = DEPLOYMENTS_DIR): DaoRecord | null {
  const path = daoPath(network, dir);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as DaoRecord) : null;
}

export function saveDaoRecord(rec: DaoRecord, dir = DEPLOYMENTS_DIR): void {
  const path = daoPath(rec.network, dir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(rec, null, 2)}\n`);
}

/** Rebuild the DAO's scripts from its record, and check every hash and address. */
export function daoFromRecord(rec: DaoRecord): DaoScripts {
  const dao = daoScripts(rec.params);
  for (const k of ["settings", "stake", "proposal", "vote"] as const) {
    if (dao[k].hash !== rec.hashes[k] || dao[k].address !== rec.addresses[k]) {
      throw new Error(`${rec.network}.dao.json: the ${k} script does not match its recorded hash`);
    }
  }
  return dao;
}

export function requireDao(network: string, dir = DEPLOYMENTS_DIR): DaoScripts {
  const rec = loadDaoRecord(network, dir);
  if (!rec) throw new Error(`No DAO on ${network}: run dao-deploy first`);
  return daoFromRecord(rec);
}

type Utxoish = { output: { amount: { unit: string }[]; scriptRef?: string | null } };
const ADA_ONLY = (u: Utxoish) => u.output.amount.length === 1 && !u.output.scriptRef;

/** A seed to spend: ADA-only if there is one, else any UTxO without a reference script (its tokens return as change). */
function seedOf<T extends Utxoish>(utxos: T[]): T | undefined {
  return utxos.find(ADA_ONLY) ?? utxos.find((u) => !u.output.scriptRef);
}

/**
 * Launch the DAO's Settings, governed by A_ns (a1 + a2 sign), with VGOV
 * (minted by the deployer's key) as the stake token. Idempotent: the record
 * is written before submitting, and a rerun reuses its seed.
 */
export async function deployDao(
  rt: VerdictRuntime,
  rules: DaoRules = DEFAULT_DAO_RULES,
  dir = DEPLOYMENTS_DIR,
  log: (m: string) => void = () => {},
): Promise<DaoRecord> {
  let rec = loadDaoRecord(rt.network, dir);
  if (rec) {
    const dao = daoFromRecord(rec);
    if (await readDaoSettings(rt.provider, dao)) {
      log(`The DAO is already on ${rt.network}.`);
      return rec;
    }
  }
  const deployer = rt.wallets.deployer;
  const utxos = await deployer.wallet.getUtxos();
  let seed = rec ? utxos.find((u) => u.input.txHash === rec!.params.settingsSeed.txHash && u.input.outputIndex === rec!.params.settingsSeed.outputIndex) : undefined;
  if (rec && !seed) throw new Error(`The recorded DAO seed is spent but its Settings are not on chain; remove ${daoPath(rt.network, dir)} to start over`);
  seed ??= seedOf(utxos);
  if (!seed) throw new Error("The deployer has no UTxO to seed the DAO's Settings");
  const gov = govTokenScript(deployer.pkh);
  const params: DaoParams = {
    networkId: rt.scripts.params.networkId,
    stakeToken: { policy: gov.policy, name: GOV_NAME },
    settingsSeed: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
    settingsAuth: { kind: "script", hash: rt.scripts.aNs.hash },
    applyDelay: rt.scripts.params.smApplyDelay,
  };
  const dao = daoScripts(params);
  const str = (t: DaoRules["thresholds"]) =>
    Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v.toString()])) as DaoRecord["rules"]["thresholds"];
  rec = {
    network: rt.network,
    params,
    govKeyHash: deployer.pkh,
    rules: { thresholds: str(rules.thresholds), timings: rules.timings },
    hashes: { settings: dao.settings.hash, stake: dao.stake.hash, proposal: dao.proposal.hash, vote: dao.vote.hash },
    addresses: { settings: dao.settings.address, stake: dao.stake.address, proposal: dao.proposal.address, vote: dao.vote.address },
    settingsNftUnit: dao.settings.nftUnit,
    stakeUnit: gov.unit,
    txs: {},
  };
  saveDaoRecord(rec, dir);
  const signers = [rt.wallets.a1.pkh, rt.wallets.a2.pkh];
  const built = await rt.send(
    "deployer",
    launchDaoParts(dao, { seed, rules, auth: [authParts(rt.ctx, adminAuth(rt.ctx, signers))] }),
    ["a1", "a2"],
  );
  rec.txs.launch = built.txHash;
  saveDaoRecord(rec, dir);
  log(`Launched the DAO's Settings: ${built.txHash}`);
  return rec;
}

/** Open a stake position of `amount` VGOV for `who`; the deployer's key mints the tokens in the same transaction. */
export async function stakeVgov(rt: VerdictRuntime, dao: DaoScripts, who: Role, amount: bigint): Promise<string> {
  const rec = loadDaoRecord(rt.network);
  if (!rec) throw new Error("No DAO record");
  const existing = await listPositions(rt.provider, dao, rt.wallets[who].pkh);
  if (existing.length > 0) throw new Error(`${who} already has a stake position (${existing[0]!.stake} VGOV)`);
  const seed = seedOf(await rt.wallets[who].wallet.getUtxos());
  if (!seed) throw new Error(`${who} has no UTxO to seed a stake position`);
  const gov = govTokenScript(rec.govKeyHash);
  const signers: Role[] = rec.govKeyHash === rt.wallets[who].pkh ? [] : ["deployer"];
  const built = await rt.send(who, openPositionParts(dao, { seed, owner: rt.wallets[who].pkh, amount, mintWith: gov.script }), signers);
  return built.txHash;
}

/** The role whose key is `hash`, if any. */
function roleOfKey(rt: VerdictRuntime, hash: string): Role | undefined {
  return ROLES.find((r) => rt.wallets[r].pkh === hash.toLowerCase());
}

/** A market's polls, ordered by the end of their voting, soonest at the head. */
async function marketPolls(rt: VerdictRuntime, dao: DaoScripts, marketId: string): Promise<PollUtxo[]> {
  const ps = pollsForMarket(rt.ctx, dao, marketId, await listPolls(rt.provider, dao));
  return ps.sort((a, b) => pollTimes(a.datum).votingEnd - pollTimes(b.datum).votingEnd);
}

/** One poll by id, once its transaction is visible. */
async function pollById(rt: VerdictRuntime, dao: DaoScripts, id: string): Promise<PollUtxo> {
  const p = (await listPolls(rt.provider, dao)).find((x) => x.id === id);
  if (!p) throw new Error(`Poll ${id} is not visible on chain yet; rerun in a moment`);
  return p;
}

/**
 * The polls to vote in, among a market's `polls` (ordered by `marketPolls`):
 * `pick` is a poll id or the start of one, or "all" for every poll taking
 * votes. Without `pick`, the poll taking votes whose voting ends soonest.
 *
 * Anyone with the DAO's `create` threshold can open a poll, so a market may
 * have several, a decoy among them. Whichever ends with a winner earliest
 * proposes, so the default is the one whose voting ends soonest. A position
 * may vote in every poll at once: the library freezes the largest of its
 * locks, not their sum.
 */
export function choosePolls(polls: PollUtxo[], now: number, pick?: string): PollUtxo[] {
  const voting = polls.filter((p) => pollPhase(p.datum, now) === "Voting");
  const list = (ps: PollUtxo[]) => ps.map((p) => `${p.id.slice(0, 16)}… (${pollPhase(p.datum, now)})`).join(", ");
  if (pick === undefined || pick === "all") {
    if (voting.length === 0) {
      throw new Error(polls.length === 0 ? "No poll is open on this market" : `No poll on this market is taking votes: ${list(polls)}`);
    }
    return pick === "all" ? voting : [voting[0]!];
  }
  const prefix = pick.toLowerCase();
  if (!/^[0-9a-f]+$/.test(prefix)) throw new Error(`--poll takes a poll id, the start of one, or "all"; got "${pick}"`);
  const found = polls.filter((p) => p.id.startsWith(prefix));
  if (found.length === 0) throw new Error(`No poll on this market starts with ${prefix}${polls.length ? `; its polls: ${list(polls)}` : ""}`);
  if (found.length > 1) throw new Error(`${prefix} starts ${found.length} polls on this market: ${list(found)}. Give more of the id`);
  return found;
}

/** Open a poll on a DAO-resolved market from `who`'s position, then accept it. `others`: the market's other polls. */
export async function openPoll(
  rt: VerdictRuntime,
  dao: DaoScripts,
  who: Role,
  marketId: string,
  startInMs = POLL_START_MS,
): Promise<{ pollId: string; create: string; accept: string; poll: PollUtxo; others: PollUtxo[] }> {
  const [position] = await listPositions(rt.provider, dao, rt.wallets[who].pkh);
  if (!position) throw new Error(`${who} has no stake position: open one with dao-stake`);
  const settings = await readDaoSettings(rt.provider, dao);
  if (!settings) throw new Error("The DAO's Settings are not on chain");
  const market = await getMarket(rt.provider, rt.ctx.scripts, marketId);
  if (!market) throw new Error(`Market ${marketId} is not on chain`);
  const create = createPollParts(rt.ctx, dao, {
    marketId,
    resolveAfter: market.datum.resolveAfter,
    position,
    settings,
    now: await rt.now(),
    startInMs,
  });
  const c = await rt.send(who, create);
  const draft = await pollById(rt, dao, create.pollId);
  const a = await rt.send(who, acceptPollParts(rt.ctx, dao, { poll: draft, now: await rt.now() }));
  const poll = await pollById(rt, dao, create.pollId);
  const others = (await marketPolls(rt, dao, marketId)).filter((p) => p.id !== poll.id);
  return { pollId: create.pollId, create: c.txHash, accept: a.txHash, poll, others };
}

export type CastVote = {
  poll: PollUtxo;
  txHash: string;
  /** The transaction that pruned the position's expired lock on this poll before the vote (its opener's or a cosigner's). */
  pruned?: string;
};

/**
 * Vote `who`'s whole stake in the market's polls `pick` names (see
 * `choosePolls`). A position that opened or cosigned a poll prunes its expired
 * draft lock on it beforehand, in a transaction of its own. `others`: the
 * market's polls not voted in.
 */
export async function castVote(
  rt: VerdictRuntime,
  dao: DaoScripts,
  who: Role,
  marketId: string,
  option: Outcome,
  pick?: string,
): Promise<{ votes: CastVote[]; others: PollUtxo[] }> {
  const polls = await marketPolls(rt, dao, marketId);
  const chosen = choosePolls(polls, await rt.now(), pick);
  const owner = rt.wallets[who].pkh;
  const positionOf = async () => {
    const [p] = await listPositions(rt.provider, dao, owner);
    if (!p) throw new Error(`${who} has no stake position: open one with dao-stake`);
    return p;
  };
  let position = await positionOf();
  const settings = await readDaoSettings(rt.provider, dao);
  if (!settings) throw new Error("The DAO's Settings are not on chain");
  const votes: CastVote[] = [];
  for (const poll of chosen) {
    let now = await rt.now();
    const lock = position.datum.locks.find((l) => l.proposalId === poll.id);
    let pruned: string | undefined;
    if (lock && lock.unlockTime < pollTimes(poll.datum).votingEnd && lock.unlockTime <= now) {
      pruned = (await rt.send(who, pruneLocksParts(rt.ctx, dao, { position, now }))).txHash;
      position = await positionOf();
      now = await rt.now();
    }
    const built = await rt.send(who, votePollParts(rt.ctx, dao, { poll, position, option, settings, now }));
    votes.push({ poll, txHash: built.txHash, ...(pruned && { pruned }) });
    // The vote spent the position; the next poll needs the one it wrote.
    if (poll !== chosen.at(-1)) position = await positionOf();
  }
  return { votes, others: polls.filter((p) => !chosen.includes(p)) };
}

export type DaoEvent = {
  pollId: string;
  marketId?: string;
  action: string;
  outcome?: Outcome;
  txHash?: string;
  note?: string;
  /** "alert": a step that failed, for an operator to look at. */
  level?: "alert";
};

/**
 * The most votes one tally transaction counts. Each vote runs the vote
 * validator, whose cost grows with the number of votes spent beside it: on
 * the emulator's preprod limits 10 votes take 44% of the memory and 77% of
 * the size a transaction may use, 16 take 89% of the memory, and 20 do not
 * fit. A batch that does not fit is halved (`pollStep`).
 */
export const TALLY_BATCH = 10;

/** The market each poll is about (among this deployment's markets). */
async function marketsByPoll(rt: VerdictRuntime, dao: DaoScripts, polls: PollUtxo[]): Promise<Map<string, MarketUtxo>> {
  const out = new Map<string, MarketUtxo>();
  for (const m of await listMarkets(rt.provider, rt.scripts)) {
    for (const p of pollsForMarket(rt.ctx, dao, m.datum.marketId, polls)) out.set(p.id, m);
  }
  return out;
}

/**
 * One keeper round over every poll, the earliest deadline first: accept a
 * draft, end voting, tally (in batches of `tallyBatch` votes), then end the
 * poll and propose its winner (or close it when it has none, or when its
 * market can no longer take a proposal). Each step is permissionless;
 * `payer` pays the fees. A poll whose step fails is reported (an alert) and
 * the round goes on with the next. A poll at a stake-variant address
 * (`atStakeVariant`) is reported too (a watch event), every round.
 */
export async function daoRound(
  rt: VerdictRuntime,
  dao: DaoScripts,
  payer: Role,
  opts: { tallyBatch?: number } = {},
): Promise<DaoEvent[]> {
  const events: DaoEvent[] = [];
  const polls = await listPolls(rt.provider, dao);
  const markets = await marketsByPoll(rt, dao, polls);
  const settings = await readDaoSettings(rt.provider, dao);
  const start = await rt.now();
  // When each poll's next step stops being possible.
  const deadline = (poll: PollUtxo): number => {
    const t = pollTimes(poll.datum);
    switch (pollPhase(poll.datum, start)) {
      case "Draft":
        return t.draftEnd;
      case "VotingClosed":
      case "Tally":
        return t.tallyEnd;
      case "Ended":
        return markets.get(poll.id)?.datum.resolutionTimeout ?? Number.MAX_SAFE_INTEGER;
      default:
        return Number.MAX_SAFE_INTEGER;
    }
  };
  const ordered = [...polls].sort((a, b) => deadline(a) - deadline(b));
  for (const poll of ordered) {
    const base = { pollId: poll.id, marketId: markets.get(poll.id)?.datum.marketId };
    // Moved along like any other poll, since it can resolve its market; said each round so an operator sees it.
    if (atStakeVariant(poll.utxo, dao.proposal)) {
      events.push({ ...base, action: "watch", note: `at a stake-variant address, ${poll.utxo.output.address}` });
    }
    try {
      await pollStep(rt, dao, payer, poll, markets.get(poll.id), settings, opts.tallyBatch ?? TALLY_BATCH, events);
    } catch (e) {
      const why = (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 300);
      events.push({ ...base, action: "failed", level: "alert", note: why });
    }
  }
  return events;
}

/** Take the step one poll is due for (see `daoRound`), pushing what it did to `events`. */
async function pollStep(
  rt: VerdictRuntime,
  dao: DaoScripts,
  payer: Role,
  poll: PollUtxo,
  market: MarketUtxo | undefined,
  settings: DaoSettingsUtxo | null,
  tallyBatch: number,
  events: DaoEvent[],
): Promise<void> {
  const now = await rt.now();
  const d = poll.datum;
  const base = { pollId: poll.id, marketId: market?.datum.marketId };
  switch (pollPhase(d, now)) {
    case "Draft": {
      if (d.status.kind === "Draft" && d.status.cosigningStake >= d.thresholds.accept) {
        const b = await rt.send(payer, acceptPollParts(rt.ctx, dao, { poll, now }));
        events.push({ ...base, action: "accept", txHash: b.txHash });
      }
      break;
    }
    case "VotingClosed": {
      const b = await rt.send(payer, endVotingParts(rt.ctx, dao, { poll, now }));
      events.push({ ...base, action: "end-voting", txHash: b.txHash });
      break;
    }
    case "Tally": {
      if (!settings) break;
      // A role's own key is refunded to its wallet; any other staker (a script too) to its enterprise address.
      const addressOf = (c: { kind: string; hash: string }) => {
        const r = c.kind === "key" ? roleOfKey(rt, c.hash) : undefined;
        return r ? rt.wallets[r].address : undefined;
      };
      let current = poll;
      let votes = await listVotes(rt.provider, dao, poll.id);
      let size = Math.max(1, tallyBatch);
      while (votes.length > 0) {
        const batch = votes.slice(0, size);
        let b;
        try {
          b = await rt.send(payer, tallyPollParts(rt.ctx, dao, { poll: current, votes: batch, settings, now: await rt.now(), addressOf }));
        } catch (e) {
          // Votes that do not fit one transaction (its size or budget): try half as many.
          if (batch.length === 1) throw e;
          size = Math.ceil(batch.length / 2);
          continue;
        }
        events.push({ ...base, action: "tally", note: `${batch.length} vote(s)`, txHash: b.txHash });
        if (batch.length === votes.length) break;
        // The next batch spends the poll this one wrote; if the provider does not show it yet, the next round goes on.
        const next = (await listPolls(rt.provider, dao)).find((p) => p.id === poll.id);
        const same = next && next.utxo.input.txHash === current.utxo.input.txHash && next.utxo.input.outputIndex === current.utxo.input.outputIndex;
        if (!next || same) break;
        current = next;
        votes = await listVotes(rt.provider, dao, poll.id);
      }
      break;
    }
    case "Ended": {
      const w = pollWinner(d);
      if (!w) {
        const b = await rt.send(payer, closePollParts(rt.ctx, dao, { poll, now }));
        events.push({ ...base, action: "close", note: "no winner", txHash: b.txHash });
        break;
      }
      if (!market) {
        events.push({ ...base, action: "skip", note: "its market is not on chain" });
        break;
      }
      const md = market.datum;
      if (md.status.kind === "Open" && now <= md.resolutionTimeout) {
        const r = resolveByPollParts(rt.ctx, dao, { market, poll, now });
        const b = await rt.send(payer, r);
        events.push({ ...base, action: "end+propose", outcome: r.outcome, txHash: b.txHash });
      } else {
        const b = await rt.send(payer, closePollParts(rt.ctx, dao, { poll, market, now }));
        events.push({ ...base, action: "close", outcome: w.outcome, note: "the market can no longer take a proposal", txHash: b.txHash });
      }
      break;
    }
    default:
      break;
  }
}
