// The hosted keeper (docs/keeper.md): a scheduled job that proposes the result
// of the ADA/USD markets naming its resolver credential.
//
// Its record, deployments/<network>.keeper.json, is written by the off-chain
// CLI (`KeeperRecord` in off-chain/src/keeper-node.ts, which is Node-only and
// not imported here). The record is optional and read defensively: absent,
// malformed, for another network, still the placeholder (no key hash), or
// naming a resolver hash or reward address that `hostedResolver(key hash)`
// does not rebuild to, it is ignored and no market is shown as
// keeper-resolved.
//
// A market is keeper-resolved when its resolver is `Single(Script(hash))`
// with the rebuilt hash (the SDK's `resolvedBy`, as the keeper checks it).
// The keeper proposes only on ADA/USD threshold questions it can read
// (`adaUsdTerms`); ../checks.ts flags a market that names the keeper but asks
// something else.

import { hostedResolver } from "verdict-off-chain";

import type { Hex, KeeperInfo, Resolver } from "../types";

/** The fields of a keeper record the app reads, checked against each other. */
export interface KeeperRecord {
  network: string;
  keyHash: Hex;
  /** The hosted resolver's script hash. */
  hash: Hex;
  rewardAddress: string;
  /** Where the hosted runs are listed, when the record names an https URL. */
  runs: string | null;
  /** The markets the operator opened for the keeper. */
  markets: Hex[];
}

export type KeeperCheck = { ok: true; keeper: KeeperRecord } | { ok: false; reason: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const KEY_HASH = /^[0-9a-f]{56}$/;
const MARKET_ID = /^[0-9a-f]{64}$/;

/** An https URL, or null: the record's `runs` becomes a link, so nothing else is kept. */
function httpsUrl(v: unknown): string | null {
  if (typeof v !== "string") return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

/** Parse a keeper record and rebuild its resolver from the key hash: the hash and reward address must be the recorded ones. */
export function checkKeeperRecord(raw: unknown, network: string): KeeperCheck {
  if (!isObj(raw)) return { ok: false, reason: "the keeper record is not an object" };
  if (raw.network !== network) return { ok: false, reason: `the keeper record is for ${String(raw.network)}, not ${network}` };
  if (raw.keyHash === null || raw.keyHash === undefined) return { ok: false, reason: "the keeper record holds the placeholder (no key recorded)" };
  if (typeof raw.keyHash !== "string" || !KEY_HASH.test(raw.keyHash)) return { ok: false, reason: "the keeper record's key hash is malformed" };
  const r = raw.resolver;
  if (!isObj(r) || typeof r.hash !== "string" || typeof r.rewardAddress !== "string") {
    return { ok: false, reason: "the keeper record names no resolver credential" };
  }
  let rebuilt: { hash: string; rewardAddress: string };
  try {
    rebuilt = hostedResolver(raw.keyHash, network === "mainnet" ? 1 : 0);
  } catch (e) {
    return { ok: false, reason: `the keeper's resolver could not be rebuilt: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (rebuilt.hash !== r.hash || rebuilt.rewardAddress !== r.rewardAddress) {
    return { ok: false, reason: "the keeper's resolver credential is not the one its key hash derives" };
  }
  const markets = Array.isArray(raw.markets) ? raw.markets.filter((m): m is string => typeof m === "string" && MARKET_ID.test(m)) : [];
  return {
    ok: true,
    keeper: { network, keyHash: raw.keyHash, hash: rebuilt.hash, rewardAddress: rebuilt.rewardAddress, runs: httpsUrl(raw.runs), markets },
  };
}

/** The keeper of a record, or null. A record that is present but unusable is reported once on the console. */
export function loadKeeper(raw: unknown, network: string): KeeperRecord | null {
  if (raw === undefined) return null;
  const c = checkKeeperRecord(raw, network);
  if (c.ok) return c.keeper;
  console.info(`[verdict] ignoring deployments/${network}.keeper.json: ${c.reason}`);
  return null;
}

/** True when a market names this keeper's resolver script as its single resolver. */
export function isKeeperResolver(r: Resolver, keeper: Pick<KeeperRecord, "hash">): boolean {
  return r.type === "Single" && r.credential.type === "Script" && r.credential.hash === keeper.hash;
}

/** The keeper as a market shows it. */
export function keeperInfoOf(k: KeeperRecord, marketId: Hex, source: string): KeeperInfo {
  return { keyHash: k.keyHash, hash: k.hash, rewardAddress: k.rewardAddress, runs: k.runs, recorded: k.markets.includes(marketId), source };
}

/** The resolver's label on a keeper-resolved market. */
export const KEEPER_LABEL = "the hosted keeper, from the ADA/USD terms";
