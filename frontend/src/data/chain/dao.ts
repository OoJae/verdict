// The DAO that resolves DAO markets (L2).
//
// Its record, deployments/<network>.dao.json, is written by the off-chain
// CLI (`DaoRecord` in off-chain/src/dao-node.ts, which is Node-only and not
// imported here). The record is optional and read defensively: absent,
// malformed, for another network, or naming scripts that `daoScripts(params)`
// does not rebuild to, it is ignored and the app shows no DAO.
//
// A market is DAO-resolved when its resolver is exactly `daoResolver(proposal
// hash, outcome hash, market id, version)`: the DAO's three resolve_effect
// scripts for that market, in the current build or the earlier v1 build that
// markets created before RE4 name. Its polls are the DAO's polls whose options are those three
// hashes in Yes, No, Void order (the SDK's `pollsForMarket`).

import {
  type Credential as SdkCredential,
  daoResolver,
  EFFECT_VERSIONS,
  type EffectVersion,
  type DaoParams,
  daoScripts,
  type DaoScripts,
  type DaoSettingsUtxo,
  type PollUtxo,
  type PositionUtxo,
  type Resolver as SdkResolver,
} from "verdict-off-chain";

import { assetLabel } from "../dao";
import type { DaoInfo, DaoThresholds, DaoTimings, DaoValidator, Hex, MarketDao, TxHash } from "../types";
import { credentialOf, outRefOf } from "./map";

export const DAO_SCRIPT_KEYS = ["settings", "stake", "proposal", "vote"] as const;
export type DaoScriptKey = (typeof DAO_SCRIPT_KEYS)[number];

/** The fields of a DAO record the app reads. */
export interface DaoRecord {
  network: string;
  params: DaoParams;
  /** Thresholds and phase lengths the DAO was launched with. */
  rules: { thresholds: DaoThresholds; timings: DaoTimings };
  hashes: Record<DaoScriptKey, Hex>;
  addresses: Record<DaoScriptKey, string>;
  settingsNftUnit: Hex;
  stakeUnit: Hex;
  launchTx: TxHash | null;
}

/** A record whose scripts were rebuilt from its parameters and match it. */
export interface LoadedDao {
  record: DaoRecord;
  scripts: DaoScripts;
}

export type DaoCheck = { ok: true; dao: LoadedDao } | { ok: false; reason: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isHex = (v: unknown, bytes?: number): v is string =>
  typeof v === "string" && v.length > 0 && /^([0-9a-f]{2})*$/.test(v) && (bytes === undefined || v.length === bytes * 2);
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isNat = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isCred = (v: unknown): v is SdkCredential => isObj(v) && (v.kind === "key" || v.kind === "script") && isHex(v.hash, 28);
const amount = (v: unknown): bigint | null =>
  (typeof v === "string" && /^\d+$/.test(v)) || (typeof v === "number" && isNat(v)) ? BigInt(v) : null;

function parseRules(raw: unknown): DaoRecord["rules"] | null {
  if (!isObj(raw) || !isObj(raw.thresholds) || !isObj(raw.timings)) return null;
  const t = raw.thresholds;
  const thresholds = {
    create: amount(t.create),
    cosign: amount(t.cosign),
    accept: amount(t.accept),
    vote: amount(t.vote),
    execute: amount(t.execute),
  };
  const { draftLength, votingLength, tallyLength } = raw.timings;
  if (Object.values(thresholds).some((v) => v === null)) return null;
  if (!isNat(draftLength) || !isNat(votingLength) || !isNat(tallyLength)) return null;
  return { thresholds: thresholds as DaoThresholds, timings: { draftLength, votingLength, tallyLength } };
}

/** The record's fields, shape-checked (nothing rebuilt yet). */
export function parseDaoRecord(raw: unknown, network: string): { ok: true; record: DaoRecord } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return { ok: false, reason: "no DAO record" };
  if (!isObj(raw)) return { ok: false, reason: "the DAO record is not an object" };
  if (raw.network !== network) return { ok: false, reason: `the DAO record is for ${String(raw.network)}, not ${network}` };
  const p = raw.params;
  const networkId = network === "mainnet" ? 1 : 0;
  if (!isObj(p) || p.networkId !== networkId) return { ok: false, reason: "the DAO record's parameters are missing or for another network" };
  const st = p.stakeToken;
  const seed = p.settingsSeed;
  if (!isObj(st) || !isHex(st.policy, 28) || !(st.name === "" || isHex(st.name))) {
    return { ok: false, reason: "the DAO record's stake token is malformed" };
  }
  if (!isObj(seed) || !isHex(seed.txHash, 32) || !isNat(seed.outputIndex)) {
    return { ok: false, reason: "the DAO record's settings seed is malformed" };
  }
  if (!isCred(p.settingsAuth) || !isNat(p.applyDelay)) return { ok: false, reason: "the DAO record's settings authority is malformed" };
  const { hashes, addresses } = raw;
  if (!isObj(hashes) || !isObj(addresses)) return { ok: false, reason: "the DAO record has no script hashes or addresses" };
  for (const k of DAO_SCRIPT_KEYS) {
    if (!isHex(hashes[k], 28) || !isStr(addresses[k])) return { ok: false, reason: `the DAO record's ${k} script is malformed` };
  }
  if (!isHex(raw.settingsNftUnit) || !isHex(raw.stakeUnit)) return { ok: false, reason: "the DAO record's units are malformed" };
  const rules = parseRules(raw.rules);
  if (!rules) return { ok: false, reason: "the DAO record's thresholds or phase lengths are malformed" };
  const txs = isObj(raw.txs) ? raw.txs : {};
  const params: DaoParams = {
    networkId,
    stakeToken: { policy: st.policy, name: st.name as string },
    settingsSeed: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    settingsAuth: { kind: p.settingsAuth.kind, hash: p.settingsAuth.hash },
    applyDelay: p.applyDelay,
  };
  const pick = (o: Record<string, unknown>) =>
    Object.fromEntries(DAO_SCRIPT_KEYS.map((k) => [k, o[k] as string])) as Record<DaoScriptKey, string>;
  return {
    ok: true,
    record: {
      network,
      params,
      rules,
      hashes: pick(hashes),
      addresses: pick(addresses),
      settingsNftUnit: raw.settingsNftUnit,
      stakeUnit: raw.stakeUnit,
      launchTx: isHex(txs.launch, 32) ? txs.launch : null,
    },
  };
}

/**
 * Parse a DAO record and rebuild its scripts with `daoScripts(params)`: every
 * hash and address, the Settings NFT and the stake unit must match what the
 * record states (the frontend's `daoFromRecord`).
 */
export function checkDaoRecord(raw: unknown, network: string): DaoCheck {
  const parsed = parseDaoRecord(raw, network);
  if (!parsed.ok) return parsed;
  const rec = parsed.record;
  let scripts: DaoScripts;
  try {
    scripts = daoScripts(rec.params);
  } catch (e) {
    return { ok: false, reason: `the DAO's scripts could not be rebuilt: ${e instanceof Error ? e.message : String(e)}` };
  }
  for (const k of DAO_SCRIPT_KEYS) {
    if (scripts[k].hash !== rec.hashes[k]) return { ok: false, reason: `the ${k} script does not match its recorded hash` };
    if (scripts[k].address !== rec.addresses[k]) return { ok: false, reason: `the ${k} script does not match its recorded address` };
  }
  if (scripts.settings.nftUnit !== rec.settingsNftUnit) return { ok: false, reason: "the Settings NFT does not match the record" };
  if (rec.params.stakeToken.policy + rec.params.stakeToken.name !== rec.stakeUnit) {
    return { ok: false, reason: "the stake unit does not match the stake token" };
  }
  return { ok: true, dao: { record: rec, scripts } };
}

/** The DAO of a record, or null. A record that is present but unusable is reported once on the console. */
export function loadDao(raw: unknown, network: string): LoadedDao | null {
  if (raw === undefined) return null;
  const c = checkDaoRecord(raw, network);
  if (c.ok) return c.dao;
  console.info(`[verdict] ignoring deployments/${network}.dao.json: ${c.reason}`);
  return null;
}

// ------------------------------------------------------------------ markets and polls

/** The effects a DAO-resolved market's resolver names, when `r` is exactly the DAO's resolver `want`; else null. */
export function effectsIfDao(r: SdkResolver, want: SdkResolver | null): MarketDao["effects"] | null {
  if (!want || r.kind !== "perOutcome" || want.kind !== "perOutcome") return null;
  const same = (a: SdkCredential, b: SdkCredential) => a.kind === b.kind && a.hash === b.hash;
  if (!same(r.yes, want.yes) || !same(r.no, want.no) || !same(r.void, want.void)) return null;
  return { yes: want.yes.hash, no: want.no.hash, void: want.void.hash };
}

/** Whether a resolver could be a DAO's: three script credentials (anything else needs no script applied to rule it out). */
export function mayBeDaoResolver(r: SdkResolver): boolean {
  return r.kind === "perOutcome" && r.yes.kind === "script" && r.no.kind === "script" && r.void.kind === "script";
}

/** The polls whose options are exactly these effects, in Yes, No, Void order (the SDK's `pollsForMarket`). */
export function pollsWithEffects(effects: MarketDao["effects"], polls: readonly PollUtxo[]): PollUtxo[] {
  const want = [effects.yes, effects.no, effects.void];
  return polls.filter((p) => p.datum.results.length === 3 && p.datum.results.every((h, i) => h === want[i]));
}

/**
 * Each market's DAO resolver per resolve_effect version, computed once: three
 * resolve_effect instantiations per market and version. Null when they cannot
 * be built (no blueprint in this build), and then no market is recognised.
 */
export class DaoResolvers {
  private readonly cache = new Map<string, SdkResolver | null>();
  private readonly failed = new Set<EffectVersion>();

  constructor(
    private readonly proposalHash: string,
    private readonly outcomeHash: string,
    private readonly build: typeof daoResolver = daoResolver,
  ) {}

  of(marketId: string, version: EffectVersion = "current"): SdkResolver | null {
    if (this.failed.has(version)) return null;
    const key = `${version}:${marketId.toLowerCase()}`;
    if (this.cache.has(key)) return this.cache.get(key)!;
    let r: SdkResolver | null;
    try {
      r = this.build(this.proposalHash, this.outcomeHash, marketId.toLowerCase(), version);
    } catch (e) {
      this.failed.add(version);
      console.info(`[verdict] DAO markets (${version} effects) cannot be recognised in this build: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
    this.cache.set(key, r);
    return r;
  }
}

/**
 * The DAO effects a market's resolver names and their version, trying the
 * current build before the original; null when the resolver is not this DAO's for the market.
 */
export function daoEffectsOf(
  r: SdkResolver,
  resolvers: DaoResolvers,
  marketId: string,
): { effects: MarketDao["effects"]; version: EffectVersion } | null {
  if (!mayBeDaoResolver(r)) return null;
  for (const version of EFFECT_VERSIONS) {
    const effects = effectsIfDao(r, resolvers.of(marketId, version));
    if (effects) return { effects, version };
  }
  return null;
}

// ------------------------------------------------------------------ the DAO itself

export const DAO_VALIDATOR_LABELS: Record<DaoScriptKey, string> = {
  settings: "DAO settings (thresholds and phase lengths)",
  stake: "Stake (positions holding the stake token)",
  proposal: "Proposal (polls)",
  vote: "Vote (ballots until counted)",
};

/**
 * The DAO as the UI shows it: the record, its rules from the Settings UTxO
 * when that was read and names this DAO's validators (the record's rules
 * otherwise), and the stake positions when they were read.
 */
export function daoInfoOf(
  dao: LoadedDao,
  settings: DaoSettingsUtxo | null,
  positions: PositionUtxo[] | null,
  source: string,
): DaoInfo {
  const rec = dao.record;
  const s = settings?.settings;
  const own =
    !!s &&
    s.stakeValidator === dao.scripts.stake.hash &&
    s.proposalValidator === dao.scripts.proposal.hash &&
    s.voteValidator === dao.scripts.vote.hash;
  const rules = own ? { thresholds: { ...s.thresholds }, timings: { ...s.timings } } : rec.rules;
  const { policy, name } = rec.params.stakeToken;
  const validators: DaoValidator[] = DAO_SCRIPT_KEYS.map((k) => ({
    key: k,
    label: DAO_VALIDATOR_LABELS[k],
    hash: dao.scripts[k].hash,
    address: dao.scripts[k].address,
  }));
  return {
    stakeToken: { policy, name, unit: policy + name, label: assetLabel(name) },
    thresholds: rules.thresholds,
    timings: rules.timings,
    rulesSource: own ? "chain" : "record",
    validators,
    settingsNftUnit: dao.scripts.settings.nftUnit,
    settingsRef: own && settings ? outRefOf(settings.utxo) : null,
    settingsAuth: credentialOf(rec.params.settingsAuth),
    applyDelay: rec.params.applyDelay,
    launchTx: rec.launchTx,
    staked: positions ? { positions: positions.length, total: positions.reduce((t, p) => t + p.stake, 0n) } : null,
    source,
  };
}
