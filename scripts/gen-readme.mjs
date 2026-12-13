// Regenerates the generated blocks of README.md and the docs/ pages. Each block
// is filled in whichever of these files contains its markers:
//   deployments:begin/end          the preprod deployment, from deployments/preprod.json (README.md only)
//   extensions:begin/end           the attestor, DAO, dispute, when_verdict, derived, event and combo scripts, from their records
//   staged:begin/end               the staged demo markets, from deployments/preprod.stage.json
//   dao:begin/end                  the DAO that resolves DAO markets, from deployments/preprod.dao.json
//   attestor:begin/end             the attestor group, from deployments/preprod.attestor.json
//   dispute:begin/end              the open-disputes guardian, from deployments/preprod.dispute.json, and the
//                                  staged disputes, from deployments/preprod.dispute-demo.json
//   dispute-status:begin/end       one line: what of open disputes is on preprod
//   when-verdict:begin/end         grants gated on a market's result, from deployments/preprod.when-verdict.json
//   when-verdict-status:begin/end  one line: what of results as credentials is on preprod
//   derived:begin/end              markets resolved by other markets, from deployments/preprod.derived.json
//   derived-status:begin/end       one line: what of derived markets is on preprod
//   events-status:begin/end        one line: what of range events is on preprod, from deployments/preprod.events.json
//   combo-status:begin/end         one line: what of combo tickets is on preprod, from deployments/preprod.combo.json
//   budget:begin/end               transaction sizes and execution units, from reports/budget.json
// The test counts written in README.md and docs/tests.md (validator tests in
// all and per validator, test modules, end-to-end rejections) are set from
// reports/attacks/ the same way, so they cannot drift from the report CI checks.
// `node scripts/gen-readme.mjs --check` fails if any of these files is out of date.
import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";

const root = new URL("..", import.meta.url).pathname;
const readmePath = "README.md";
/** Every file that may hold generated blocks, relative to the repository root. */
const targets = [readmePath, "docs/preprod-evidence.md", "docs/budgets.md", "docs/tests.md"];
const recordPath = root + "deployments/preprod.json";
const stagePath = root + "deployments/preprod.stage.json";
const daoPath = root + "deployments/preprod.dao.json";
const attestorPath = root + "deployments/preprod.attestor.json";
const disputePath = root + "deployments/preprod.dispute.json";
const whenVerdictPath = root + "deployments/preprod.when-verdict.json";
const disputeDemoPath = root + "deployments/preprod.dispute-demo.json";
const derivedPath = root + "deployments/preprod.derived.json";
const eventsPath = root + "deployments/preprod.events.json";
const comboPath = root + "deployments/preprod.combo.json";
const budgetPath = root + "reports/budget.json";
const attacksDir = root + "reports/attacks/";

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

const tx = (h) => `[\`${h.slice(0, 10)}…\`](https://preprod.cardanoscan.io/transaction/${h})`;
// Cardanoscan shows a stake address under /stakekey/, a payment address under /address/.
const addr = (a) => `[\`${a}\`](https://preprod.cardanoscan.io/${a.startsWith("stake") ? "stakekey" : "address"}/${a})`;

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

/** Lovelace (a decimal string) as tADA, exactly: every amount this prints is from a preprod record. */
function ada(lovelace) {
  const n = BigInt(lovelace);
  const whole = n / 1_000_000n;
  const frac = (n % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${whole.toLocaleString("en-US")}${frac ? "." + frac : ""} tADA`;
}

/** The open-disputes guardian: its script, bond and the transactions that made it the guardian of new markets. */
function dispute(d, record) {
  const rows = [];
  rows.push("| Item | Value |", "|---|---|");
  rows.push(`| \`dispute\` script hash (guardian credential and bond token policy) | \`${d.hash}\` |`);
  rows.push(`| Bond address | ${addr(d.address)} |`);
  if (d.rewardAddress) rows.push(`| Reward address (withdraw-0) | ${addr(d.rewardAddress)} |`);
  const gNs = record?.hashes?.gNs;
  const arbiter = d.arbiter.kind === "script" && d.arbiter.hash === gNs
    ? `the guardian native script \`G_ns\` (\`${d.arbiter.hash}\`)`
    : `${d.arbiter.kind} \`${d.arbiter.hash}\``;
  rows.push(`| Arbiter | ${arbiter} |`);
  rows.push(`| Bond | ${ada(d.bond)} |`);
  const steps = [
    ["register", "Credential registration"],
    ["propose", "The committee proposes it as the guardian of new markets"],
    ["apply", "The committee applies it"],
  ];
  for (const [k, label] of steps) if (isTx(d.txs?.[k])) rows.push(`| ${label} | ${tx(d.txs[k])} |`);
  return rows.join("\n");
}

/** The staged disputes run on preprod: each market's question, what was proposed and decided, and the bond's fate. */
function disputeDemo(dd) {
  const rows = [dd.note, ""];
  rows.push("| Market | Question | Observed | Proposed | Decided | Challenger's bond | Transactions |", "|---|---|---|---|---|---|---|");
  const steps = ["create", "propose", "dispute", "decide", "settle"];
  for (const m of dd.markets) {
    const txs = steps.filter((k) => isTx(m.txs?.[k])).map((k) => link(k, m.txs[k])).join(" · ");
    rows.push(`| ${m.label} \`${m.marketId.slice(0, 10)}…\` | ${m.question} | ${m.observed} | ${m.proposed} | ${m.decided} | ${m.challenger}: ${m.bond} | ${txs} |`);
  }
  return rows.join("\n");
}

/** The scripts beyond the core deployment: the attestor group's credential, the DAO's validators, the dispute guardian, each when_verdict instance, each derived instance, the event script and the combo instance. */
function extensions({ attestor: a, dao: d, dispute: dp, whenVerdict: wv, derived: dv, events: ev, combo: cb }) {
  const rows = [];
  rows.push("| Script | Hash / policy id | Address |", "|---|---|---|");
  if (a) rows.push(`| \`bls_attestor\` (L3: the ${a.threshold}-of-${a.size} attestor group's credential, withdraw-0) | \`${a.hash}\` | ${addr(a.rewardAddress)} |`);
  if (d) {
    rows.push(`| ContractsLibrary DAO \`proposal\` (L2: polls; every DAO market's effects are bound to it) | \`${d.hashes.proposal}\` | ${addr(d.addresses.proposal)} |`);
    rows.push(`| ContractsLibrary DAO \`stake\` | \`${d.hashes.stake}\` | ${addr(d.addresses.stake)} |`);
    rows.push(`| ContractsLibrary DAO \`vote\` | \`${d.hashes.vote}\` | ${addr(d.addresses.vote)} |`);
    rows.push(`| ContractsLibrary DAO Settings (governed by \`A_ns\`) | \`${d.hashes.settings}\` | ${addr(d.addresses.settings)} |`);
  }
  if (dp && isTx(dp.txs?.register)) rows.push(`| \`dispute\` (open disputes: guardian credential and bond token policy; the bond address) | \`${dp.hash}\` | ${addr(dp.address)} |`);
  for (const g of wv?.grants ?? []) {
    if (!isTx(g.txs?.register)) continue;
    rows.push(`| \`when_verdict\` instance (market \`${g.marketId.slice(0, 10)}…\`, ${g.side}; withdraw-0) | \`${g.hash}\` | ${addr(g.rewardAddress)} |`);
  }
  // One row per instance: markets with the same formula share it.
  const instances = new Map();
  for (const m of dv?.markets ?? []) if (isTx(m.txs?.create)) instances.set(m.hash, [...(instances.get(m.hash) ?? []), m]);
  for (const [hash, ms] of instances) {
    const which = ms.map((m) => `\`${m.marketId.slice(0, 10)}…\``).join(", ");
    rows.push(`| \`derived\` instance (${formulaName(ms[0].formula)}; resolves ${which}; withdraw-0) | \`${hash}\` | ${addr(ms[0].rewardAddress)} |`);
  }
  // Publishing the reference script is optional: an event created without it puts the script on preprod too.
  if (ev && (isTx(ev.txs?.ref) || (ev.events ?? []).some((e) => isTx(e.tx)))) {
    rows.push(`| \`event\` (range events: event vaults, beacon and position policy) | \`${ev.hash}\` | ${addr(ev.address)} |`);
  }
  if (cb) rows.push(`| \`combo\` (combo tickets: quotes and tickets sit at its address; settle window ${span(cb.settleWindow)}) | \`${cb.hash}\` | ${addr(cb.address)} |`);
  return rows.join("\n");
}

/** "a combo of 2 legs", "a conditional". */
function formulaName(f) {
  return f.kind === "allOf" ? `a combo of ${f.legs.length} leg${f.legs.length === 1 ? "" : "s"}` : "a conditional";
}

/** "yes `a1b2c3d4e5…`" for each leg, the way the formula reads. */
function formulaText(f) {
  const id = (m) => `\`${m.slice(0, 10)}…\``;
  if (f.kind === "allOf") return f.legs.map((l) => `${id(l.marketId)} ${l.side}`).join(" and ");
  return `if ${id(f.condition.marketId)} ${f.condition.side}, as ${id(f.market)}; otherwise Void`;
}

/** One line for the README: what of derived markets is on preprod, as recorded. */
function derivedStatus(dv) {
  const ms = (dv?.markets ?? []).filter((m) => isTx(m.txs?.create));
  if (ms.length === 0) return "Built and tested; not yet on preprod.";
  const proposed = ms.filter((m) => isTx(m.txs?.propose)).length;
  return `Built and tested. On preprod: ${ms.length} derived market${ms.length === 1 ? "" : "s"}, ${proposed} proposed from ${proposed === 1 ? "its" : "their"} legs ([transactions](docs/preprod-evidence.md#resolution-by-other-markets)).`;
}

/** Each recorded derived market: its formula, its instance and its transactions. */
function derived(dv) {
  const rows = ["| Market | Formula | `derived` instance | Transactions |", "|---|---|---|---|"];
  for (const m of dv.markets ?? []) {
    const txs = [["create", "create"], ["propose", "propose"]]
      .filter(([k]) => isTx(m.txs?.[k]))
      .map(([k, l]) => link(l, m.txs[k]))
      .join(" · ");
    rows.push(`| \`${m.marketId.slice(0, 10)}…\` | ${formulaText(m.formula)} | \`${m.hash.slice(0, 10)}…\` | ${txs} |`);
  }
  return rows.join("\n");
}

/** A duration in ms as days, hours or minutes. */
function span(ms) {
  const [n, unit] = ms % 86_400_000 === 0 ? [ms / 86_400_000, "day"] : ms % 3_600_000 === 0 ? [ms / 3_600_000, "hour"] : [Math.round(ms / 60_000), "minute"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** One line for the README: what of combo tickets is on preprod, as recorded. */
function comboStatus(cb) {
  if (!cb) return "Built and tested on the TxEmulator; not on preprod yet.";
  const ref = cb.ref ? `, and its script is published as a reference script (${tx(cb.ref.txHash)})` : "";
  return `Built and tested. On preprod the combo instance \`${cb.hash.slice(0, 10)}…\` is recorded with a settle window of ${span(cb.settleWindow)}; quotes and tickets sit at ${addr(cb.address)}${ref}.`;
}

/** One line for the README: what of open disputes is on preprod, as recorded. */
function disputeStatus(d) {
  const link = "[record](docs/preprod-evidence.md#open-disputes)";
  if (!d || !isTx(d.txs?.register)) return "Built and tested; not yet deployed on preprod.";
  if (isTx(d.txs?.apply)) {
    const demo = disputeDemoRecord?.markets ?? [];
    const returned = demo.filter((m) => m.bond.startsWith("returned")).length;
    const forfeited = demo.filter((m) => m.bond.startsWith("forfeited")).length;
    const live = demo.length
      ? ` Staged disputes ran there end to end: ${returned} overturned, with the bond returned, and ${forfeited} confirmed, with the bond donated to the Cardano treasury.`
      : "";
    return `Built and tested. On preprod the committee has made \`dispute\` the guardian of new markets, with a ${ada(d.bond)} bond (${link}); markets created before keep the guardian they were created with.${live}`;
  }
  if (isTx(d.txs?.propose)) return `Built and tested. On preprod its credential is registered and the committee has proposed it as the guardian of new markets, not yet applied (${link}).`;
  return `Built and tested. On preprod its credential is registered (${link}); the committee has not yet made it the guardian of any market.`;
}

/** Market ids to the staged labels (M-FINAL, …), for readable rows. */
function stagedLabels() {
  if (!existsSync(stagePath)) return new Map();
  return new Map(readJson(stagePath).markets.filter((m) => m.marketId).map((m) => [m.marketId, m.label]));
}

const fate = (g) => (isTx(g.txs?.claim) ? "claimed" : isTx(g.txs?.recover) ? "recovered by the locker" : "locked");

/** One line for the README: what of results as credentials is on preprod, as recorded. */
function whenVerdictStatus(wv) {
  const grants = (wv?.grants ?? []).filter((g) => isTx(g.txs?.lock));
  if (grants.length === 0) return "Built and tested; not yet on preprod.";
  const labels = stagedLabels();
  const each = grants.map((g) => {
    const m = labels.get(g.marketId) ?? `\`${g.marketId.slice(0, 10)}…\``;
    const end = isTx(g.txs?.claim) ? `, claimed after ${m} resolved ${g.side}` : isTx(g.txs?.recover) ? ", recovered by the locker" : ", still locked";
    return `a ${ada(g.lovelace)} ContractsLibrary linear vesting grant to \`when_verdict(${labels.get(g.marketId) ?? g.marketId.slice(0, 10) + "…"}, ${g.side}, …)\`${end}`;
  });
  return `Built and tested. On preprod: ${each.join("; ")} ([transactions](docs/preprod-evidence.md#results-as-credentials)).`;
}

/** One line for the README: what of range events is on preprod, as recorded. */
function eventsStatus(ev) {
  if (!ev) return "Built and tested; not yet deployed on preprod.";
  const ref = isTx(ev.txs?.ref);
  const n = (ev.events ?? []).filter((e) => isTx(e.tx)).length;
  if (n === 0) return ref ? "Built and tested. On preprod its reference script is published; no event has been created yet." : "Built and tested; not yet deployed on preprod.";
  return `Built and tested. On preprod ${n === 1 ? "1 event has" : `${n} events have`} been created${ref ? ", and its reference script is published" : ""}.`;
}

const minute = (ms) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");

/** Each recorded grant whose beneficiary is a when_verdict credential, with its transactions. */
function whenVerdict(wv) {
  const labels = stagedLabels();
  const rows = [];
  rows.push("| Market | Side | Holder (`then`) | Grant | Vesting (UTC) | `when_verdict` instance | Transactions |", "|---|---|---|---|---|---|---|");
  for (const g of wv.grants ?? []) {
    const label = labels.get(g.marketId);
    const market = `${label ? `**${label}** ` : ""}\`${g.marketId.slice(0, 10)}…\``;
    const holder = `${g.then.kind} \`${g.then.hash.slice(0, 10)}…\``;
    const vesting = `${minute(g.startTime)} to ${minute(g.endTime)}; the locker may recover after ${minute(g.recoveryTime)}`;
    const txs = [["register", "register"], ["lock", "lock"], ["claim", "claim"], ["recover", "recover"]]
      .filter(([k]) => isTx(g.txs?.[k]))
      .map(([k, l]) => link(l, g.txs[k]))
      .join(" · ");
    rows.push(`| ${market} | ${g.side} | ${holder} | ${ada(g.lovelace)}, ${fate(g)} | ${vesting} | \`${g.hash.slice(0, 10)}…\` | ${txs} |`);
  }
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

const WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];

/** The validator each Aiken test module is named after in docs/tests.md, where the two differ. */
const MODULE_NAMES = { settings: "verdict_settings" };

/**
 * The counts the prose states, from the attack report: each rule rewrites the
 * number in front of its phrase. Every rule must match somewhere, so a phrase
 * reworded without its rule is an error, as missing markers are.
 */
function countRules() {
  const aiken = readJson(attacksDir + "aiken.json");
  const modules = aiken.modules.map((m) => {
    const base = m.module.replace(/^tests\//, "").replace(/_test$/, "");
    return { name: MODULE_NAMES[base] ?? base, n: m.tests.length };
  });
  const total = modules.reduce((a, m) => a + m.n, 0);
  const rejections = readdirSync(attacksDir)
    .filter((f) => f.endsWith(".json") && f !== "aiken.json")
    .reduce((a, f) => a + readJson(attacksDir + f).cases.reduce((k, c) => k + c.rejections.length, 0), 0);
  const of = (name) => {
    const m = modules.find((x) => x.name === name);
    if (!m) throw new Error(`reports/attacks/aiken.json has no test module for ${name}`);
    return m.n;
  };
  const set = (what, re, n) => ({ what, re, to: (_, rest) => `${n}${rest}` });
  return [
    {
      what: "the validator tests and their modules",
      re: /\b\d+( paired Aiken validator tests in )\w+( modules)/g,
      to: (_, a, b) => `${total}${a}${WORDS[modules.length] ?? modules.length}${b}`,
    },
    set("the validator tests", /\b\d+( paired tests, listed in )/g, total),
    set("the validator tests from aiken check", /\b\d+( validator tests from `aiken check`)/g, total),
    set("the end-to-end rejections", /\b\d+( transactions the end-to-end suites expect to fail)/g, rejections),
    set("the dispute tests", /\b\d+( Aiken tests and \d+ scenarios on the TxEmulator \(\[`dispute\.test\.ts`\])/g, of("dispute")),
    set("the when_verdict tests", /\b\d+( Aiken tests and \d+ scenarios on the TxEmulator \(\[`when-verdict\.test\.ts`\])/g, of("when_verdict")),
    set("the event tests", /\b\d+( Aiken tests and \d+ scenarios on the TxEmulator \(\[`event\.test\.ts`\])/g, of("event")),
    set("the combo tests", /\b\d+( Aiken tests and \d+ properties of the settlement rule)/g, of("combo")),
    ...modules.map((m) => set(`the tests of ${m.name}`, new RegExp(`\\b\\d+( for \`${m.name}\`)`, "g"), m.n)),
  ];
}

/** Replace the block between `<!-- name:begin -->` and `<!-- name:end -->`, if present. */
function fill(text, name, body) {
  const begin = `<!-- ${name}:begin -->`;
  const end = `<!-- ${name}:end -->`;
  const i = text.indexOf(begin);
  const j = text.indexOf(end);
  if (i < 0 || j < i) return { text, found: false };
  return { text: text.slice(0, i + begin.length) + "\n" + body + "\n" + text.slice(j), found: true };
}

const record = existsSync(recordPath) ? readJson(recordPath) : null;
const daoRecord = existsSync(daoPath) ? readJson(daoPath) : null;
const attestorRecord = existsSync(attestorPath) ? readJson(attestorPath) : null;
const disputeRecord = existsSync(disputePath) ? readJson(disputePath) : null;
const whenVerdictRecord = existsSync(whenVerdictPath) ? readJson(whenVerdictPath) : null;
const disputeDemoRecord = existsSync(disputeDemoPath) ? readJson(disputeDemoPath) : null;
const derivedRecord = existsSync(derivedPath) ? readJson(derivedPath) : null;
const eventsRecord = existsSync(eventsPath) ? readJson(eventsPath) : null;
const comboRecord = existsSync(comboPath) ? readJson(comboPath) : null;

/** Each block's body. A block is filled wherever its markers are; each must appear in at least one file. */
const blocks = {
  deployments: () => (record ? table(record) : "_Not deployed yet._"),
  extensions: () =>
    attestorRecord || daoRecord || disputeRecord || whenVerdictRecord || derivedRecord || eventsRecord || comboRecord
      ? extensions({ attestor: attestorRecord, dao: daoRecord, dispute: disputeRecord, whenVerdict: whenVerdictRecord, derived: derivedRecord, events: eventsRecord, combo: comboRecord })
      : "_None deployed yet._",
  staged: () => (existsSync(stagePath) ? staged(readJson(stagePath)) : "_Not staged yet._"),
  dao: () => (daoRecord ? dao(daoRecord) : "_No DAO deployed yet._"),
  attestor: () => (attestorRecord ? attestor(attestorRecord) : "_No attestor group deployed yet._"),
  dispute: () =>
    disputeRecord
      ? dispute(disputeRecord, record) + (disputeDemoRecord?.markets?.length ? "\n\n" + disputeDemo(disputeDemoRecord) : "")
      : "_Not deployed on preprod yet._",
  "dispute-status": () => disputeStatus(disputeRecord),
  "when-verdict": () => (whenVerdictRecord?.grants?.length ? whenVerdict(whenVerdictRecord) : "_Not on preprod yet._"),
  "when-verdict-status": () => whenVerdictStatus(whenVerdictRecord),
  derived: () => (derivedRecord?.markets?.length ? derived(derivedRecord) : "_Not on preprod yet._"),
  "derived-status": () => derivedStatus(derivedRecord),
  "events-status": () => eventsStatus(eventsRecord),
  "combo-status": () => comboStatus(comboRecord),
  budget: () => (existsSync(budgetPath) ? budget(readJson(budgetPath)) : "_Run `just budget` to measure._"),
};

const files = targets.filter((f) => existsSync(root + f));
const seen = new Set();
const rules = countRules();
const counted = new Set();
const results = files.map((file) => {
  const before = readFileSync(root + file, "utf8");
  let text = before;
  for (const [name, body] of Object.entries(blocks)) {
    const r = fill(text, name, body());
    text = r.text;
    if (r.found) seen.add(name);
    else if (name === "deployments" && file === readmePath) throw new Error("README.md is missing the deployments markers");
  }
  for (const r of rules) {
    if (r.re.test(text)) counted.add(r.what);
    r.re.lastIndex = 0;
    text = text.replace(r.re, r.to);
  }
  return { file, before, text };
});
const missing = Object.keys(blocks).filter((name) => !seen.has(name));
if (missing.length > 0) throw new Error(`No file has the markers of: ${missing.join(", ")} (looked in ${files.join(", ")})`);
const uncounted = rules.filter((r) => !counted.has(r.what)).map((r) => r.what);
if (uncounted.length > 0) throw new Error(`No file states the count of: ${uncounted.join("; ")} (looked in ${files.join(", ")})`);

if (process.argv.includes("--check")) {
  const stale = results.filter((r) => r.text !== r.before).map((r) => r.file);
  if (stale.length > 0) {
    console.error(`Generated tables are out of date in ${stale.join(", ")}: run \`node scripts/gen-readme.mjs\``);
    process.exit(1);
  }
  console.log(`Generated tables match deployments/ and reports/ in ${files.join(", ")}`);
} else {
  for (const r of results) if (r.text !== r.before) writeFileSync(root + r.file, r.text);
  console.log(`Generated tables updated in ${files.join(", ")}`);
}
