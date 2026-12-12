// `just smoke-preprod`: is a deployment alive and as recorded? Reads the
// chain and compares it with deployments/<network>*.json; submits nothing
// unless asked to trade. Run it after a deploy and before a demo.
//
//   smoke                       the checks below
//   smoke --tx [--as alice]     also mint 1 set on an open market and burn it again
//   smoke --site <url>          also load a hosted copy of the app and its chain proxy

import { deserializeScriptRef } from "@meshsdk/core-cst";

import { loadAttestorRecord } from "./attestor-node.js";
import { loadDaoRecord, requireDao } from "./dao-node.js";
import type { Role, VerdictRuntime } from "./deploy-node.js";
import {
  assetLabel,
  assetUnit,
  burnSetParts,
  fee,
  isCanonicalPool,
  listMarkets,
  listOrders,
  listPools,
  type MarketUtxo,
  mintSetParts,
  phaseOf,
  positionsOf,
  quantityOf,
  readCommittee,
  readConfig,
  readDaoSettings,
  sameAssetClass,
  tusdClass,
} from "./verdict/index.js";

export type SmokeResult = { name: string; ok: boolean; detail: string };
export type SmokeOptions = {
  /** Mint 1 set and burn it with this role's wallet. */
  trader?: Role;
  site?: string;
  ttlMs?: number;
  fetchImpl?: typeof fetch;
};

/** How far the provider's tip may lag this machine's clock. */
const MAX_TIP_LAG_MS = 10 * 60_000;

/** Every check runs, whatever the others find; `report` sees each result as it comes. */
export async function smoke(rt: VerdictRuntime, opts: SmokeOptions = {}, report: (r: SmokeResult) => void = () => {}): Promise<SmokeResult[]> {
  const results: SmokeResult[] = [];
  const check = async (name: string, fn: () => Promise<string>) => {
    let r: SmokeResult;
    try {
      r = { name, ok: true, detail: await fn() };
    } catch (e) {
      r = { name, ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
    results.push(r);
    report(r);
  };
  const { provider, scripts, record } = rt;
  const now = await rt.now();

  if (rt.network !== "devnet") {
    await check("chain tip is recent", async () => {
      const lag = Date.now() - now;
      if (lag > MAX_TIP_LAG_MS) throw new Error(`the provider's tip is ${Math.round(lag / 60_000)} min old`);
      return new Date(now).toISOString();
    });
  }

  await check("reference scripts are unspent and as recorded", async () => {
    const names = Object.keys(record.refs) as (keyof typeof record.refs)[];
    for (const name of names) {
      const ref = record.refs[name]!;
      const [created] = await provider.fetchUTxOs(ref.txHash, ref.outputIndex);
      if (!created) throw new Error(`${name}: ${ref.txHash}#${ref.outputIndex} was not found`);
      // Nothing leaves reference_vault, so an output there is unspent. (Its
      // address holds other projects' scripts too: listing it costs hundreds
      // of reads.) Anywhere else, look.
      let live: typeof created | undefined = created;
      if (created.output.address !== record.addresses.referenceVault) {
        const there = await provider.fetchAddressUTxOs(created.output.address);
        live = there.find((u) => u.input.txHash === ref.txHash && u.input.outputIndex === ref.outputIndex);
      }
      if (!live) throw new Error(`${name}: ${ref.txHash}#${ref.outputIndex} is spent`);
      if (!live.output.scriptRef) throw new Error(`${name}: the output carries no script`);
      // Computed from the script itself: not every provider returns its hash.
      const hash = deserializeScriptRef(live.output.scriptRef).hash().toString();
      if (hash !== record.hashes[name]) throw new Error(`${name}: carries ${hash}, not ${record.hashes[name]}`);
    }
    return names.join(", ");
  });

  await check("market config (S_M)", async () => {
    const s = await readConfig(provider, scripts);
    if (!s) throw new Error("not found");
    const c = s.datum.current;
    if (c.paused) throw new Error("the protocol is paused: no new markets or mints");
    if (c.guardian.kind !== "script" || c.guardian.hash !== scripts.gNs.hash) throw new Error("the guardian is not the recorded one");
    if (!c.allowedCollateral.some((a) => sameAssetClass(a, tusdClass(scripts)))) throw new Error("tUSD is not allowed as collateral");
    return `not paused; collateral ${c.allowedCollateral.map(assetLabel).join(", ")}${s.datum.next ? "; a proposal is pending" : ""}`;
  });

  await check("committee (S_C)", async () => {
    if (!(await readCommittee(provider, scripts))) throw new Error("not found");
    return "found";
  });

  if (loadDaoRecord(rt.network)) {
    await check("DAO settings", async () => {
      if (!(await readDaoSettings(provider, requireDao(rt.network)))) throw new Error("not found");
      return "found";
    });
  }

  const open: MarketUtxo[] = [];
  await check("markets and pools", async () => {
    const [markets, pools] = await Promise.all([listMarkets(provider, scripts), listPools(provider, scripts)]);
    open.push(...markets.filter((m) => phaseOf(m.datum, now) === "Trading"));
    const attestor = loadAttestorRecord(rt.network)?.hash;
    const byId = new Map(markets.map((m) => [m.datum.marketId, m.datum]));
    const canonical = pools.filter((p) => {
      const d = byId.get(p.datum.marketId);
      return d !== undefined && isCanonicalPool(p, d, scripts);
    });
    if (open.length === 0) throw new Error(`no market is trading (${markets.length} listed)`);
    const attested = attestor ? markets.filter((m) => m.datum.resolver.kind === "single" && m.datum.resolver.credential.hash === attestor).length : 0;
    return `${markets.length} markets, ${open.length} trading${attested ? `, ${attested} resolved by the attestor group` : ""}; ${canonical.length} canonical pool(s)`;
  });

  if (scripts.order) {
    await check("order venue", async () => `${(await listOrders(provider, scripts)).length} order(s)`);
  }

  if (opts.trader) {
    const who = opts.trader;
    await check(`mint 1 set and burn it (${who})`, async () => {
      // The open market that closes last, in tUSD.
      const m = open.filter((x) => sameAssetClass(x.datum.collateral, tusdClass(scripts))).sort((a, b) => b.datum.cutoff - a.datum.cutoff)[0];
      if (!m) throw new Error("no tUSD market is trading");
      const { marketId, unit, mintFeeBps, collateral } = m.datum;
      const held = async () => {
        const utxos = await rt.wallets[who].wallet.getUtxos();
        return { ...positionsOf(utxos, scripts, marketId), money: utxos.reduce((s, u) => s + quantityOf(u, assetUnit(collateral)), 0n) };
      };
      const pools = async () => (await listPools(provider, scripts, marketId)).filter((p) => isCanonicalPool(p, m.datum, scripts));
      const settings = await readConfig(provider, scripts);
      const before = await held();
      const cost = unit + fee(1n, unit, mintFeeBps);
      if (before.money < cost) throw new Error(`${who} holds ${before.money} base units of tUSD and needs ${cost}: run the faucet`);
      const mint = await rt.send(who, mintSetParts(rt.ctx, { market: m, settings: settings!.utxo, pools: await pools(), k: 1n, now: await rt.now(), ttlMs: opts.ttlMs }));
      const mid = await settled(held, (h) => h.yes === before.yes + 1n && h.no === before.no + 1n, rt.network);
      if (before.money - mid.money !== cost) throw new Error(`minting cost ${before.money - mid.money}, expected ${cost}`);
      const burn = await rt.send(who, burnSetParts(rt.ctx, { market: m, pools: await pools(), k: 1n, now: await rt.now(), ttlMs: opts.ttlMs }));
      const after = await settled(held, (h) => h.yes === before.yes && h.no === before.no, rt.network);
      if (after.money - mid.money !== unit) throw new Error(`burning paid ${after.money - mid.money}, expected ${unit}`);
      return `${marketId.slice(0, 10)}…: paid ${cost}, got ${unit} back; mint ${mint.txHash}, burn ${burn.txHash}`;
    });
  }

  if (opts.site) {
    const site = opts.site.replace(/\/+$/, "");
    const get = opts.fetchImpl ?? fetch;
    await check("hosted app", async () => {
      const page = await get(`${site}/`, { signal: AbortSignal.timeout(30_000) });
      if (!page.ok || !(await page.text()).includes('id="root"')) throw new Error(`${site} answered ${page.status} without the app`);
      const r = await get(`${site}/chain/api/v0/genesis`, { headers: { "sec-fetch-site": "same-origin" }, signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(`its chain proxy answered ${r.status}`);
      const magic = ((await r.json()) as { network_magic?: number }).network_magic;
      if (rt.network === "preprod" && magic !== 1) throw new Error(`its chain proxy is on network magic ${magic}`);
      return `${site} is up and reads the chain`;
    });
  }
  return results;
}

/** Re-read until `done` (a provider's address index trails its transaction index by a few seconds). */
async function settled<T>(read: () => Promise<T>, done: (v: T) => boolean, network: string): Promise<T> {
  const waits = network === "devnet" ? [0] : [0, 5_000, 10_000, 15_000, 30_000];
  for (const ms of waits) {
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    const v = await read();
    if (done(v)) return v;
  }
  throw new Error("the wallet does not show the transaction's tokens");
}
