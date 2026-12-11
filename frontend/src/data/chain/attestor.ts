// The attestor group that resolves attestor-resolved markets (L3).
//
// Its record, deployments/<network>.attestor.json, is written by the
// off-chain CLI (`AttestorRecord` in off-chain/src/attestor-node.ts, which is
// Node-only and not imported here). The record is optional and read
// defensively: absent, malformed, for another network, or naming a credential
// hash or reward address that `blsAttestorScript(outcome policy, group key,
// network tag)` does not rebuild to, it is ignored and no market is shown as
// attestor-resolved.
//
// A market is attestor-resolved when its resolver is `Single(Script(hash))`
// with the group's hash (the SDK's `isAttestedMarket`). Its proposal spends
// the market UTxO with ProposeResolution and withdraws 0 from the group's
// reward address, the redeemer being the group's signature;
// `readResolutionTx` finds both in a transaction's CBOR.

import { core } from "@meshsdk/core";
import { blsAttestorScript, decodeOutcomeSpend, networkTagHex, type OutcomeSpend } from "verdict-off-chain";

import type { AttestorInfo, Hex, OutRef, TxHash } from "../types";

/** The fields of an attestor record the app reads. */
export interface AttestorRecord {
  network: string;
  networkTag: string;
  threshold: number;
  size: number;
  groupKey: Hex;
  hash: Hex;
  rewardAddress: string;
  registerTx: TxHash | null;
}

/** A record whose credential was rebuilt from its group key, network tag and the deployment's outcome policy, and matches it. */
export interface LoadedAttestor {
  record: AttestorRecord;
  outcomePolicy: Hex;
}

export type AttestorCheck = { ok: true; attestor: LoadedAttestor } | { ok: false; reason: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isHex = (v: unknown, bytes?: number): v is string =>
  typeof v === "string" && v.length > 0 && /^([0-9a-f]{2})*$/.test(v) && (bytes === undefined || v.length === bytes * 2);
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 255;

/** The record's fields, shape-checked (nothing rebuilt yet). */
export function parseAttestorRecord(
  raw: unknown,
  network: string,
): { ok: true; record: AttestorRecord } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return { ok: false, reason: "no attestor record" };
  if (!isObj(raw)) return { ok: false, reason: "the attestor record is not an object" };
  if (raw.network !== network) return { ok: false, reason: `the attestor record is for ${String(raw.network)}, not ${network}` };
  if (!isStr(raw.networkTag)) return { ok: false, reason: "the attestor record has no network tag" };
  if (!isCount(raw.threshold) || !isCount(raw.size) || raw.threshold > raw.size) {
    return { ok: false, reason: "the attestor record's threshold and size are malformed" };
  }
  if (!isHex(raw.groupKey, 96)) return { ok: false, reason: "the attestor record's group key is not a 96-byte key" };
  if (!isHex(raw.hash, 28) || !isStr(raw.rewardAddress)) {
    return { ok: false, reason: "the attestor record's credential hash or reward address is malformed" };
  }
  const txs = isObj(raw.txs) ? raw.txs : {};
  return {
    ok: true,
    record: {
      network,
      networkTag: raw.networkTag,
      threshold: raw.threshold,
      size: raw.size,
      groupKey: raw.groupKey,
      hash: raw.hash,
      rewardAddress: raw.rewardAddress,
      registerTx: isHex(txs.register, 32) ? txs.register : null,
    },
  };
}

/**
 * Parse an attestor record and rebuild the group's credential with
 * `blsAttestorScript(outcomePolicy, groupKey, networkTagHex(networkTag))`:
 * its hash and reward address must be the ones the record states.
 */
export function checkAttestorRecord(raw: unknown, network: string, outcomePolicy: string | null | undefined): AttestorCheck {
  const parsed = parseAttestorRecord(raw, network);
  if (!parsed.ok) return parsed;
  const rec = parsed.record;
  if (!isHex(outcomePolicy, 28)) return { ok: false, reason: "no deployment record names the outcome policy the group signs for" };
  let script: { hash: string; rewardAddress: string };
  try {
    script = blsAttestorScript(outcomePolicy, rec.groupKey, networkTagHex(rec.networkTag), network === "mainnet" ? 1 : 0);
  } catch (e) {
    return { ok: false, reason: `the group's script could not be rebuilt: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (script.hash !== rec.hash) return { ok: false, reason: "the group's script does not match its recorded hash" };
  if (script.rewardAddress !== rec.rewardAddress) {
    return { ok: false, reason: "the group's script does not match its recorded reward address" };
  }
  return { ok: true, attestor: { record: rec, outcomePolicy } };
}

/** The attestor group of a record, or null. A record that is present but unusable is reported once on the console. */
export function loadAttestor(raw: unknown, network: string, outcomePolicy: string | null | undefined): LoadedAttestor | null {
  if (raw === undefined) return null;
  const c = checkAttestorRecord(raw, network, outcomePolicy);
  if (c.ok) return c.attestor;
  console.info(`[verdict] ignoring deployments/${network}.attestor.json: ${c.reason}`);
  return null;
}

/** The group as the UI shows it. */
export function attestorInfoOf(a: LoadedAttestor, source: string): AttestorInfo {
  const r = a.record;
  return {
    threshold: r.threshold,
    size: r.size,
    networkTag: r.networkTag,
    groupKey: r.groupKey,
    outcomePolicy: a.outcomePolicy,
    hash: r.hash,
    rewardAddress: r.rewardAddress,
    registerTx: r.registerTx,
    source,
  };
}

// ------------------------------------------------------------------ resolution transactions

/** The redeemer of the withdrawal at the group's reward address. */
export type AttestationRedeemer = { kind: "none" } | { kind: "bytes"; hex: Hex } | { kind: "notBytes" };

/** What a resolution transaction does to a market, read from its CBOR. */
export interface ResolutionTx {
  /** The market's spend redeemer (ProposeResolution, Veto or Arbitrate), when the transaction has one. */
  step: Exclude<OutcomeSpend, { kind: "Retire" }> | null;
  /** The input that redeemer spends: the market UTxO the previous step wrote. */
  spent: OutRef | null;
  attestation: AttestationRedeemer;
}

const { Serialization, Cardano } = core;

const hexOf = (b: Uint8Array): Hex => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** A reward account's credential, for ordering withdrawals; null when it is not a reward address. */
function stakeCredential(account: string): { script: boolean; hash: string } | null {
  try {
    const c = Cardano.Address.fromBech32(account).asReward()?.getPaymentCredential();
    return c ? { script: c.type === Cardano.CredentialType.ScriptHash, hash: String(c.hash) } : null;
  } catch {
    return null;
  }
}

/**
 * Withdrawals in the ledger's order, which Reward redeemer indices refer to:
 * script credentials before key credentials, each by hash (Mesh's tx parser
 * sorts them the same way).
 */
export function sortedWithdrawals(accounts: Iterable<string>): string[] {
  const keyed = [...accounts].map((a) => ({ a, c: stakeCredential(a) }));
  keyed.sort((x, y) => {
    if (!x.c || !y.c) return x.c ? -1 : y.c ? 1 : 0;
    if (x.c.script !== y.c.script) return x.c.script ? -1 : 1;
    return x.c.hash < y.c.hash ? -1 : x.c.hash > y.c.hash ? 1 : 0;
  });
  return keyed.map((k) => k.a);
}

/** Inputs in the ledger's order, which Spend redeemer indices refer to: by transaction id, then output index. */
function sortedInputs(tx: InstanceType<typeof Serialization.Transaction>): OutRef[] {
  return tx
    .body()
    .inputs()
    .values()
    .map((i) => ({ txHash: String(i.transactionId()).toLowerCase(), outputIndex: Number(i.index()) }))
    .sort((a, b) => (a.txHash < b.txHash ? -1 : a.txHash > b.txHash ? 1 : a.outputIndex - b.outputIndex));
}

/**
 * Read a transaction's CBOR (hex): the market step it takes, the input that
 * step spends, and the redeemer of its withdrawal at `rewardAddress` (the
 * attestor group's). Throws when the CBOR is not a transaction.
 */
export function readResolutionTx(cborHex: string, rewardAddress: string): ResolutionTx {
  const tx = Serialization.Transaction.fromCbor(Serialization.TxCBOR(cborHex.trim().toLowerCase()));
  const redeemers = tx.witnessSet().redeemers()?.values() ?? [];

  let attestation: AttestationRedeemer = { kind: "none" };
  const accounts = sortedWithdrawals(tx.body().withdrawals()?.keys() ?? []);
  const at = accounts.findIndex((a) => a.toLowerCase() === rewardAddress.toLowerCase());
  if (at >= 0) {
    const r = redeemers.find((x) => x.tag() === Serialization.RedeemerTag.Reward && Number(x.index()) === at);
    const bytes = r?.data().asBoundedBytes();
    attestation = !r ? { kind: "none" } : bytes ? { kind: "bytes", hex: hexOf(bytes) } : { kind: "notBytes" };
  }

  let step: ResolutionTx["step"] = null;
  let spent: OutRef | null = null;
  const inputs = sortedInputs(tx);
  for (const r of redeemers) {
    if (r.tag() !== Serialization.RedeemerTag.Spend) continue;
    let s: OutcomeSpend;
    try {
      s = decodeOutcomeSpend(r.data().toCbor());
    } catch {
      continue; // another script's redeemer
    }
    if (s.kind === "Retire") continue;
    step = s;
    spent = inputs[Number(r.index())] ?? null;
    break;
  }
  return { step, spent, attestation };
}
