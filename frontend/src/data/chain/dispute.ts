// Open disputes: the guardian script that lets anyone dispute a proposed
// result by locking a bond (`dispute` in spec/verdict.md §5).
//
// Its record, deployments/<network>.dispute.json, is written by the off-chain
// CLI (`dispute-deploy`). It is optional and read defensively: absent,
// malformed, for another network, or naming a hash, address or reward
// address that `disputeScript(outcome policy, arbiter, bond)` does not
// rebuild to, it is ignored, and no market is shown as open to disputes.

import { type Credential, disputeScript } from "verdict-off-chain";

import type { DisputeInfo, Hex, TxHash } from "../types";
import { credentialOf } from "./map";

export interface DisputeRecord {
  network: string;
  arbiter: Credential;
  bond: bigint;
  hash: Hex;
  address: string;
  rewardAddress: string;
  registerTx: TxHash | null;
}

export interface LoadedDispute {
  record: DisputeRecord;
  outcomePolicy: Hex;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isHex = (v: unknown, bytes?: number): v is string =>
  typeof v === "string" && /^([0-9a-f]{2})+$/.test(v) && (bytes === undefined || v.length === bytes * 2);

export type DisputeCheck = { ok: true; dispute: LoadedDispute } | { ok: false; reason: string };

/** Parse a dispute record and rebuild its script: the hash and both addresses must be the recorded ones. */
export function checkDisputeRecord(raw: unknown, network: string, outcomePolicy: string | null | undefined): DisputeCheck {
  if (!isObj(raw)) return { ok: false, reason: "the dispute record is not an object" };
  if (raw.network !== network) return { ok: false, reason: `the dispute record is for ${String(raw.network)}, not ${network}` };
  const a = raw.arbiter;
  if (!isObj(a) || (a.kind !== "key" && a.kind !== "script") || !isHex(a.hash, 28)) return { ok: false, reason: "the dispute record's arbiter is malformed" };
  if (typeof raw.bond !== "string" || !/^[1-9][0-9]{0,15}$/.test(raw.bond)) return { ok: false, reason: "the dispute record's bond is malformed" };
  if (!isHex(raw.hash, 28) || typeof raw.address !== "string" || typeof raw.rewardAddress !== "string") {
    return { ok: false, reason: "the dispute record's hash or addresses are malformed" };
  }
  if (!isHex(outcomePolicy, 28)) return { ok: false, reason: "no deployment record names the outcome policy" };
  const arbiter: Credential = { kind: a.kind, hash: a.hash };
  const bond = BigInt(raw.bond);
  let s: { hash: string; address: string; rewardAddress: string };
  try {
    s = disputeScript(outcomePolicy, arbiter, bond, network === "mainnet" ? 1 : 0);
  } catch (e) {
    return { ok: false, reason: `the dispute script could not be rebuilt: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (s.hash !== raw.hash || s.address !== raw.address || s.rewardAddress !== raw.rewardAddress) {
    return { ok: false, reason: "the dispute script does not match its record" };
  }
  const txs = isObj(raw.txs) ? raw.txs : {};
  return {
    ok: true,
    dispute: {
      outcomePolicy,
      record: { network, arbiter, bond, hash: s.hash, address: s.address, rewardAddress: s.rewardAddress, registerTx: isHex(txs.register, 32) ? txs.register : null },
    },
  };
}

/** The dispute guardian of a record, or null. A record that is present but unusable is reported once on the console. */
export function loadDispute(raw: unknown, network: string, outcomePolicy: string | null | undefined): LoadedDispute | null {
  if (raw === undefined) return null;
  const c = checkDisputeRecord(raw, network, outcomePolicy);
  if (c.ok) return c.dispute;
  console.info(`[verdict] ignoring deployments/${network}.dispute.json: ${c.reason}`);
  return null;
}

export function disputeInfoOf(d: LoadedDispute, arbiterLabel: string | null, source: string): DisputeInfo {
  const r = d.record;
  return { bond: r.bond, hash: r.hash, address: r.address, arbiter: credentialOf(r.arbiter), arbiterLabel, registerTx: r.registerTx, source };
}
