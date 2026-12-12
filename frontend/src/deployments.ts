// The Verdict deployment this build talks to.
//
// `just deploy` in off-chain/ writes deployments/<network>.json at the
// repository root (the SDK's `DeploymentRecord`). This module bundles that
// file when it exists for the configured network, and otherwise falls back to
// src/deployments.json, which holds a copy of a record for builds made
// outside the repository (`{}` means "not deployed yet"). Without a usable
// record the app runs on demo data unless VITE_DATA=chain asks otherwise, and
// then shows "not deployed yet" instead of reading the chain.

import type { DeploymentRecord, OutRef } from "verdict-off-chain";
import { parseNetwork } from "./provider/resolve";
import local from "./deployments.json";

export type { DeploymentRecord };

const network = parseNetwork(import.meta.env.VITE_NETWORK);

// Eager: the record is compiled into the bundle, so a deploy needs a rebuild.
const repoRecords = import.meta.glob<unknown>("../../deployments/*.json", { eager: true, import: "default" });

const isHex = (v: unknown, bytes?: number): v is string =>
  typeof v === "string" && /^[0-9a-f]*$/.test(v) && v.length > 0 && (bytes === undefined || v.length === bytes * 2);
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isRef = (v: unknown): v is OutRef =>
  isObj(v) && isHex(v.txHash, 32) && Number.isInteger(v.outputIndex) && (v.outputIndex as number) >= 0;

/**
 * A deployment record the app can use, or null. Checks the fields the app
 * reads: script hashes and addresses, the S_M Settings NFT, the tUSD unit, the
 * reference scripts, and the parameters the scripts are rebuilt from.
 */
export function parseDeployment(raw: unknown, expectedNetworkId: 0 | 1): DeploymentRecord | null {
  if (!isObj(raw)) return null;
  const { networkId, params, hashes, addresses, settingsNfts, tusdUnit, refs } = raw;
  if (networkId !== expectedNetworkId) return null;
  if (!isObj(params) || !isObj(hashes) || !isObj(addresses) || !isObj(settingsNfts) || !isObj(refs)) return null;
  for (const k of ["outcome", "pool", "sm", "testUsd"]) if (!isHex(hashes[k], 28)) return null;
  for (const k of ["outcome", "pool", "sm"]) if (!isStr(addresses[k])) return null;
  if (!isHex(settingsNfts.sm) || !isHex(tusdUnit)) return null;
  if (!isRef(params.scSeed) || !isRef(params.smSeed)) return null;
  for (const r of Object.values(refs)) if (!isRef(r)) return null;
  return raw as DeploymentRecord;
}

export type DeploymentSource = "repo" | "bundled";

function load(): { record: DeploymentRecord | null; source: DeploymentSource | null } {
  const id = network === "mainnet" ? 1 : 0;
  const fromRepo = parseDeployment(repoRecords[`../../deployments/${network}.json`], id);
  if (fromRepo) return { record: fromRepo, source: "repo" };
  const bundled = parseDeployment(local, id);
  if (bundled && (bundled.network === undefined || bundled.network === network)) {
    return { record: bundled, source: "bundled" };
  }
  return { record: null, source: null };
}

const loaded = load();

/** The deployment for the configured network, or null when there is none. */
export const deployment: DeploymentRecord | null = loaded.record;

/** Where `deployment` came from, for display. */
export function deploymentSourceLabel(): string {
  if (loaded.source === "repo") return `deployments/${network}.json`;
  if (loaded.source === "bundled") return "frontend/src/deployments.json";
  return "none";
}

export interface HashRow {
  group: string;
  key: string;
  label: string;
  value: string;
}

const SCRIPT_LABELS: Record<string, string> = {
  outcome: "Outcome (market registry and beacon)",
  pool: "Pool (vault, YES/NO policy, accountant)",
  sm: "Market settings (S_M)",
  committee: "Committee (M-of-N credential)",
  sc: "Committee settings (S_C)",
  testUsd: "tUSD test collateral",
  referenceVault: "Reference script vault",
  order: "Order (L1 venue limit orders)",
};

const NATIVE_LABELS: Record<string, string> = {
  gNs: "Guardian native multisig",
  aNs: "Committee settings admin",
};

const NATIVE = new Set(Object.keys(NATIVE_LABELS));

export function hashRows(d: DeploymentRecord | null = deployment): HashRow[] {
  if (!d) return [];
  const rows: HashRow[] = [];
  for (const [k, v] of Object.entries(d.hashes)) {
    if (NATIVE.has(k)) continue;
    rows.push({ group: "Validators", key: k, label: SCRIPT_LABELS[k] ?? k, value: v });
  }
  for (const [k, label] of Object.entries(NATIVE_LABELS)) {
    const v = d.hashes[k];
    if (v) rows.push({ group: "Native scripts", key: k, label, value: v });
  }
  rows.push({ group: "Settings", key: "nft.sm", label: "Market settings NFT (S_M)", value: d.settingsNfts.sm });
  if (d.settingsNfts.sc) {
    rows.push({ group: "Settings", key: "nft.sc", label: "Committee settings NFT (S_C)", value: d.settingsNfts.sc });
  }
  rows.push({ group: "Collateral", key: "tusd", label: "tUSD unit (policy + name)", value: d.tusdUnit });
  for (const [k, r] of Object.entries(d.refs)) {
    if (!r) continue;
    rows.push({
      group: "Reference scripts",
      key: `ref.${k}`,
      label: SCRIPT_LABELS[k] ?? k,
      value: `${r.txHash}#${r.outputIndex}`,
    });
  }
  return rows;
}

/** The deployment's guardian multisig (native script `gNs`), or null without a record. */
export function guardianMultisig(d: DeploymentRecord | null = deployment): { hash: string; threshold: number; size: number } | null {
  if (!d?.hashes.gNs) return null;
  return { hash: d.hashes.gNs, threshold: d.params.guardian.threshold, size: d.params.guardian.keys.length };
}

/** True once a deployment record is available. */
export function isDeployed(d: DeploymentRecord | null = deployment): d is DeploymentRecord {
  return d !== null;
}

/** Concatenated policy id + asset name of the tUSD collateral, or null. */
export function collateralUnit(d: DeploymentRecord | null = deployment): string | null {
  return d?.tusdUnit ?? null;
}

/** Most tUSD (base units) one faucet transaction may mint. */
export function faucetMax(d: DeploymentRecord | null = deployment): bigint {
  try {
    if (d) return BigInt(d.params.tusdMaxPerTx);
  } catch {
    // fall through to the demo limit
  }
  return 1_000_000_000n;
}
