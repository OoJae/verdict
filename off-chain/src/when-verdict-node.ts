// Results as credentials for the CLI: a ContractsLibrary linear vesting grant
// whose beneficiary is `when_verdict(market, side, holder)`, recorded in
// deployments/<network>.when-verdict.json. `grantOnVerdict` registers the
// credential (once) and locks the grant; `claimOnVerdict` claims it once the
// market is final on that side; `recoverGrant` lets the locker take it back
// after the recovery time. See src/verdict/when-verdict.ts and
// `when_verdict` in spec/verdict.md §5.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { cancelParts, lockParts, type VestingDatum, vestingScriptAddress } from "@contracts-library/meshjs";

import { DEPLOYMENTS_DIR, type Role, type VerdictRuntime } from "./deploy-node.js";
import {
  claimVestingOnVerdictParts,
  type Credential,
  getMarket,
  type Outcome,
  provableFrom,
  registerWhenVerdictParts,
  whenVerdictScripts,
} from "./verdict/index.js";

export type WhenVerdictGrant = {
  marketId: string;
  side: Outcome;
  then: Credential;
  /** The when_verdict instance (the grant's beneficiary). */
  hash: string;
  rewardAddress: string;
  /** Lovelace locked, as a decimal string. */
  lovelace: string;
  locker: Credential;
  startTime: number;
  endTime: number;
  recoveryTime: number;
  /** Where the grant sits while it is locked. */
  lockedAt?: { txHash: string; outputIndex: number };
  txs: { register?: string; lock?: string; claim?: string; recover?: string };
};

export type WhenVerdictRecord = { network: string; grants: WhenVerdictGrant[] };

export function whenVerdictPath(network: string, dir = DEPLOYMENTS_DIR): string {
  return join(dir, `${network}.when-verdict.json`);
}

export function loadWhenVerdictRecord(network: string, dir = DEPLOYMENTS_DIR): WhenVerdictRecord {
  const p = whenVerdictPath(network, dir);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf-8")) as WhenVerdictRecord) : { network, grants: [] };
}

function save(rec: WhenVerdictRecord, dir: string): void {
  const p = whenVerdictPath(rec.network, dir);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${JSON.stringify(rec, null, 2)}\n`);
}

const datumOf = (g: WhenVerdictGrant): VestingDatum => ({
  beneficiary: { kind: "script", hash: g.hash },
  locker: g.locker,
  vesting: [{ policyId: "", assetName: "", total: BigInt(g.lovelace) }],
  startTime: g.startTime,
  endTime: g.endTime,
  recoveryTime: g.recoveryTime,
});

/**
 * Lock `lovelace` from `locker` in a linear vesting grant to `holder`, gated on
 * `marketId` resolving `side`. It vests over `vestMs` from now; after
 * `recoverMs` from now the locker may take back whatever is left. Registers the
 * credential beforehand if no earlier grant did. Each run takes one step.
 */
export async function grantOnVerdict(
  rt: VerdictRuntime,
  p: { marketId: string; side: Outcome; holder: Role; locker: Role; lovelace: bigint; vestMs: number; recoverMs: number; dir?: string; log?: (m: string) => void },
): Promise<WhenVerdictGrant> {
  const dir = p.dir ?? DEPLOYMENTS_DIR;
  const log = p.log ?? (() => {});
  const rec = loadWhenVerdictRecord(rt.network, dir);
  const m = await getMarket(rt.provider, rt.scripts, p.marketId);
  if (!m) throw new Error(`No market ${p.marketId}`);
  const then: Credential = { kind: "key", hash: rt.wallets[p.holder].pkh };
  const w = whenVerdictScripts(rt.ctx, { marketId: m.datum.marketId, side: p.side, then });
  let g = rec.grants.find((x) => x.hash === w.hash && !x.txs.lock);
  if (!g) {
    const now = await rt.now();
    g = {
      marketId: m.datum.marketId,
      side: p.side,
      then,
      hash: w.hash,
      rewardAddress: w.rewardAddress,
      lovelace: p.lovelace.toString(),
      locker: { kind: "key", hash: rt.wallets[p.locker].pkh },
      startTime: now,
      endTime: now + p.vestMs,
      recoveryTime: now + p.recoverMs,
      txs: {},
    };
    rec.grants.push(g);
    save(rec, dir);
  }
  const registered = rec.grants.some((x) => x.hash === w.hash && x.txs.register);
  if (!registered) {
    const built = await rt.send(p.locker, registerWhenVerdictParts(w));
    g.txs.register = built.txHash;
    save(rec, dir);
    log(`Registered when_verdict ${w.hash.slice(0, 8)}… (${p.side} on ${m.datum.marketId.slice(0, 10)}…): ${built.txHash}`);
  }
  const datum = datumOf(g);
  const built = await rt.send(p.locker, { parts: lockParts({ datum, networkId: rt.ctx.scripts.params.networkId }), window: {} });
  // The library's vesting address is shared by every grant on the network, so
  // find ours among this transaction's outputs rather than listing it.
  const vestingAddress = vestingScriptAddress(rt.ctx.scripts.params.networkId);
  const out = (await rt.provider.fetchUTxOs(built.txHash)).find((u) => u.output.address === vestingAddress);
  if (!out) throw new Error(`Lock ${built.txHash} has no output at the vesting address`);
  g.txs.lock = built.txHash;
  g.lockedAt = { txHash: built.txHash, outputIndex: out.input.outputIndex };
  save(rec, dir);
  log(`Locked ${Number(p.lovelace) / 1e6} ADA for ${p.holder}, vesting only if the market resolves ${p.side}: ${built.txHash}`);
  return g;
}

async function lockedUtxo(rt: VerdictRuntime, g: WhenVerdictGrant) {
  if (!g.lockedAt) throw new Error("That grant was never locked");
  const [u] = await rt.provider.fetchUTxOs(g.lockedAt.txHash, g.lockedAt.outputIndex);
  if (!u || u.output.address !== vestingScriptAddress(rt.ctx.scripts.params.networkId)) {
    throw new Error(`No grant at ${g.lockedAt.txHash}#${g.lockedAt.outputIndex}`);
  }
  return u;
}

function findGrant(rec: WhenVerdictRecord, marketId: string): WhenVerdictGrant {
  const g = rec.grants.find((x) => x.marketId.startsWith(marketId.toLowerCase()) && x.txs.lock && !x.txs.claim && !x.txs.recover);
  if (!g) throw new Error(`No open grant on market ${marketId}`);
  return g;
}

/** The holder claims a grant whose market is final on its side. */
export async function claimOnVerdict(rt: VerdictRuntime, p: { marketId: string; holder: Role; dir?: string; log?: (m: string) => void }): Promise<string> {
  const dir = p.dir ?? DEPLOYMENTS_DIR;
  const rec = loadWhenVerdictRecord(rt.network, dir);
  const g = findGrant(rec, p.marketId);
  if (g.then.kind !== "key" || g.then.hash !== rt.wallets[p.holder].pkh) throw new Error(`That grant is not ${p.holder}'s`);
  const m = await getMarket(rt.provider, rt.scripts, g.marketId);
  if (!m) throw new Error(`Market ${g.marketId} is gone (retired): the grant can only be recovered by its locker`);
  const from = provableFrom(m.datum, g.side);
  if (from === null) throw new Error(`Market ${g.marketId.slice(0, 10)}… does not point to ${g.side}`);
  const w = whenVerdictScripts(rt.ctx, { marketId: g.marketId, side: g.side, then: g.then });
  const a = claimVestingOnVerdictParts(rt.ctx, w, {
    vestingUtxo: await lockedUtxo(rt, g),
    datum: datumOf(g),
    market: m,
    then: { kind: "key", keyHash: g.then.hash },
    now: await rt.now(),
  });
  const built = await rt.send(p.holder, a);
  g.txs.claim = built.txHash;
  save(rec, dir);
  p.log?.(`${p.holder} claimed the grant on ${g.marketId.slice(0, 10)}… (${g.side}): ${built.txHash}`);
  return built.txHash;
}

/** After the recovery time the locker takes back a grant nobody could claim. */
export async function recoverGrant(rt: VerdictRuntime, p: { marketId: string; locker: Role; dir?: string; log?: (m: string) => void }): Promise<string> {
  const dir = p.dir ?? DEPLOYMENTS_DIR;
  const rec = loadWhenVerdictRecord(rt.network, dir);
  const g = findGrant(rec, p.marketId);
  const now = await rt.now();
  // The library's validator wants the lower bound strictly after the recovery time.
  if (now <= g.recoveryTime) throw new Error(`Not recoverable until after ${new Date(g.recoveryTime).toISOString()}`);
  const built = await rt.send(p.locker, { parts: cancelParts({ vestingUtxo: await lockedUtxo(rt, g), datum: datumOf(g), validFrom: Math.max(g.recoveryTime + 1, now - 60_000) }), window: {} });
  g.txs.recover = built.txHash;
  save(rec, dir);
  p.log?.(`The locker recovered the grant on ${g.marketId.slice(0, 10)}…: ${built.txHash}`);
  return built.txHash;
}
