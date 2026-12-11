// Regenerates the generated blocks of README.md:
//   deployments:begin/end  the preprod deployment, from deployments/preprod.json
//   staged:begin/end       the staged demo markets, from deployments/preprod.stage.json
//   dao:begin/end          the DAO that resolves DAO markets, from deployments/preprod.dao.json
//   attestor:begin/end     the attestor group, from deployments/preprod.attestor.json
//   budget:begin/end       transaction sizes and execution units, from reports/budget.json
// `node scripts/gen-readme.mjs --check` fails if the README is out of date.
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const root = new URL("..", import.meta.url).pathname;
const readmePath = root + "README.md";
const recordPath = root + "deployments/preprod.json";
const stagePath = root + "deployments/preprod.stage.json";
const daoPath = root + "deployments/preprod.dao.json";
const attestorPath = root + "deployments/preprod.attestor.json";
const budgetPath = root + "reports/budget.json";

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
  if (d.hashes.order) {
    const a = d.addresses?.order ? addr(d.addresses.order) : "—";
    rows.push(`| \`order\` (L1 venue: limit orders) | \`${d.hashes.order}\` | ${a} |`);
  }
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

const PHASE = {
  final: "Final: the proposal stood",
  void: "Void: vetoed, never decided",
  arbitrated: "Decided by the guardian",
  timeout: "Timed out: ½ per token",
  swept: "Swept and retired",
  open: "Trading (24 h challenge window)",
  closed: "Trading closed (24 h challenge window)",
};

const STEPS = [
  ["create", "create"],
  ["propose", "propose"],
  ["veto", "veto"],
  ["arbitrate", "decide"],
  ["redeem:bob", "redeem"],
  ["sweep:1", "sweep"],
  ["retire", "retire"],
  ["sweep:2", "sweep rest"],
];

const isTx = (h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h);
const link = (label, h) => `[${label}](https://preprod.cardanoscan.io/transaction/${h})`;

function staged(st) {
  const rows = [];
  rows.push("| Market | Phase | Question | Observed (Kraken / Coinbase) | Resolution | Transactions |");
  rows.push("|---|---|---|---|---|---|");
  for (const m of st.markets) {
    if (!m.marketId) continue;
    const obs = m.observation
      ? `${m.observation.kraken ?? "none"} / ${m.observation.coinbase ?? "none"} → ${m.observation.outcome}`
      : "—";
    const res = [
      m.proposed ? `proposed ${m.proposed}` : "",
      m.decided ? `decided ${m.decided}` : "",
    ].filter(Boolean).join(", ") || "—";
    const txs = STEPS.filter(([k]) => isTx(m.txs?.[k])).map(([k, label]) => link(label, m.txs[k])).join(" · ");
    const id = `\`${m.marketId.slice(0, 10)}…\``;
    rows.push(`| **${m.label}** ${id} | ${PHASE[m.target] ?? m.target} | ${m.question?.title ?? "—"} | ${obs} | ${res} | ${txs} |`);
  }
  const gov = Object.entries(st.governance ?? {}).filter(([, h]) => isTx(h));
  const paused = ["paused:burn", "paused:redeem"].filter((k) => isTx(st.txs?.[k]));
  if (gov.length || paused.length) {
    rows.push("");
    rows.push("| Governance and exits while paused | Transaction |", "|---|---|");
    const names = {
      "long-cw:propose": "Committee proposes a 24 h challenge window",
      "long-cw:apply": "Committee applies it after the delay",
      "pause:propose": "Committee proposes pausing S_M (15 min window restored)",
      "pause:apply": "Committee applies the pause",
      "unpause:propose": "Committee proposes unpausing",
      "unpause:apply": "Committee applies the unpause",
    };
    for (const [k, h] of gov) rows.push(`| ${names[k] ?? k} | ${link(h.slice(0, 10) + "…", h)} |`);
    if (isTx(st.txs?.["paused:burn"])) rows.push(`| Burn of a complete set while S_M is paused | ${link(st.txs["paused:burn"].slice(0, 10) + "…", st.txs["paused:burn"])} |`);
    if (isTx(st.txs?.["paused:redeem"])) rows.push(`| Redemption while S_M is paused | ${link(st.txs["paused:redeem"].slice(0, 10) + "…", st.txs["paused:redeem"])} |`);
  }
  return rows.join("\n");
}

function dao(d) {
  const min = (ms) => `${ms / 60_000} min`;
  const t = d.rules.thresholds;
  const rows = [];
  rows.push("| DAO script (ContractsLibrary, from `@contracts-library/meshjs`) | Hash / policy id | Address |", "|---|---|---|");
  rows.push(`| Settings (thresholds and phase lengths; governed by \`A_ns\`) | \`${d.hashes.settings}\` | ${addr(d.addresses.settings)} |`);
  rows.push(`| \`stake\` (stake positions) | \`${d.hashes.stake}\` | ${addr(d.addresses.stake)} |`);
  rows.push(`| \`proposal\` (polls; every market's effects are bound to this hash) | \`${d.hashes.proposal}\` | ${addr(d.addresses.proposal)} |`);
  rows.push(`| \`vote\` (ballots) | \`${d.hashes.vote}\` | ${addr(d.addresses.vote)} |`);
  rows.push("");
  rows.push("| Item | Value |", "|---|---|");
  rows.push(`| Stake token (VGOV, minted by the deployer's key) | \`${d.stakeUnit}\` |`);
  rows.push(`| DAO Settings NFT | \`${d.settingsNftUnit}\` |`);
  rows.push(`| Thresholds (VGOV) | create ${t.create}, accept ${t.accept}, vote ${t.vote}; a winner needs at least ${t.execute} |`);
  rows.push(`| Phase lengths | draft ${min(d.rules.timings.draftLength)}, voting ${min(d.rules.timings.votingLength)}, tally ${min(d.rules.timings.tallyLength)} |`);
  if (isTx(d.txs?.launch)) rows.push(`| Settings launch | ${tx(d.txs.launch)} |`);
  return rows.join("\n");
}

function attestor(a) {
  const rows = [];
  rows.push("| Item | Value |", "|---|---|");
  rows.push(`| \`bls_attestor\` credential (withdraw-0) | \`${a.hash}\` |`);
  rows.push(`| Reward address | ${addr(a.rewardAddress)} |`);
  rows.push(`| Group | ${a.threshold} of ${a.size} attestors |`);
  rows.push(`| Network tag (in every signed message) | \`${a.networkTag}\` |`);
  rows.push(`| Group key (96-byte compressed G2) | \`${a.groupKey}\` |`);
  a.shareKeys.forEach((k, i) => rows.push(`| Attestor ${i + 1} public key | \`${k.slice(0, 16)}…\` |`));
  if (isTx(a.txs?.register)) rows.push(`| Credential registration | ${tx(a.txs.register)} |`);
  return rows.join("\n");
}

const pct = (x, of) => `${((100 * x) / of).toFixed(1)}%`;
const thousands = (n) => n.toLocaleString("en-US");

/** Size, CPU, memory and fee of each measured transaction, against the per-transaction limits. */
function budget(b) {
  const L = b.limits;
  const rows = [];
  rows.push(
    `| Transaction | Size (of ${thousands(L.size)} B) | CPU steps (of ${L.steps / 1e9}B) | Memory (of ${L.mem / 1e6}M) | Fee |`,
    "|---|---|---|---|---|",
  );
  let group = null;
  for (const r of b.rows) {
    if (r.group !== group) {
      group = r.group;
      rows.push(`| **${group}** | | | | |`);
    }
    rows.push(
      `| ${r.name} | ${thousands(r.size)} (${pct(r.size, L.size)}) | ${pct(r.steps, L.steps)} | ${pct(r.mem, L.mem)} | ${(r.fee / 1e6).toFixed(3)} ADA |`,
    );
  }
  return rows.join("\n");
}

/** Replace the block between `<!-- name:begin -->` and `<!-- name:end -->`, if present. */
function fill(text, name, body, required) {
  const begin = `<!-- ${name}:begin -->`;
  const end = `<!-- ${name}:end -->`;
  const i = text.indexOf(begin);
  const j = text.indexOf(end);
  if (i < 0 || j < i) {
    if (required) throw new Error(`README.md is missing the ${name} markers`);
    return text;
  }
  return text.slice(0, i + begin.length) + "\n" + body + "\n" + text.slice(j);
}

const readme = readFileSync(readmePath, "utf8");
let next = fill(
  readme,
  "deployments",
  existsSync(recordPath) ? table(JSON.parse(readFileSync(recordPath, "utf8"))) : "_Not deployed yet._",
  true,
);
next = fill(
  next,
  "staged",
  existsSync(stagePath) ? staged(JSON.parse(readFileSync(stagePath, "utf8"))) : "_Not staged yet._",
  false,
);
next = fill(
  next,
  "dao",
  existsSync(daoPath) ? dao(JSON.parse(readFileSync(daoPath, "utf8"))) : "_No DAO deployed yet._",
  false,
);
next = fill(
  next,
  "attestor",
  existsSync(attestorPath) ? attestor(JSON.parse(readFileSync(attestorPath, "utf8"))) : "_No attestor group deployed yet._",
  false,
);
next = fill(
  next,
  "budget",
  existsSync(budgetPath) ? budget(JSON.parse(readFileSync(budgetPath, "utf8"))) : "_Run `just budget` to measure._",
  false,
);
if (process.argv.includes("--check")) {
  if (next !== readme) {
    console.error("README.md generated tables are out of date: run `node scripts/gen-readme.mjs`");
    process.exit(1);
  }
  console.log("README.md generated tables match deployments/");
} else {
  writeFileSync(readmePath, next);
  console.log("README.md generated tables updated");
}
