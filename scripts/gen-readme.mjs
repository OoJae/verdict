// Regenerates the preprod deployment table in README.md from
// deployments/preprod.json (between the deployments:begin/end markers).
// `node scripts/gen-readme.mjs --check` fails if the README is out of date.
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const root = new URL("..", import.meta.url).pathname;
const readmePath = root + "README.md";
const recordPath = root + "deployments/preprod.json";
const begin = "<!-- deployments:begin -->";
const end = "<!-- deployments:end -->";

const tx = (h) => `[\`${h.slice(0, 10)}…\`](https://preprod.cardanoscan.io/transaction/${h})`;
const addr = (a) => `[\`${a}\`](https://preprod.cardanoscan.io/address/${a})`;

function table(d) {
  const rows = [];
  rows.push("| Script | Hash / policy id | Address |", "|---|---|---|");
  rows.push(`| \`outcome\` (market registry, beacon policy) | \`${d.hashes.outcome}\` | ${addr(d.addresses.outcome)} |`);
  rows.push(`| \`pool\` (vault, YES/NO policy, accountant) | \`${d.hashes.pool}\` | ${addr(d.addresses.pool)} |`);
  rows.push(`| \`verdict_settings\` (S_M) | \`${d.hashes.sm}\` | ${addr(d.addresses.sm)} |`);
  rows.push(`| ContractsLibrary Settings (S_C, committee members) | \`${d.hashes.sc}\` | ${addr(d.addresses.sc)} |`);
  rows.push(`| \`committee\` (M-of-N credential) | \`${d.hashes.committee}\` | — |`);
  rows.push(`| \`test_usd\` (tUSD test collateral) | \`${d.hashes.testUsd}\` | — |`);
  rows.push(`| \`reference_vault\` | \`${d.hashes.referenceVault}\` | ${addr(d.addresses.referenceVault)} |`);
  rows.push(`| Guardian native script \`G_ns\` (2-of-3) | \`${d.hashes.gNs}\` | — |`);
  rows.push(`| S_C admin native script \`A_ns\` (2-of-3) | \`${d.hashes.aNs}\` | — |`);
  rows.push("");
  rows.push("| Item | Value |", "|---|---|");
  rows.push(`| Market config NFT (S_M) | \`${d.settingsNfts.sm}\` |`);
  rows.push(`| Committee config NFT (S_C) | \`${d.settingsNfts.sc}\` |`);
  rows.push(`| tUSD unit | \`${d.tusdUnit}\` |`);
  for (const [k, v] of Object.entries(d.rewardAddresses)) rows.push(`| Reward address \`${k}\` (registered) | \`${v}\` |`);
  for (const [k, v] of Object.entries(d.refs)) rows.push(`| Reference script \`${k}\` | ${tx(v.txHash)}#${v.outputIndex} |`);
  rows.push("");
  rows.push("| Deploy step | Transaction |", "|---|---|");
  for (const [k, v] of Object.entries(d.txs)) rows.push(`| ${k} | ${tx(v)} |`);
  return rows.join("\n");
}

const readme = readFileSync(readmePath, "utf8");
const i = readme.indexOf(begin);
const j = readme.indexOf(end);
if (i < 0 || j < i) throw new Error("README.md is missing the deployments markers");
const body = existsSync(recordPath)
  ? table(JSON.parse(readFileSync(recordPath, "utf8")))
  : "_Not deployed yet._";
const next = readme.slice(0, i + begin.length) + "\n" + body + "\n" + readme.slice(j);
if (process.argv.includes("--check")) {
  if (next !== readme) {
    console.error("README.md deployment table is out of date: run `node scripts/gen-readme.mjs`");
    process.exit(1);
  }
  console.log("README.md deployment table matches deployments/preprod.json");
} else {
  writeFileSync(readmePath, next);
  console.log("README.md deployment table updated");
}
