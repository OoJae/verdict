// The attestor group of attestor-resolved markets (L3), for the CLI: the
// record in deployments/<network>.attestor.json, dealing the group's shares,
// registering its credential, signing and proposing, and a keeper round in
// which each attestor recomputes the answer from the sources itself.
//
// How shares are dealt is outside the protocol (spec, bls_attestor): a dealer
// or a distributed key generation. On preprod one operator holds all of them.
// The dealer's seed is the deployer key's CIP-8 signature over a label
// (dealerLabel). Ed25519 signatures are deterministic, so the same key deals
// the same group on every run and no new secret has to be stored. The record
// holds only public values: the group key, each attestor's public key, and
// the dealer version. Whoever gets the deployer key to sign that label learns
// every share, so the key must never sign it for anyone else.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { blake2b } from "@noble/hashes/blake2.js";
import { hexToBytes } from "@noble/hashes/utils.js";

import { DEPLOYMENTS_DIR, type Role, type VerdictRuntime } from "./deploy-node.js";
import { assess, evidence, failure, type KeeperEvent, withMessage } from "./keepers/watch.js";
import type { Observation } from "./keepers/ada-usd.js";
import {
  attestationFor,
  attestedProposeParts,
  attestorScripts,
  type AttestorScripts,
  type AttestorSharing,
  combinePartials,
  dealSharing,
  isAttestedMarket,
  listMarkets,
  type MarketUtxo,
  type Outcome,
  partialSign,
  type QuestionDoc,
  registerAttestorParts,
  verifyAttestation,
} from "./verdict/index.js";

export type AttestorRecord = {
  network: string;
  /** Bound into every attestation, so one network's signatures mean nothing on another. */
  networkTag: string;
  threshold: number;
  size: number;
  groupKey: string;
  /** shareKeys[i - 1] is attestor i's public key. */
  shareKeys: string[];
  hash: string;
  rewardAddress: string;
  /**
   * How the dealer seed was derived (dealerLabel). Records dealt before
   * version 2 have none, such as the live preprod group: they use version 1.
   */
  dealerVersion?: DealerSeedVersion;
  txs: { register?: string };
};

export const DEFAULT_GROUP = { threshold: 3, size: 5 };

export type DealerSeedVersion = 1 | 2;

/** The seed version new deals use. */
export const DEALER_SEED_VERSION: DealerSeedVersion = 2;

/** What a group's dealing depends on, besides the deployer key. */
export type DealerGroup = { network: string; threshold: number; size: number; version: DealerSeedVersion };

/**
 * The label the deployer key signs to seed the dealer. Version 1 is one
 * fixed label. Coefficient 0, the group's secret, does not depend on t or n,
 * so a version 1 deal at another threshold or size gives the same group key,
 * and so does one on another network with the same network id (preview and
 * preprod). Version 2 names the network, t and n in the label, so each gives
 * its own key. Version 1 stays for the groups already dealt with it.
 */
export function dealerLabel(g: DealerGroup): string {
  if (g.version === 1) return "verdict attestor dealer v1";
  return `verdict attestor dealer v2 ${JSON.stringify({ network: g.network, threshold: g.threshold, size: g.size })}`;
}

/** Deal the group from `sign`, a CIP-8 signer (hex payload in, signature hex out), over dealerLabel. */
export async function dealGroup(sign: (payloadHex: string) => Promise<string>, g: DealerGroup): Promise<AttestorSharing> {
  const sig = await sign(Buffer.from(dealerLabel(g)).toString("hex"));
  return dealSharing(blake2b(hexToBytes(sig), { dkLen: 32 }), g.threshold, g.size);
}

/** A record's dealing: version 1 when it names none. */
export function dealerGroupOf(rec: Pick<AttestorRecord, "network" | "threshold" | "size" | "dealerVersion">): DealerGroup {
  const version = rec.dealerVersion ?? 1;
  if (version !== 1 && version !== 2) throw new Error(`Unknown dealer seed version ${String(version)} in the attestor record`);
  return { network: rec.network, threshold: rec.threshold, size: rec.size, version };
}

/** The group's script with the dealing its record names, so its shares can be dealt again. */
export type RecordedAttestor = AttestorScripts & { dealer: DealerGroup };

export function attestorPath(network: string, dir = DEPLOYMENTS_DIR): string {
  return join(dir, `${network}.attestor.json`);
}

export function loadAttestorRecord(network: string, dir = DEPLOYMENTS_DIR): AttestorRecord | null {
  const path = attestorPath(network, dir);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as AttestorRecord) : null;
}

function saveAttestorRecord(rec: AttestorRecord, dir: string): void {
  const path = attestorPath(rec.network, dir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(rec, null, 2)}\n`);
}

/** Rebuild the group's script from its record, and check its hash. */
export function attestorFromRecord(rt: VerdictRuntime, rec: AttestorRecord): RecordedAttestor {
  const a = attestorScripts(rt.ctx, { groupKey: rec.groupKey, networkTag: rec.networkTag, threshold: rec.threshold, size: rec.size });
  if (a.hash !== rec.hash || a.rewardAddress !== rec.rewardAddress) {
    throw new Error(`${rec.network}.attestor.json does not match this deployment's outcome policy`);
  }
  return { ...a, dealer: dealerGroupOf(rec) };
}

export function requireAttestor(rt: VerdictRuntime, dir = DEPLOYMENTS_DIR): RecordedAttestor {
  const rec = loadAttestorRecord(rt.network, dir);
  if (!rec?.txs.register) throw new Error(`No attestor group on ${rt.network}: run attest-deploy before this`);
  return attestorFromRecord(rt, rec);
}

/** Deal the group from the deployer key (see the header). */
async function dealFromDeployer(rt: VerdictRuntime, g: DealerGroup) {
  const d = rt.wallets.deployer;
  return dealGroup(async (payload) => (await d.wallet.signData(payload, d.address)).signature, g);
}

/** The dealt group, checked against its record: the deployer key must be the one that dealt it. */
async function sharesFor(rt: VerdictRuntime, attestor: RecordedAttestor) {
  const s = await dealFromDeployer(rt, attestor.dealer);
  if (s.groupKey !== attestor.params.groupKey) throw new Error("This deployer key did not deal the recorded attestor group");
  return s;
}

/** A ledger refusal of a registration certificate for a credential that is registered already. */
const ALREADY_REGISTERED =
  // Conway's ledger rule (cardano-submit-api, Blockfrost, Koios), the earlier eras' one,
  // Ogmios's error name, and the TxEmulator's "already registered credentials".
  /StakeKeyRegisteredDELEG|StakeKeyAlreadyRegistered|CredentialAlreadyRegistered|already registered/i;

function refusedAsRegistered(e: unknown): boolean {
  for (let x: unknown = e, i = 0; x instanceof Error && i < 5; x = x.cause, i++) {
    if (ALREADY_REGISTERED.test(x.message)) return true;
  }
  return false;
}

/**
 * Register the group's credential and record the transaction. When the
 * ledger says the credential is registered already, an earlier run's
 * registration landed without being recorded: the error says so, and where
 * to record it, instead of the ledger's text alone.
 */
async function registerGroup(rt: VerdictRuntime, a: AttestorScripts, rec: AttestorRecord, dir: string, log: (m: string) => void) {
  let built;
  try {
    built = await rt.send("deployer", registerAttestorParts(a));
  } catch (e) {
    if (!refusedAsRegistered(e)) throw e;
    throw new Error(
      `The ledger refused the registration: the group's credential (script ${a.hash}) is already registered, ` +
        `so an earlier registration landed without being recorded. Check the stake address ${a.rewardAddress}, ` +
        `then put that registration's transaction hash in ${attestorPath(rec.network, dir)} as txs.register.`,
      { cause: e },
    );
  }
  rec.txs.register = built.txHash;
  saveAttestorRecord(rec, dir);
  log(`Registered the attestor group's credential: ${built.txHash}`);
}

/**
 * Deal the group and register its withdraw-0 credential (one 2 ADA stake
 * deposit). The record is written before submitting. A rerun after the
 * registration is a no-op.
 *
 * A rerun before the registration is recorded resumes the record: it deals
 * the same group again, with the record's seed version (1 when it names
 * none), t and n. Its registration may have landed unrecorded, and a fresh
 * deal would register a second credential and strand the deposit of the one
 * that landed. If it did land, the ledger refuses the resumed registration,
 * and the error says how to record it.
 */
export async function deployAttestor(
  rt: VerdictRuntime,
  group: { threshold: number; size: number } = DEFAULT_GROUP,
  dir = DEPLOYMENTS_DIR,
  log: (m: string) => void = () => {},
): Promise<AttestorRecord> {
  const existing = loadAttestorRecord(rt.network, dir);
  if (existing?.txs.register) {
    attestorFromRecord(rt, existing);
    log(`The attestor group is already registered on ${rt.network}.`);
    return existing;
  }
  if (existing) {
    let a: RecordedAttestor;
    try {
      a = attestorFromRecord(rt, existing);
    } catch (e) {
      throw new Error(`${(e as Error).message}, and it records no registration: remove ${attestorPath(rt.network, dir)} to deal a new group`);
    }
    await sharesFor(rt, a);
    log(`Resuming the recorded attestor group (seed version ${a.dealer.version}, ${existing.threshold} of ${existing.size}).`);
    await registerGroup(rt, a, existing, dir, log);
    return existing;
  }
  // A new deal names its network, t and n in the seed (version 2).
  const s = await dealFromDeployer(rt, { network: rt.network, ...group, version: DEALER_SEED_VERSION });
  const networkTag = `verdict-${rt.network}`;
  const a = attestorScripts(rt.ctx, { groupKey: s.groupKey, networkTag, threshold: s.threshold, size: s.size });
  const rec: AttestorRecord = {
    network: rt.network,
    networkTag,
    threshold: s.threshold,
    size: s.size,
    groupKey: s.groupKey,
    shareKeys: s.shareKeys,
    hash: a.hash,
    rewardAddress: a.rewardAddress,
    dealerVersion: DEALER_SEED_VERSION,
    txs: {},
  };
  saveAttestorRecord(rec, dir);
  await registerGroup(rt, a, rec, dir, log);
  return rec;
}

export type Attestation = {
  message: string;
  partials: { index: number; signature: string }[];
  signature: string;
};

/**
 * Attestors `signers` (1-based) each sign `outcome` on `marketId`. Every
 * partial is checked against its attestor's public key, and the combined
 * signature against the group key.
 */
export async function attest(
  rt: VerdictRuntime,
  attestor: RecordedAttestor,
  marketId: string,
  outcome: Outcome,
  signers: number[],
): Promise<Attestation> {
  const s = await sharesFor(rt, attestor);
  if (new Set(signers).size < s.threshold) throw new Error(`The group needs ${s.threshold} distinct attestors; ${signers.join(",")} given`);
  const msg = attestationFor(rt.ctx, attestor, marketId, outcome);
  const partials = signers.map((index) => {
    const share = s.shares[index - 1];
    if (share === undefined) throw new Error(`There is no attestor ${index} in a group of ${s.size}`);
    const signature = partialSign(share, msg);
    if (!verifyAttestation(s.shareKeys[index - 1]!, msg, signature)) throw new Error(`Attestor ${index}'s partial does not check`);
    return { index, signature };
  });
  const signature = combinePartials(partials);
  if (!verifyAttestation(s.groupKey, msg, signature)) throw new Error("The combined signature does not check against the group key");
  return { message: Buffer.from(msg).toString("hex"), partials, signature };
}

/** Propose `outcome` with the group's signature. Anyone may submit it; `payer` pays the fee. */
export async function proposeAttested(
  rt: VerdictRuntime,
  attestor: RecordedAttestor,
  market: MarketUtxo,
  outcome: Outcome,
  signers: number[],
  opts: { payer?: Role; ttlMs?: number; evidence?: string[] } = {},
): Promise<{ txHash: string; finalizeAfter: number; attestation: Attestation }> {
  const attestation = await attest(rt, attestor, market.datum.marketId, outcome, signers);
  const action = attestedProposeParts(rt.ctx, attestor, {
    market,
    outcome,
    signature: attestation.signature,
    now: await rt.now(),
    ttlMs: opts.ttlMs ?? 120_000,
  });
  const built = await rt.send(opts.payer ?? "resolver", opts.evidence ? withMessage(action, opts.evidence) : action);
  return { txHash: built.txHash, finalizeAfter: action.finalizeAfter, attestation };
}

/**
 * One attestor round: on every Open attested market whose resolution window
 * is open, earliest timeout to latest, each of `signers` recomputes the
 * answer from the question's sources on its own and would sign only that. An
 * attestor whose sources did not answer abstains. When `threshold` of them
 * agree, their partials combine and the group proposes, with the evidence.
 * A market whose proposal fails is reported and the round goes on.
 */
export async function attestorRound(
  rt: VerdictRuntime,
  attestor: RecordedAttestor,
  questions: Map<string, QuestionDoc>,
  opts: { signers?: number[]; payer?: Role; dryRun?: boolean; ttlMs?: number; observe?: (at: number) => Promise<Observation> } = {},
): Promise<KeeperEvent[]> {
  const { threshold, size } = attestor.params;
  const signers = opts.signers ?? Array.from({ length: size }, (_, i) => i + 1);
  const now = await rt.now();
  const events: KeeperEvent[] = [];
  const markets = (await listMarkets(rt.provider, rt.scripts)).sort((a, b) => a.datum.resolutionTimeout - b.datum.resolutionTimeout);
  for (const m of markets) {
    const md = m.datum;
    if (!isAttestedMarket(md, attestor) || md.status.kind !== "Open") continue;
    if (now < md.resolveAfter || now >= md.resolutionTimeout - 30_000) continue;
    try {
      // Each attestor assesses on its own (its own fetches); one without an answer abstains.
      const views = await Promise.all(signers.map(async (index) => ({ index, a: await assess(m, questions, now, { observe: opts.observe }) })));
      const byAnswer = new Map<Outcome, number[]>();
      for (const { index, a } of views) if (a.answer) byAnswer.set(a.answer, [...(byAnswer.get(a.answer) ?? []), index]);
      const agreed = [...byAnswer].find(([, ids]) => ids.length >= threshold);
      if (!agreed) {
        const abstained = views.filter((v) => !v.a.answer);
        const why = abstained.length > 0 ? `${abstained.length} abstain: ${abstained[0]!.a.skipped}` : "";
        const tally = [...[...byAnswer].map(([o, ids]) => `${o} ${ids.length}`), why].filter(Boolean).join(", ") || "no answers";
        events.push({ marketId: md.marketId, action: "wait", note: `${threshold} of ${size} must agree (${tally})` });
        continue;
      }
      const [outcome, ids] = agreed;
      const using = ids.slice(0, threshold);
      if (opts.dryRun) {
        events.push({ marketId: md.marketId, action: "would propose", outcome, note: `attestors ${using.join(",")}` });
        continue;
      }
      const a = views.find((v) => v.index === using[0])!.a;
      const lines = [...evidence(a, "propose"), `attestors ${using.join(",")} of ${size}`];
      const done = await proposeAttested(rt, attestor, m, outcome, using, { payer: opts.payer, ttlMs: opts.ttlMs, evidence: lines });
      events.push({ marketId: md.marketId, action: "propose", outcome, txHash: done.txHash, note: `attestors ${using.join(",")}` });
    } catch (e) {
      events.push(failure(md.marketId, "propose", e));
    }
  }
  return events;
}
