// Writes the snapshot practice mode starts from: deployments/practice/<network>.json,
// read from public Koios without a key (no .env is read, no key is sent).
//
//   npx tsx src/practice-node.ts [--network preprod] [--out <file>] [--markets 12] [--cache <dir>]
//
// It holds what the app needs to act on the live deployment in memory: the
// reference scripts, the settings (S_M, S_C), up to --markets markets with
// their pools, order books and dispute bonds, the protocol parameters of the
// epoch, the registered Verdict stake credentials, the circulating supply of
// positions, and the times and CIP-20 messages of the transactions that
// created or last wrote each market. A market is chosen for its order book
// before all else, then for how recently its trading closes. The output is sorted, so
// the same chain state writes the same file.
//
// It costs about a dozen Koios requests. --cache keeps every answer in a
// directory and answers from it on the next run (for work on this script).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { KoiosProvider, type UTxO } from "@meshsdk/core";

import {
  type DeploymentRecord,
  disputeScripts,
  listBonds,
  listMarkets,
  inMarket,
  listOrders,
  listPools,
  PracticeLedger,
  type PracticeProtocol,
  type PracticeSnapshot,
  PRACTICE_SNAPSHOT_VERSION,
  type PracticeTxNote,
  scriptsFromRecord,
  snapshotGaps,
} from "./verdict/index.js";
import { cip20Lines } from "./verdict/resolution.js";
import { noName, yesName } from "./verdict/scripts.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEPLOYMENTS = resolve(HERE, "../../deployments");

export const KOIOS_URL: Record<string, string> = {
  preprod: "https://preprod.koios.rest/api/v1",
  preview: "https://preview.koios.rest/api/v1",
  mainnet: "https://api.koios.rest/api/v1",
};

/** The Koios requests the snapshot makes. */
export type Koios = {
  get(path: string): Promise<unknown>;
  post(path: string, body: unknown): Promise<unknown>;
};

/** Public Koios, keyless; answers kept in `cache` when given. */
export function koios(base: string, opts: { cache?: string; fetch?: typeof fetch; log?: (s: string) => void } = {}): Koios & { requests(): number } {
  let made = 0;
  const f = opts.fetch ?? fetch;
  const call = async (method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> => {
    const key = createHash("sha256").update(`${method} ${path} ${JSON.stringify(body ?? null)}`).digest("hex").slice(0, 24);
    const file = opts.cache ? join(opts.cache, `${key}.json`) : null;
    if (file && existsSync(file)) return JSON.parse(readFileSync(file, "utf-8"));
    made += 1;
    opts.log?.(`koios ${method} ${path.split("?")[0]}`);
    const res = await f(`${base}/${path}`, {
      method,
      headers: { accept: "application/json", ...(body !== undefined && { "content-type": "application/json" }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (res.status === 429 || /tier limit/i.test(text)) {
      throw new Error("Koios has reached its daily limit for this IP address (about 5,000 requests a day without a token). Try again later.");
    }
    if (!res.ok) throw new Error(`Koios ${method} ${path.split("?")[0]}: HTTP ${res.status}`);
    const data: unknown = JSON.parse(text);
    if (file) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(data));
    }
    return data;
  };
  return { get: (p) => call("GET", p), post: (p, b) => call("POST", p, b), requests: () => made };
}

type KoiosParams = Record<string, unknown>;

/** Koios's epoch_params row as the protocol parameters a practice ledger takes (Blockfrost names). */
export function protocolFromKoios(row: KoiosParams): PracticeProtocol {
  const num = (k: string): number => {
    const v = Number(row[k]);
    if (!Number.isFinite(v)) throw new Error(`epoch_params: ${k} is missing`);
    return v;
  };
  const str = (k: string): string => {
    const v = row[k];
    if (v === null || v === undefined || !/^\d+$/.test(String(v))) throw new Error(`epoch_params: ${k} is missing`);
    return String(v);
  };
  const models = row.cost_models as Record<string, unknown> | null;
  const model = (name: string): number[] => {
    const m = models?.[name];
    if (!Array.isArray(m) || !m.every((x) => Number.isFinite(Number(x)))) throw new Error(`epoch_params: the ${name} cost model is missing`);
    return m.map(Number);
  };
  return {
    min_fee_a: num("min_fee_a"),
    min_fee_b: num("min_fee_b"),
    max_tx_size: num("max_tx_size"),
    max_val_size: str("max_val_size"),
    key_deposit: str("key_deposit"),
    pool_deposit: str("pool_deposit"),
    coins_per_utxo_size: str("coins_per_utxo_size"),
    price_mem: num("price_mem"),
    price_step: num("price_step"),
    max_tx_ex_mem: str("max_tx_ex_mem"),
    max_tx_ex_steps: str("max_tx_ex_steps"),
    max_block_ex_mem: str("max_block_ex_mem"),
    max_block_ex_steps: str("max_block_ex_steps"),
    collateral_percent: num("collateral_percent"),
    max_collateral_inputs: num("max_collateral_inputs"),
    min_fee_ref_script_cost_per_byte: num("min_fee_ref_script_cost_per_byte"),
    protocol_major_ver: num("protocol_major"),
    protocol_minor_ver: num("protocol_minor"),
    cost_models_raw: { PlutusV1: model("PlutusV1"), PlutusV2: model("PlutusV2"), PlutusV3: model("PlutusV3") },
  };
}

type KoiosUtxoRow = {
  tx_hash: string;
  tx_index: number;
  address: string;
  value: string;
  asset_list?: Array<{ policy_id: string; asset_name: string; quantity: string }> | null;
  datum_hash?: string | null;
  inline_datum?: { bytes: string } | null;
  reference_script?: { hash: string; type: string; bytes: string | null } | null;
};

const meshConverter = new KoiosProvider("preprod");

/**
 * A Koios UTxO row as Mesh shapes it, or null for one whose reference script
 * Koios cannot serve (a native script, whose bytes db-sync keeps as null).
 */
export function utxoFromKoios(row: KoiosUtxoRow): UTxO | null {
  if (row.reference_script && (!row.reference_script.bytes || !row.reference_script.type.startsWith("plutus"))) return null;
  const u = (meshConverter as unknown as { toUTxO(r: unknown, a: string): UTxO }).toUTxO({ ...row, asset_list: row.asset_list ?? [] }, row.address);
  const output: UTxO["output"] = { address: u.output.address, amount: u.output.amount };
  if (u.output.dataHash) output.dataHash = u.output.dataHash;
  if (u.output.plutusData) output.plutusData = u.output.plutusData;
  if (u.output.scriptRef) {
    output.scriptRef = u.output.scriptRef;
    output.scriptHash = row.reference_script!.hash;
  }
  return { input: u.input, output };
}

const PAGE = 1000;

async function pages<T>(k: Koios, path: string, body?: unknown): Promise<T[]> {
  const out: T[] = [];
  for (let offset = 0; offset < 50 * PAGE; offset += PAGE) {
    const sep = path.includes("?") ? "&" : "?";
    const url = `${path}${sep}offset=${offset}&limit=${PAGE}`;
    const rows = (body === undefined ? await k.get(url) : await k.post(url, body)) as T[];
    if (!Array.isArray(rows)) throw new Error(`Koios ${path}: unexpected answer`);
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
  throw new Error(`Koios ${path}: more than ${50 * PAGE} rows`);
}

const chunks = <T>(xs: T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
const sortedObject = <V>(o: Record<string, V>): Record<string, V> =>
  Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const byRef = (a: UTxO, b: UTxO) =>
  a.input.txHash < b.input.txHash ? -1 : a.input.txHash > b.input.txHash ? 1 : a.input.outputIndex - b.input.outputIndex;
const refKey = (r: { txHash: string; outputIndex: number }) => `${r.txHash}#${r.outputIndex}`;

export type SnapshotRecords = {
  deployment: DeploymentRecord;
  dispute?: { hash: string; address: string; rewardAddress: string; arbiter: { kind: "key" | "script"; hash: string }; bond: string } | null;
  /** Other reward addresses to read (the attestor's, a grant's). */
  rewardAddresses?: string[];
};

/** Read the snapshot from Koios. */
export async function readSnapshot(k: Koios, records: SnapshotRecords, opts: { markets?: number } = {}): Promise<PracticeSnapshot> {
  const rec = records.deployment;
  const network = rec.network as PracticeSnapshot["network"];
  const scripts = scriptsFromRecord(rec);
  const wantMarkets = opts.markets ?? 12;

  const [tip] = (await k.get("tip")) as Array<{ hash: string; epoch_no: number; abs_slot: number; block_height: number; block_time: number }>;
  if (!tip) throw new Error("Koios tip: no answer");
  const [params] = (await k.get(`epoch_params?_epoch_no=${tip.epoch_no}`)) as KoiosParams[];
  if (!params) throw new Error(`Koios epoch_params: nothing for epoch ${tip.epoch_no}`);

  // Every UTxO at the addresses the app reads, in one paged request.
  const addresses = [...new Set([...Object.values(rec.addresses), ...(records.dispute ? [records.dispute.address] : [])])].sort();
  const rows = await pages<KoiosUtxoRow>(k, "address_utxos", { _addresses: addresses, _extended: true });
  const all = new Map<string, UTxO>();
  for (const r of rows) {
    const u = utxoFromKoios(r);
    if (u) all.set(refKey(u.input), u);
  }
  // Reference scripts held elsewhere, by out ref.
  const missingRefs = Object.values(rec.refs).filter((r): r is NonNullable<typeof r> => !!r && !all.has(refKey(r)));
  if (missingRefs.length > 0) {
    const more = (await k.post("utxo_info", { _utxo_refs: missingRefs.map(refKey), _extended: true })) as KoiosUtxoRow[];
    for (const r of more) {
      const u = utxoFromKoios(r);
      if (u) all.set(refKey(u.input), u);
    }
  }

  // Read the markets, pools, orders and bonds with the SDK, from a ledger holding them all.
  const full: PracticeSnapshot = {
    version: PRACTICE_SNAPSHOT_VERSION,
    network,
    source: "",
    tip: { slot: tip.abs_slot, time: tip.block_time * 1000, block: tip.block_height, hash: tip.hash },
    protocol: protocolFromKoios(params),
    accounts: [],
    utxos: [...all.values()].sort(byRef),
    supply: {},
    txs: {},
    mints: {},
  };
  const view = await PracticeLedger.open(full);
  const markets = await listMarkets(view, scripts);
  const orders = await listOrders(view, scripts, { allowEmpty: true });
  const bookOf = (marketId: string) => orders.filter((o) => o.book !== null && inMarket(o.book, marketId));
  // DAO-resolved markets need the DAO's own state, which the snapshot does not carry.
  const keyable = markets.filter((m) => m.datum.resolver.kind === "single");
  const chosen = [...keyable]
    .sort(
      (a, b) =>
        bookOf(b.datum.marketId).length - bookOf(a.datum.marketId).length ||
        b.datum.cutoff - a.datum.cutoff ||
        (a.datum.marketId < b.datum.marketId ? -1 : 1),
    )
    .slice(0, wantMarkets);
  const ids = new Set(chosen.map((m) => m.datum.marketId));

  const keep = new Set<string>();
  const market = (u: UTxO) => keep.add(refKey(u.input));
  for (const m of chosen) {
    market(m.utxo);
    for (const p of await listPools(view, scripts, m.datum.marketId)) market(p.utxo);
    for (const o of bookOf(m.datum.marketId)) market(o.utxo);
  }
  if (records.dispute) {
    const d = disputeScripts({ scripts, clock: undefined as never, refs: {} }, { arbiter: records.dispute.arbiter, bond: BigInt(records.dispute.bond) });
    for (const b of await listBonds(view, d)) if (ids.has(b.bond.marketId)) market(b.utxo);
  }
  // The settings (S_C, S_M) and the deployment's own reference scripts. The
  // reference vault is shared by every deployment: only the record's are kept.
  for (const u of all.values()) if (u.output.address === rec.addresses.sc || u.output.address === rec.addresses.sm) keep.add(refKey(u.input));
  for (const r of Object.values(rec.refs)) if (r) keep.add(refKey(r));

  // Registered stake credentials.
  const rewardAddresses = [...new Set([...Object.values(rec.rewardAddresses), ...(records.dispute ? [records.dispute.rewardAddress] : []), ...(records.rewardAddresses ?? [])])].sort();
  const accountRows = (await k.post("account_info", { _stake_addresses: rewardAddresses })) as Array<{ stake_address: string; status: string; rewards_available: string }>;
  const accounts = accountRows
    .filter((a) => a.status === "registered")
    .map((a) => ({ rewardAddress: a.stake_address, rewards: String(a.rewards_available ?? "0") }))
    .sort((a, b) => (a.rewardAddress < b.rewardAddress ? -1 : 1));

  // Circulating supply of the chosen markets' positions, over the whole chain.
  const holders = await pages<{ asset_name: string; quantity: string }>(k, `policy_asset_addresses?_asset_policy=${scripts.outcome.hash}`);
  const positionNames = new Set(chosen.flatMap((m) => [yesName(m.datum.marketId), noName(m.datum.marketId), m.datum.marketId]));
  const supply: Record<string, bigint> = {};
  for (const h of holders) if (positionNames.has(h.asset_name)) supply[h.asset_name] = (supply[h.asset_name] ?? 0n) + BigInt(h.quantity);

  // The transactions the app reads for each market: its beacon's minting, and the last write.
  const beacons = chosen.map((m) => [scripts.outcome.hash, m.datum.marketId] as [string, string]);
  const mints: Record<string, string> = {};
  for (const run of chunks(beacons, 50)) {
    const info = (await k.post("asset_info", { _asset_list: run })) as Array<{ policy_id: string; asset_name: string; minting_tx_hash?: string }>;
    for (const r of info) if (r.minting_tx_hash) mints[r.policy_id + r.asset_name] = r.minting_tx_hash;
  }
  const txHashes = [...new Set([...chosen.map((m) => m.utxo.input.txHash), ...Object.values(mints)])].sort();
  const txs: Record<string, PracticeTxNote> = {};
  for (const run of chunks(txHashes, 50)) {
    const info = (await k.post("tx_info", {
      _tx_hashes: run,
      _inputs: false,
      _metadata: true,
      _assets: false,
      _withdrawals: false,
      _certs: false,
      _scripts: false,
      _bytecode: false,
      _governance: false,
    })) as Array<{ tx_hash: string; tx_timestamp?: number; metadata?: unknown }>;
    for (const r of info) txs[r.tx_hash] = { time: r.tx_timestamp ? r.tx_timestamp * 1000 : null, lines: cip20Lines(r.metadata ?? null) };
  }

  const snapshot: PracticeSnapshot = {
    ...full,
    source: `Koios ${network} (public, keyless) at block ${tip.block_height}`,
    accounts,
    utxos: full.utxos.filter((u) => keep.has(refKey(u.input))),
    supply: { [scripts.outcome.hash]: Object.fromEntries(Object.entries(sortedObject(supply)).map(([n, q]) => [n, q.toString()])) },
    txs: sortedObject(txs),
    mints: sortedObject(mints),
  };
  const gaps = snapshotGaps(snapshot, rec);
  if (gaps.length > 0) throw new Error(`The snapshot lacks ${gaps.join(", ")}`);
  return snapshot;
}

export function snapshotPath(network: string, dir = DEPLOYMENTS): string {
  return join(dir, "practice", `${network}.json`);
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const network = arg("network") ?? "preprod";
  const base = KOIOS_URL[network];
  if (!base) throw new Error(`No public Koios for ${network}`);
  const readJson = <T>(file: string): T | null => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf-8")) as T) : null);
  const deployment = readJson<DeploymentRecord>(join(DEPLOYMENTS, `${network}.json`));
  if (!deployment) throw new Error(`No deployment record for ${network}`);
  const dispute = readJson<SnapshotRecords["dispute"]>(join(DEPLOYMENTS, `${network}.dispute.json`));
  const attestor = readJson<{ rewardAddress?: string }>(join(DEPLOYMENTS, `${network}.attestor.json`));
  const k = koios(base, { cache: arg("cache"), log: (s) => console.error(s) });
  const snapshot = await readSnapshot(
    k,
    { deployment, dispute, rewardAddresses: attestor?.rewardAddress ? [attestor.rewardAddress] : [] },
    { markets: arg("markets") ? Number(arg("markets")) : undefined },
  );
  const out = arg("out") ?? snapshotPath(network);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(snapshot, null, 1)}\n`);
  const markets = snapshot.utxos.filter((u) => u.output.address === deployment.addresses.outcome).length;
  console.log(`Wrote ${out}: ${snapshot.utxos.length} UTxOs, ${markets} markets, block ${snapshot.tip.block} (${k.requests()} Koios requests).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
