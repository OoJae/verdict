// Deployed script hashes and reference-script locations. The JSON file is
// filled in from the off-chain deploy output; empty strings mean "not
// deployed yet" and the UI shows them as such.

import raw from "./deployments.json";

export type Deployments = typeof raw;

export const deployments: Deployments = raw;

export interface HashRow {
  group: string;
  key: string;
  label: string;
  value: string;
}

const SCRIPT_LABELS: Record<string, string> = {
  outcome: "Outcome (market registry and beacon)",
  pool: "Pool (vault, YES/NO policy, accountant)",
  verdict_settings: "Market settings (S_M)",
  committee: "Committee (M-of-N credential)",
  test_usd: "tUSD test collateral",
  reference_vault: "Reference script vault",
  order: "Order book (L1 venue)",
};

const NATIVE_LABELS: Record<string, string> = {
  guardian: "Guardian native multisig",
  settings_admin: "Committee settings admin",
};

const SETTINGS_LABELS: Record<string, string> = {
  committee_settings_policy: "Committee settings policy (S_C)",
  market_settings_policy: "Market settings policy (S_M)",
  token_name: "Settings token name",
};

export function hashRows(d: Deployments = deployments): HashRow[] {
  const rows: HashRow[] = [];
  for (const [k, v] of Object.entries(d.scripts)) {
    rows.push({ group: "Validators", key: k, label: SCRIPT_LABELS[k] ?? k, value: v });
  }
  for (const [k, v] of Object.entries(d.nativeScripts)) {
    rows.push({ group: "Native scripts", key: k, label: NATIVE_LABELS[k] ?? k, value: v });
  }
  for (const [k, v] of Object.entries(d.settings)) {
    rows.push({ group: "Settings", key: k, label: SETTINGS_LABELS[k] ?? k, value: v });
  }
  rows.push({ group: "Collateral", key: "collateral.policy", label: "tUSD policy", value: d.collateral.policy });
  rows.push({ group: "Collateral", key: "collateral.name", label: "tUSD asset name", value: d.collateral.name });
  for (const [k, v] of Object.entries(d.referenceScripts)) {
    rows.push({ group: "Reference scripts", key: `ref.${k}`, label: `${SCRIPT_LABELS[k] ?? k}`, value: v });
  }
  return rows;
}

/** True once the core validators have hashes. */
export function isDeployed(d: Deployments = deployments): boolean {
  return Boolean(d.scripts.outcome && d.scripts.pool);
}

/** Concatenated policy id + asset name of the tUSD collateral, or null. */
export function collateralUnit(d: Deployments = deployments): string | null {
  return d.collateral.policy ? d.collateral.policy + d.collateral.name : null;
}
