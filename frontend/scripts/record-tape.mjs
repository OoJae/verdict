// Records a market's trade-tape fixture from preprod, for
// src/data/chain/tape.test.ts: the transaction lists of its beacon, YES and
// NO, and the newest transactions' contents, as the provider answered them.
//
//   node scripts/record-tape.mjs <market id> <label> [koios|blockfrost] [max txs]
//
// Each transaction keeps only what the tape reads: hashes, times, addresses,
// values and inline datums, and the mint. A script UTxO keeps its whole
// value; a wallet UTxO keeps lovelace and the market's own tokens and
// collateral (a wallet may hold hundreds of others), and is dropped when it
// holds none of them.
//
// Koios is the public keyless endpoint (about 10 requests per market; a 429
// is asked again). For
// Blockfrost, set DEMETER_URL (or BLOCKFROST_URL) to a Blockfrost-compatible
// URL with its key; the URL is never written to the fixture. Writes
// src/data/chain/fixtures/tape-<label>-<provider>.json. Reads only.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const [marketId, label, provider = "koios", maxArg = "24"] = process.argv.slice(2);
if (!/^[0-9a-f]{64}$/.test(marketId ?? "") || !/^[a-z0-9-]+$/.test(label ?? "")) {
  console.error("usage: node scripts/record-tape.mjs <market id> <label> [koios|blockfrost] [max txs]");
  process.exit(2);
}
const maxTxs = Number(maxArg);
const record = JSON.parse(readFileSync(join(root, "..", "deployments", "preprod.json"), "utf8"));
const units = {
  beacon: record.hashes.outcome + marketId,
  yes: record.hashes.pool + "01" + marketId.slice(0, 62),
  no: record.hashes.pool + "00" + marketId.slice(0, 62),
};

let requests = 0;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** One request, spaced from the last; a 429 is asked again twice, after 10 and 30 seconds. */
async function http(url, init) {
  for (const wait of [10_000, 30_000, null]) {
    await pause(500);
    requests++;
    const r = await fetch(url, init);
    if (r.status === 404) return null;
    if (r.ok) return r.json();
    if (r.status !== 429 || wait === null) throw new Error(`HTTP ${r.status} (${provider})`);
    await pause(wait);
  }
}

const scriptAddresses = new Set([record.addresses.outcome, record.addresses.pool, record.addresses.order]);
const kept = new Set([...Object.values(units), record.tusdUnit, ...(record.collaterals ?? []).map((c) => c.unit ?? c)]);
const keepUnit = (address, unit) => unit === "lovelace" || scriptAddresses.has(address) || kept.has(unit);
const keepUtxo = (address, units) => scriptAddresses.has(address) || units.some((u) => kept.has(u));

const keptKoios = (o) => keepUtxo(o.payment_addr?.bech32, (o.asset_list ?? []).map((a) => a.policy_id + a.asset_name));
const keptBlockfrost = (o) => keepUtxo(o.address, (o.amount ?? []).map((a) => a.unit));

function trimKoios(row) {
  const utxo = (o) => ({
    payment_addr: { bech32: o.payment_addr?.bech32 },
    tx_hash: o.tx_hash,
    tx_index: o.tx_index,
    value: o.value,
    inline_datum: o.inline_datum?.bytes ? { bytes: o.inline_datum.bytes } : null,
    asset_list: (o.asset_list ?? [])
      .filter((a) => keepUnit(o.payment_addr?.bech32, a.policy_id + a.asset_name))
      .map((a) => ({ policy_id: a.policy_id, asset_name: a.asset_name, quantity: a.quantity })),
  });
  return {
    tx_hash: row.tx_hash,
    tx_timestamp: row.tx_timestamp,
    inputs: (row.inputs ?? []).filter(keptKoios).map(utxo),
    outputs: (row.outputs ?? []).filter(keptKoios).map(utxo),
    assets_minted: (row.assets_minted ?? []).map((a) => ({ policy_id: a.policy_id, asset_name: a.asset_name, quantity: a.quantity })),
  };
}

function trimBlockfrost(json) {
  const utxo = (o) => ({
    address: o.address,
    amount: (o.amount ?? []).filter((a) => keepUnit(o.address, a.unit)),
    ...(o.tx_hash ? { tx_hash: o.tx_hash } : {}),
    output_index: o.output_index,
    inline_datum: o.inline_datum ?? null,
    collateral: o.collateral === true,
    ...(o.reference !== undefined ? { reference: o.reference === true } : {}),
  });
  return { hash: json.hash, inputs: (json.inputs ?? []).filter(keptBlockfrost).map(utxo), outputs: (json.outputs ?? []).filter(keptBlockfrost).map(utxo) };
}

const lists = {};
const txs = {};
if (provider === "koios") {
  const base = "https://preprod.koios.rest/api/v1";
  for (const [name, unit] of Object.entries(units)) {
    const q = `_asset_policy=${unit.slice(0, 56)}&_asset_name=${unit.slice(56)}&_history=true&order=block_height.desc`;
    lists[name] = ((await http(`${base}/asset_txs?${q}`)) ?? []).map((r) => ({ tx_hash: r.tx_hash, block_time: r.block_time }));
  }
  const hashes = newest(lists, (r) => r.block_time);
  for (let i = 0; i < hashes.length; i += 10) {
    const body = { _tx_hashes: hashes.slice(i, i + 10), _inputs: true, _metadata: false, _assets: true, _withdrawals: false, _certs: false, _scripts: true, _bytecode: true };
    const rows = await http(`${base}/tx_info`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    for (const row of rows ?? []) txs[row.tx_hash] = trimKoios(row);
  }
} else if (provider === "blockfrost") {
  const raw = (process.env.DEMETER_URL ?? process.env.BLOCKFROST_URL ?? "").trim();
  if (!raw) throw new Error("Set DEMETER_URL or BLOCKFROST_URL");
  const u = new URL(raw);
  const base = `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "") || "/api/v0"}`;
  for (const [name, unit] of Object.entries(units)) {
    lists[name] = [];
    for (let page = 1; page <= 5; page++) {
      const rows = (await http(`${base}/assets/${unit}/transactions?count=100&order=desc&page=${page}`)) ?? [];
      lists[name].push(...rows.map((r) => ({ tx_hash: r.tx_hash, block_time: r.block_time })));
      if (rows.length < 100) break;
    }
  }
  for (const h of newest(lists, (r) => r.block_time)) txs[h] = trimBlockfrost(await http(`${base}/txs/${h}/utxos`));
} else {
  throw new Error(`Unknown provider ${provider}`);
}

function newest(byUnit, time) {
  const all = new Map();
  for (const rows of Object.values(byUnit)) for (const r of rows) all.set(r.tx_hash, time(r));
  return [...all].sort((a, b) => b[1] - a[1]).slice(0, maxTxs).map(([h]) => h);
}

const out = join(root, "src", "data", "chain", "fixtures", `tape-${label}-${provider}.json`);
writeFileSync(
  out,
  `${JSON.stringify({ network: "preprod", provider, marketId, units, recordedAt: new Date().toISOString(), lists, txs })}\n`,
);
console.log(`record-tape: ${out} (${Object.keys(txs).length} transactions, ${requests} requests)`);
