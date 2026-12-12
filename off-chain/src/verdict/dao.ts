// DAO-resolved markets (L2): a ContractsLibrary DAO whose polls resolve
// Verdict markets through `resolve_effect` (spec §5 resolve_effect).
//
// A DAO-resolved market names `PerOutcome { yes, no, void }` as its resolver,
// one resolve_effect instance per side. A poll on it lists those three
// hashes as its options. When the poll ends, one transaction burns the
// proposal (EndProposal { winner }), runs the winning effect as a withdraw-0,
// and proposes that side on the market: the withdrawal is both the DAO's
// "execute the winner" and the market's resolver authorization.
//
// The DAO itself is the library's (stake, proposal and vote validators, with
// thresholds and phase lengths in a Settings instance). Nothing here changes
// a Verdict hash. Pure and browser-safe: no I/O beyond the IFetcher readers.

import {
  type IFetcher,
  mint,
  minCoin,
  type NativeScript,
  type PartEntry,
  type PlutusScript,
  referenceInput,
  resolveNativeScriptHash,
  resolveScriptHash,
  serializeAddressObj,
  pubKeyAddress,
  scriptAddress,
  serializePlutusScript,
  type TxPart,
  type UTxO,
} from "@meshsdk/core";
import {
  acceptDraftParts,
  createProposalParts,
  createStakePositionParts,
  type DaoSettings,
  daoSettingsToData,
  depositParts,
  endProposalParts,
  endVotingStageParts,
  launchParts,
  nftNameFromRef,
  type ProposalDatum,
  type ProposalThresholds,
  type ProposalTimingConfig,
  proposalScript,
  registerWithdrawalScript,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  slotStart,
  type StakePositionDatum,
  stakeScript,
  tallyParts,
  type VoteDatum,
  voteParts,
  voteScript,
} from "@contracts-library/meshjs";

import {
  type DecodeError,
  decodeDaoSettings,
  decodeProposalDatum,
  decodeStakePositionDatum,
  decodeVoteDatum,
  type PlutusJson,
  settingsCurrent,
} from "./codec.js";
import {
  type Action,
  createMarketParts,
  DEFAULT_COINS_PER_UTXO_SIZE,
  DEFAULT_TTL_MS,
  FROM_SLACK_MS,
  lowerBound,
  proposeResolutionParts,
  upperBound,
  type VerdictContext,
} from "./parts.js";
import { paymentScriptOf, scriptTokenUtxos } from "./credential.js";
import { type MarketUtxo, quantityOf } from "./readers.js";
import { daoEffects, daoResolver, EFFECT_VERSIONS, type EffectVersion } from "./scripts.js";
import type { Credential, OutRef, Outcome } from "./types.js";

/** Asset name of the demo governance token, hex of "VGOV". */
export const GOV_NAME = "56474f56";

/** Lovelace locked with a DAO-resolved market's beacon (its resolver datum is larger). */
export const DAO_MARKET_LOVELACE = 4_000_000n;

/** Poll options, in the order a DAO-resolved market's polls list them. */
export const POLL_OPTIONS: Outcome[] = ["Yes", "No", "Void"];

/**
 * How far ahead a new poll starts by default. The start is also the create
 * transaction's upper validity bound, so it must leave room for the
 * transaction to reach a block: on preprod a one-minute window expired.
 */
export const POLL_START_MS = 4 * 60_000;

export type DaoParams = {
  networkId: 0 | 1;
  /** The token staked to vote (a native asset). */
  stakeToken: { policy: string; name: string };
  /** The UTxO the DAO Settings launch spends, which makes its NFT unique. */
  settingsSeed: OutRef;
  /** Who may propose and apply changes to the thresholds and phase lengths. */
  settingsAuth: Credential;
  applyDelay: number;
};

type Located = { script: PlutusScript; hash: string; address: string };

export type DaoScripts = {
  params: DaoParams;
  settings: Located & { nftUnit: string };
  stake: Located;
  proposal: Located;
  vote: Located;
};

const located = (script: PlutusScript, networkId: number): Located => ({
  script,
  hash: resolveScriptHash(script.code, "V3"),
  address: serializePlutusScript(script, undefined, networkId).address,
});

/**
 * Instantiate the DAO: Settings before the rest (its policy parameterizes the three
 * validators), then stake, proposal and vote. The proposal hash is what each
 * market's resolve_effect instances are bound to.
 */
export function daoScripts(p: DaoParams): DaoScripts {
  const settings = located(
    settingsScript({
      seedUtxo: { txHash: p.settingsSeed.txHash, outputIndex: p.settingsSeed.outputIndex },
      proposeAuth: p.settingsAuth,
      applyAuth: p.settingsAuth,
      applyDelay: p.applyDelay,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    }),
    p.networkId,
  );
  const vp = {
    stakeTokenPolicy: p.stakeToken.policy,
    stakeTokenName: p.stakeToken.name,
    settingsPolicy: settings.hash,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
  return {
    params: p,
    settings: { ...settings, nftUnit: settings.hash + SETTINGS_TOKEN_NAME },
    stake: located(stakeScript(vp), p.networkId),
    proposal: located(proposalScript(vp), p.networkId),
    vote: located(voteScript(vp), p.networkId),
  };
}

/** The demo governance token: a native `sig(key)` policy, so only that key mints it. */
export function govTokenScript(keyHash: string): { script: NativeScript; policy: string; unit: string } {
  const script: NativeScript = { type: "sig", keyHash };
  const policy = resolveNativeScriptHash(script);
  return { script, policy, unit: policy + GOV_NAME };
}

/** The DAO's thresholds and phase lengths, with its own validator hashes. */
export function daoSettingsOf(
  dao: DaoScripts,
  rules: { thresholds: ProposalThresholds; timings: ProposalTimingConfig },
): DaoSettings {
  return {
    ...rules,
    stakeValidator: dao.stake.hash,
    proposalValidator: dao.proposal.hash,
    voteValidator: dao.vote.hash,
  };
}

// ------------------------------------------------------------------ readers

export type DaoSettingsUtxo = { utxo: UTxO; settings: DaoSettings };
export type PollUtxo = { utxo: UTxO; id: string; datum: ProposalDatum };
export type PositionUtxo = { utxo: UTxO; id: string; datum: StakePositionDatum; stake: bigint };
export type VoteUtxo = { utxo: UTxO; datum: VoteDatum };

const hasUnit = (u: UTxO, unit: string) => u.output.amount.some((a) => a.unit === unit && BigInt(a.quantity) === 1n);

/** The one token under `policy` in `u`, or null. */
function nftUnder(u: UTxO, policy: string): string | null {
  const names = u.output.amount.filter((a) => a.unit.startsWith(policy) && a.unit.length > 56);
  return names.length === 1 && names[0]!.quantity === "1" ? names[0]!.unit.slice(56) : null;
}

function decoded<T>(u: UTxO, f: (d: PlutusJson | string) => T): T | null {
  if (!u.output.plutusData) return null;
  try {
    return f(u.output.plutusData);
  } catch (e) {
    if ((e as DecodeError).name === "DecodeError") return null;
    throw e;
  }
}

export async function readDaoSettings(fetcher: IFetcher, dao: DaoScripts): Promise<DaoSettingsUtxo | null> {
  const utxos = await fetcher.fetchAddressUTxOs(dao.settings.address, dao.settings.nftUnit);
  for (const u of utxos) {
    if (!hasUnit(u, dao.settings.nftUnit)) continue;
    const settings = decoded(u, (d) => decodeDaoSettings(settingsCurrent(d)));
    if (settings) return { utxo: u, settings };
  }
  return null;
}

/** Whether `script` locks `u`: at its own address, or at the same payment credential with any stake part. */
const lockedBy = (u: UTxO, script: { hash: string; address: string }) =>
  u.output.address === script.address || paymentScriptOf(u.output.address) === script.hash;

/**
 * Whether `u` is locked by `script` at an address with a stake part, not at
 * the DAO's own address for it. The DAO's validators and resolve_effect check
 * only the payment credential, so such a poll or ballot counts like any other;
 * it only escapes a reader that looks at the DAO's address alone.
 */
export function atStakeVariant(u: UTxO, script: { hash: string; address: string }): boolean {
  return u.output.address !== script.address && paymentScriptOf(u.output.address) === script.hash;
}

/**
 * The UTxOs `script` locks that hold one of its own tokens: its own address,
 * read as always, then every address with its payment credential (see
 * ./credential.ts). Each poll, ballot or position is listed once, by the
 * token it holds. One that moved between the two reads is in both, at its
 * old UTxO and its new one, and the credential read, made second, has the
 * new one. A UTxO only the address read lists is kept, in case the
 * credential read missed it.
 */
async function lockedUtxos(fetcher: IFetcher, script: { hash: string; address: string }): Promise<UTxO[]> {
  const own = await fetcher.fetchAddressUTxOs(script.address);
  const all = await scriptTokenUtxos(fetcher, script.hash);
  const key = (u: UTxO) => nftUnder(u, script.hash) ?? `${u.input.txHash}#${u.input.outputIndex}`;
  const newer = new Map(all.map((u) => [key(u), u]));
  const seen = new Set<string>();
  const out: UTxO[] = [];
  for (const u of [...own, ...all]) {
    const k = key(u);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(newer.get(k) ?? u);
  }
  return out;
}

export function asPoll(u: UTxO, dao: DaoScripts): PollUtxo | null {
  if (!lockedBy(u, dao.proposal)) return null;
  const id = nftUnder(u, dao.proposal.hash);
  const datum = id === null ? null : decoded(u, decodeProposalDatum);
  return id !== null && datum ? { utxo: u, id, datum } : null;
}

/**
 * Every poll of the DAO, wherever the proposal script locks it: the library
 * accepts a poll at its address with any stake part attached (`atStakeVariant`).
 * The fetcher must list by payment credential (`scriptTokenUtxos`).
 */
export async function listPolls(fetcher: IFetcher, dao: DaoScripts): Promise<PollUtxo[]> {
  const utxos = await lockedUtxos(fetcher, dao.proposal);
  return utxos.map((u) => asPoll(u, dao)).filter((p): p is PollUtxo => p !== null);
}

/**
 * The DAO's stake positions (of `owner`, a key hash, when given), wherever
 * the stake script locks them: a position at its address with any stake part
 * attached votes and is counted like any other (as for `listPolls`).
 */
export async function listPositions(fetcher: IFetcher, dao: DaoScripts, owner?: string): Promise<PositionUtxo[]> {
  const unit = dao.params.stakeToken.policy + dao.params.stakeToken.name;
  const utxos = await lockedUtxos(fetcher, dao.stake);
  const out: PositionUtxo[] = [];
  for (const u of utxos) {
    const id = nftUnder(u, dao.stake.hash);
    const datum = id === null ? null : decoded(u, decodeStakePositionDatum);
    if (id === null || !datum) continue;
    if (owner && !(datum.owner.kind === "key" && datum.owner.hash === owner.toLowerCase())) continue;
    out.push({ utxo: u, id, datum, stake: quantityOf(u, unit) });
  }
  return out;
}

/** The ballots cast in a poll and not yet counted, wherever the vote script locks them (as for `listPolls`). */
export async function listVotes(fetcher: IFetcher, dao: DaoScripts, pollId: string): Promise<VoteUtxo[]> {
  const utxos = await lockedUtxos(fetcher, dao.vote);
  const out: VoteUtxo[] = [];
  for (const u of utxos) {
    if (nftUnder(u, dao.vote.hash) === null) continue;
    const datum = decoded(u, decodeVoteDatum);
    if (datum && datum.proposal === pollId.toLowerCase()) out.push({ utxo: u, datum });
  }
  return out;
}

/** The polls whose options are exactly this market's three effects. */
export function pollsForMarket(ctx: VerdictContext, dao: DaoScripts, marketId: string, polls: PollUtxo[]): PollUtxo[] {
  const fx = daoEffects(dao.proposal.hash, ctx.scripts.outcome.hash, marketId);
  const want = POLL_OPTIONS.map((o) => fx[o].hash);
  return polls.filter((p) => p.datum.results.length === 3 && p.datum.results.every((h, i) => h === want[i]));
}

/**
 * Which resolve_effect version a market's resolver is this DAO's effects in,
 * or null when it is not DAO-resolved. Markets created before the RE4 fix
 * have "v1" effects; every write path (polls, resolution) uses "current".
 */
export function daoVersionOf(ctx: VerdictContext, dao: DaoScripts, market: MarketUtxo): EffectVersion | null {
  const r = market.datum.resolver;
  if (r.kind !== "perOutcome" || r.yes.kind !== "script" || r.no.kind !== "script" || r.void.kind !== "script") return null;
  for (const v of EFFECT_VERSIONS) {
    const want = daoResolver(dao.proposal.hash, ctx.scripts.outcome.hash, market.datum.marketId, v);
    if (JSON.stringify(r) === JSON.stringify(want)) return v;
  }
  return null;
}

/** Whether a market's resolver is this DAO's effects for that market (any version). */
export function isDaoMarket(ctx: VerdictContext, dao: DaoScripts, market: MarketUtxo): boolean {
  return daoVersionOf(ctx, dao, market) !== null;
}

/**
 * Why `poll` can never propose `market`, or null when it can. The current
 * effects refuse a poll whose draft ends before the market's resolve_after
 * (RE4). Such a poll also ends before any poll opened after the event, so a
 * tool that picks the poll ending soonest would send every vote to it.
 * Markets of the original build have no such rule and keep every poll.
 */
export function pollCannotPropose(ctx: VerdictContext, dao: DaoScripts, market: MarketUtxo, poll: PollUtxo): string | null {
  if (daoVersionOf(ctx, dao, market) !== "current") return null;
  const { draftEnd } = pollTimes(poll.datum);
  const event = market.datum.resolveAfter;
  if (draftEnd >= event) return null;
  const iso = (t: number) => new Date(t).toISOString();
  return `its draft ends at ${iso(draftEnd)}, before the market's resolve_after (${iso(event)}), so the market's effects refuse it (RE4)`;
}

/** Whether `position` has voted in `poll`: its vote lock on the poll lasts until the end of the voting. */
export function hasVotedIn(position: PositionUtxo, poll: PollUtxo): boolean {
  const { votingEnd } = pollTimes(poll.datum);
  return position.datum.locks.some((l) => l.proposalId === poll.id && l.unlockTime >= votingEnd);
}

// ------------------------------------------------------------------ phases

export type PollTimes = { start: number; draftEnd: number; votingEnd: number; tallyEnd: number };

export function pollTimes(d: ProposalDatum): PollTimes {
  const draftEnd = d.startTime + d.timingConfig.draftLength;
  const votingEnd = draftEnd + d.timingConfig.votingLength;
  return { start: d.startTime, draftEnd, votingEnd, tallyEnd: votingEnd + d.timingConfig.tallyLength };
}

export type PollPhase =
  | "Draft" // waiting to be accepted
  | "Rejectable" // draft window over without acceptance
  | "Voting"
  | "VotingClosed" // voting window over, EndVotingStage due
  | "Tally" // counting votes
  | "Ended"; // tally window over: EndProposal due

export function pollPhase(d: ProposalDatum, now: number): PollPhase {
  const t = pollTimes(d);
  switch (d.status.kind) {
    case "Draft":
      return now < t.draftEnd ? "Draft" : "Rejectable";
    case "Voting":
      return now < t.votingEnd ? "Voting" : "VotingClosed";
    case "Tally":
      return now < t.tallyEnd ? "Tally" : "Ended";
  }
}

/**
 * The option EndProposal must declare, mirroring the library's `winner`: a
 * strict, unique maximum with a positive total of at least `execute`. Null
 * otherwise (a tie, no votes, or below quorum), and then the poll closes
 * without effect.
 */
export function pollWinner(d: ProposalDatum): { index: number; outcome: Outcome; votes: bigint } | null {
  if (d.status.kind !== "Tally") return null;
  const votes = d.status.votes;
  let best = -1;
  let top = 0n;
  let tie = false;
  votes.forEach((v, i) => {
    if (v > top) {
      best = i;
      top = v;
      tie = false;
    } else if (v === top) {
      tie = true;
    }
  });
  if (best < 0 || tie || top <= 0n || top < d.thresholds.execute) return null;
  return { index: best, outcome: POLL_OPTIONS[best]!, votes: top };
}

// ------------------------------------------------------------------ parts

/** Launch the DAO's Settings instance, authorized by `auth` (parts for `settingsAuth`). */
export function launchDaoParts(
  dao: DaoScripts,
  p: {
    seed: UTxO;
    rules: { thresholds: ProposalThresholds; timings: ProposalTimingConfig };
    auth: PartEntry[];
    minUtxoLovelace?: bigint;
  },
): Action {
  if (p.seed.input.txHash !== dao.params.settingsSeed.txHash || p.seed.input.outputIndex !== dao.params.settingsSeed.outputIndex) {
    throw new Error("launchDaoParts: the seed is not the DAO's settings seed");
  }
  return {
    window: {},
    parts: [
      launchParts({
        script: dao.settings.script,
        seedUtxo: p.seed,
        datum: { current: daoSettingsToData(daoSettingsOf(dao, p.rules)), next: null, nextApply: null },
        authorizer: { manual: true },
        applyAuth: dao.params.settingsAuth,
        networkId: dao.params.networkId,
        // The library default (1.5 ADA) is below min-coin for DaoSettings.
        minUtxoLovelace: p.minUtxoLovelace ?? 3_000_000n,
      }),
      p.auth,
    ],
  };
}

/**
 * Open a stake position for `owner` holding `amount` of the stake token.
 * With `mintWith`, the tokens are minted in the same transaction (the demo
 * distribution: the governance token's key co-signs).
 */
export function openPositionParts(
  dao: DaoScripts,
  p: { seed: UTxO; owner: string; amount: bigint; mintWith?: NativeScript },
): Action {
  if (p.amount <= 0n) throw new Error("A stake position needs a positive amount");
  const unit = dao.params.stakeToken.policy + dao.params.stakeToken.name;
  return {
    window: {},
    parts: [
      p.mintWith && mint.native({ script: p.mintWith, assets: { [dao.params.stakeToken.name]: p.amount } }),
      createStakePositionParts({
        script: dao.stake.script,
        seedUtxo: p.seed,
        owner: { keyHash: p.owner },
        datum: { owner: { kind: "key", hash: p.owner }, delegatee: null, locks: [] },
        stakedTokens: [{ unit, quantity: p.amount.toString() }],
        networkId: dao.params.networkId,
      }),
    ],
  };
}

/**
 * Create a DAO-resolved market: its resolver is this DAO's three effects
 * for the market, which are registered in the same transaction (an
 * unregistered winner could never end its poll).
 */
export function createDaoMarketParts(
  ctx: VerdictContext,
  dao: DaoScripts,
  p: Omit<Parameters<typeof createMarketParts>[1], "knownScriptResolvers" | "allowUnverifiedResolver">,
): ReturnType<typeof createMarketParts> {
  const marketId = nftNameFromRef(p.seed.input);
  const fx = daoEffects(dao.proposal.hash, ctx.scripts.outcome.hash, marketId, ctx.scripts.params.networkId);
  const resolver = daoResolver(dao.proposal.hash, ctx.scripts.outcome.hash, marketId);
  const a = createMarketParts(ctx, {
    ...p,
    // Three script credentials make the datum larger than a key resolver's.
    marketLovelace: p.marketLovelace ?? DAO_MARKET_LOVELACE,
    terms: { ...p.terms, resolver },
    knownScriptResolvers: POLL_OPTIONS.map((o) => fx[o].hash),
  });
  return { ...a, parts: [...a.parts, ...POLL_OPTIONS.map((o) => registerWithdrawalScript(fx[o].script))] };
}

/**
 * Open a poll on a DAO-resolved market from `position`. Its options are the
 * market's three effects; it starts `startInMs` after `now` (slot-exact, it
 * becomes the proposal's start time) and its draft can be accepted until
 * `start + draftLength`. That scheduled draft end must be no earlier than
 * the market's `resolve_after`: the market's effects refuse any other poll
 * (RE4). `topUp`: the lovelace the payer adds to the position for its new
 * draft lock (`withPositionMinCoin`).
 */
export function createPollParts(
  ctx: VerdictContext,
  dao: DaoScripts,
  p: {
    marketId: string;
    /** The market's `resolve_after` (the event). */
    resolveAfter: number;
    position: PositionUtxo;
    settings: DaoSettingsUtxo;
    now: number;
    startInMs?: number;
  },
): Action & { pollId: string; topUp: bigint } {
  const startInMs = p.startInMs ?? POLL_START_MS;
  const draftLength = p.settings.settings.timings.draftLength;
  const draftEnd = slotStart(ctx.clock, p.now + startInMs) + draftLength;
  if (draftEnd < p.resolveAfter) {
    const from = new Date(p.resolveAfter - draftLength - startInMs).toISOString();
    throw new Error(
      `A poll on this market can open from ${from}: its scheduled draft end (start time plus draft length) ` +
        `must be no earlier than the market's resolve_after, ${new Date(p.resolveAfter).toISOString()} (RE4)`,
    );
  }
  const fx = daoEffects(dao.proposal.hash, ctx.scripts.outcome.hash, p.marketId, ctx.scripts.params.networkId);
  return pollCreationParts(ctx, dao, { ...p, startInMs, results: POLL_OPTIONS.map((o) => fx[o].hash) });
}

/**
 * The poll-creation transaction itself, with any `results` and start, and no
 * market checks. `createPollParts` is the entry point for a market's poll;
 * this exists for tests of the polls a market's effects must refuse.
 */
export function pollCreationParts(
  ctx: VerdictContext,
  dao: DaoScripts,
  p: {
    results: string[];
    position: PositionUtxo;
    settings: DaoSettingsUtxo;
    now: number;
    startInMs?: number;
  },
): Action & { pollId: string; topUp: bigint } {
  const s = p.settings.settings;
  if (p.position.stake < s.thresholds.create) {
    throw new Error(`Opening a poll needs ${s.thresholds.create} staked; this position has ${p.position.stake}`);
  }
  const pollId = nftNameFromRef(p.position.utxo.input);
  const from = slotStart(ctx.clock, p.now - FROM_SLACK_MS);
  const until = slotStart(ctx.clock, p.now + (p.startInMs ?? POLL_START_MS));
  if (until <= p.now) throw new Error("The poll must start after now");
  const { parts, topUp } = withPositionMinCoin(
    ctx,
    createProposalParts({
      proposalScript: dao.proposal.script,
      stakeScript: dao.stake.script,
      stakeUtxo: p.position.utxo,
      // The new draft lock goes at the head (the validator pushes it); its unlock
      // time is filled in from `validUntil`.
      stakeDatum: { ...p.position.datum, locks: [{ proposalId: pollId, unlockTime: 0, stake: p.position.stake }, ...p.position.datum.locks] },
      settingsUtxo: p.settings.utxo,
      proposalDatum: {
        thresholds: s.thresholds,
        timingConfig: s.timings,
        startTime: until,
        status: { kind: "Draft", cosigningStake: p.position.stake },
        results: p.results,
      },
      validFrom: from,
      validUntil: until,
      networkId: dao.params.networkId,
    }),
    p.position,
  );
  return { pollId, window: { from, until, fixedUntil: true }, parts, topUp };
}

/** Draft -> Voting, once the draft has enough cosigning stake, before `start + draftLength`. */
export function acceptPollParts(ctx: VerdictContext, dao: DaoScripts, p: { poll: PollUtxo; now: number }): Action {
  const d = p.poll.datum;
  if (d.status.kind !== "Draft") throw new Error("Only a draft poll can be accepted");
  if (d.status.cosigningStake < d.thresholds.accept) {
    throw new Error(`The draft has ${d.status.cosigningStake} cosigning stake; accepting needs ${d.thresholds.accept}`);
  }
  const until = upperBound(ctx, p.now, DEFAULT_TTL_MS, pollTimes(d).draftEnd);
  return {
    window: { until },
    parts: acceptDraftParts({
      script: dao.proposal.script,
      proposalUtxo: p.poll.utxo,
      datum: d,
      continuationDatum: { ...d, status: { kind: "Voting" } },
    }),
  };
}

const optionIndex = (o: Outcome) => POLL_OPTIONS.indexOf(o);

/**
 * `parts` with the position's continuation holding at least the lovelace its
 * datum needs, and how much it adds. Every lock makes the datum larger, and a
 * position opened with the library's 2 ADA has room for two locks. The stake
 * validator lets CreateProposal and VoteProposal give the position more
 * lovelace (its tokens must stay as they are), so the payer adds the
 * shortfall and the position keeps it until it is withdrawn or closed.
 */
function withPositionMinCoin(ctx: VerdictContext, parts: PartEntry[], position: PositionUtxo): { parts: PartEntry[]; topUp: bigint } {
  const own = quantityOf(position.utxo, "lovelace");
  let topUp = 0n;
  let found = 0;
  const walk = (e: PartEntry): PartEntry => {
    if (Array.isArray(e)) return e.map(walk);
    const p = e as TxPart | false | null | undefined;
    if (!p || p.kind !== "output" || p.output.address !== position.utxo.output.address) return e;
    found++;
    const min = minCoin(p, { coinsPerUtxoSize: ctx.coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE });
    if (min <= own) return p;
    topUp = min - own;
    return { ...p, output: { ...p.output, amount: { ...p.output.amount, coin: min.toString() } } };
  };
  const out = parts.map(walk);
  if (found !== 1) throw new Error(`Expected one output to the stake position's address, found ${found}`);
  return { parts: out, topUp };
}

/**
 * Vote `option` with the whole of `position` on a poll in its voting
 * window. Expired locks are pruned at the transaction's (slot-exact) lower
 * bound, exactly as the stake validator does. `topUp`: the lovelace the
 * payer adds to the position so its datum, one lock longer, still fits
 * (`withPositionMinCoin`).
 */
export function votePollParts(
  ctx: VerdictContext,
  dao: DaoScripts,
  p: { poll: PollUtxo; position: PositionUtxo; option: Outcome; settings: DaoSettingsUtxo; now: number },
): Action & { topUp: bigint } {
  const d = p.poll.datum;
  if (d.status.kind !== "Voting") throw new Error("The poll is not in its voting stage");
  const { votingEnd } = pollTimes(d);
  if (p.position.stake < d.thresholds.vote) {
    throw new Error(`Voting needs ${d.thresholds.vote} staked; this position has ${p.position.stake}`);
  }
  // The stake validator refuses a vote while any lock names the poll, even an
  // expired one: an opener's or cosigner's draft lock must be pruned before.
  if (hasVotedIn(p.position, p.poll)) throw new Error("This position already voted on this poll");
  const mine = p.position.datum.locks.find((l) => l.proposalId === p.poll.id);
  if (mine) {
    const at = new Date(mine.unlockTime).toISOString();
    throw new Error(
      mine.unlockTime <= p.now
        ? `This position opened or cosigned this poll, and that lock (expired at ${at}) still names it. ` +
            "Prune it (pruneLocksParts; the CLI's dao-vote does this), then vote."
        : `This position opened or cosigned this poll, and that lock names it until ${at} (the end of the draft). ` +
            "After that, prune it (pruneLocksParts; the CLI's dao-vote does this) and vote.",
    );
  }
  const from = slotStart(ctx.clock, p.now - FROM_SLACK_MS);
  const until = upperBound(ctx, p.now, DEFAULT_TTL_MS, votingEnd);
  const locks = [
    ...p.position.datum.locks.filter((l) => l.unlockTime > from),
    { proposalId: p.poll.id, unlockTime: votingEnd, stake: p.position.stake },
  ];
  const { parts, topUp } = withPositionMinCoin(
    ctx,
    voteParts({
      voteScript: dao.vote.script,
      stakeScript: dao.stake.script,
      stakeUtxo: p.position.utxo,
      stakeDatum: { ...p.position.datum, locks },
      proposalUtxo: p.poll.utxo,
      proposalDatum: d,
      settingsUtxo: p.settings.utxo,
      voteDatum: {
        stakeOwner: p.position.datum.owner,
        proposal: p.poll.id,
        votedOption: optionIndex(p.option),
        stake: p.position.stake,
      },
      validFrom: from,
      networkId: dao.params.networkId,
    }),
    p.position,
  );
  return { window: { from, until }, parts, topUp };
}

/**
 * Drop a position's expired locks, signed by its owner: a Deposit of
 * nothing, which the stake validator lets prune every lock whose unlock time
 * is at or before the transaction's lower bound. A poll's opener (or a
 * cosigner) needs it before voting in that poll, since its draft lock names
 * the poll until pruned (`votePollParts`). The lower bound is the latest
 * unlock time already passed, when that is after the usual slack, so a lock
 * can go as soon as it expires.
 */
export function pruneLocksParts(ctx: VerdictContext, dao: DaoScripts, p: { position: PositionUtxo; now: number }): Action {
  const locks = p.position.datum.locks;
  // Unlock times are slot-exact (they come from slot-exact bounds), so the script's lower bound equals `from`.
  const passed = locks.map((l) => l.unlockTime).filter((t) => t <= p.now && slotStart(ctx.clock, t) === t);
  const from = Math.max(slotStart(ctx.clock, p.now - FROM_SLACK_MS), ...passed);
  const kept = locks.filter((l) => l.unlockTime > from);
  if (kept.length === locks.length) {
    const next = Math.min(...locks.map((l) => l.unlockTime));
    throw new Error(
      locks.length === 0
        ? "This position has no locks to prune"
        : `None of this position's locks has expired yet; the earliest expires at ${new Date(next).toISOString()}`,
    );
  }
  return {
    window: { from },
    parts: depositParts({
      script: dao.stake.script,
      stakeUtxo: p.position.utxo,
      owner: p.position.datum.owner,
      validFrom: from,
      datum: { ...p.position.datum, locks: kept },
      addedTokens: [],
    }),
  };
}

/** Voting -> Tally after the voting window (anyone). */
export function endVotingParts(ctx: VerdictContext, dao: DaoScripts, p: { poll: PollUtxo; now: number }): Action {
  const d = p.poll.datum;
  if (d.status.kind !== "Voting") throw new Error("The poll is not in its voting stage");
  const from = lowerBound(p.now, pollTimes(d).votingEnd);
  return {
    window: { from, until: upperBound(ctx, p.now, DEFAULT_TTL_MS, pollTimes(d).tallyEnd) },
    parts: endVotingStageParts({
      script: dao.proposal.script,
      proposalUtxo: p.poll.utxo,
      datum: d,
      continuationDatum: { ...d, status: { kind: "Tally", votes: d.results.map(() => 0n) } },
      validFrom: from,
    }),
  };
}

/**
 * Count `votes` into the tally and refund each vote's ada to its staker
 * (anyone, before `tallyEnd`). `addressOf` maps a staker to the address to
 * refund; the default is the staker's enterprise address, a key's or a
 * script's: the vote validator checks only the refund's payment credential,
 * so a script-owned vote is refunded to its script. Tally many votes in
 * several transactions (the tally adds to the counts already there).
 */
export function tallyPollParts(
  ctx: VerdictContext,
  dao: DaoScripts,
  p: {
    poll: PollUtxo;
    votes: VoteUtxo[];
    settings: DaoSettingsUtxo;
    now: number;
    addressOf?: (owner: Credential) => string | undefined;
  },
): Action {
  const d = p.poll.datum;
  if (d.status.kind !== "Tally") throw new Error("The poll is not in its tally stage");
  if (p.votes.length === 0) throw new Error("There are no votes to tally");
  const totals = [...d.status.votes];
  for (const v of p.votes) {
    if (v.datum.proposal !== p.poll.id) throw new Error("A vote for another poll");
    totals[v.datum.votedOption] = (totals[v.datum.votedOption] ?? 0n) + v.datum.stake;
  }
  const net = dao.params.networkId;
  const refund = (c: Credential) =>
    p.addressOf?.(c) ?? serializeAddressObj(c.kind === "key" ? pubKeyAddress(c.hash) : scriptAddress(c.hash), net);
  return {
    window: { until: upperBound(ctx, p.now, DEFAULT_TTL_MS, pollTimes(d).tallyEnd) },
    parts: tallyParts({
      script: dao.proposal.script,
      proposalUtxo: p.poll.utxo,
      settingsUtxo: p.settings.utxo,
      datum: d,
      continuationDatum: { ...d, status: { kind: "Tally", votes: totals } },
      voteScript: dao.vote.script,
      votes: p.votes.map((v) => ({ voteUtxo: v.utxo, ownerAddress: refund(v.datum.stakeOwner) })),
    }),
  };
}

/**
 * Label the library's parts by the script each runs, so a failing redeemer
 * is reported by name. Labels are not part of the transaction.
 */
function labelled(parts: PartEntry[], name: (kind: string) => string | undefined): PartEntry[] {
  return parts.map((p): PartEntry => {
    if (Array.isArray(p)) return labelled(p as PartEntry[], name) as unknown as PartEntry;
    if (!p || typeof p !== "object" || !("kind" in p) || ("label" in p && p.label)) return p;
    const label = name(String(p.kind));
    return label ? ({ ...p, label } as PartEntry) : p;
  });
}

/**
 * End a tallied poll and, in the same transaction, propose its winning side
 * on the market (anyone, after `tallyEnd` and inside the market's resolution
 * window). The winning effect's withdraw-0 is the market's resolver
 * authorization, so no other signature is needed.
 */
export function resolveByPollParts(
  ctx: VerdictContext,
  dao: DaoScripts,
  p: { market: MarketUtxo; poll: PollUtxo; now: number; ttlMs?: number },
): Action[] & { outcome: Outcome; finalizeAfter: number } {
  const d = p.poll.datum;
  const w = pollWinner(d);
  if (!w) throw new Error("The poll has no winner above its execute threshold; close it with closePollParts");
  const fx = daoEffects(dao.proposal.hash, ctx.scripts.outcome.hash, p.market.datum.marketId, ctx.scripts.params.networkId);
  const effect = fx[w.outcome];
  if (d.results[w.index] !== effect.hash) throw new Error("This poll is not about this market");
  const { tallyEnd } = pollTimes(d);
  const from = lowerBound(p.now, tallyEnd);
  const propose = proposeResolutionParts(ctx, {
    market: p.market,
    outcome: w.outcome,
    // The winner's withdraw-0 below is the resolver authorization.
    auth: { kind: "parts", parts: [] },
    now: p.now,
    ttlMs: p.ttlMs,
  });
  const end: Action = {
    window: { from },
    parts: labelled(
      endProposalParts({
        script: dao.proposal.script,
        proposalUtxo: p.poll.utxo,
        datum: d,
        validFrom: from,
        winnerEffect: { script: effect.script },
      }),
      (kind) => (kind === "withdrawal" ? `effect:${w.outcome}` : kind === "spend" || kind === "mint" ? "dao:proposal" : undefined),
    ),
  };
  return Object.assign([propose, end], { outcome: w.outcome, finalizeAfter: propose.finalizeAfter });
}

/**
 * End a tallied poll without proposing (anyone, after `tallyEnd`): when it
 * has no winner, or when its market can no longer take a proposal (RE2b:
 * the market is read, not spent).
 */
export function closePollParts(
  ctx: VerdictContext,
  dao: DaoScripts,
  p: { poll: PollUtxo; market?: MarketUtxo; now: number },
): Action {
  const d = p.poll.datum;
  const w = pollWinner(d);
  const { tallyEnd } = pollTimes(d);
  if (!w) {
    const from = lowerBound(p.now, tallyEnd);
    return {
      window: { from },
      parts: endProposalParts({ script: dao.proposal.script, proposalUtxo: p.poll.utxo, datum: d, validFrom: from }),
    };
  }
  if (!p.market) throw new Error("The poll has a winner: closing it without proposing needs the market (read)");
  const md = p.market.datum;
  const timedOut = md.status.kind === "Open";
  const from = lowerBound(p.now, timedOut ? Math.max(tallyEnd, md.resolutionTimeout + 1) : tallyEnd);
  const fx = daoEffects(dao.proposal.hash, ctx.scripts.outcome.hash, md.marketId, ctx.scripts.params.networkId);
  return {
    window: { from },
    parts: [
      endProposalParts({
        script: dao.proposal.script,
        proposalUtxo: p.poll.utxo,
        datum: d,
        validFrom: from,
        winnerEffect: { script: fx[w.outcome].script },
      }),
      referenceInput({ utxo: p.market.utxo }),
    ],
  };
}

