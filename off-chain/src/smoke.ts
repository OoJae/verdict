// `just smoke-preprod`: is a deployment alive and as recorded? Reads the
// chain and compares it with deployments/<network>*.json; submits nothing
// unless asked to trade. Run it after a deploy and before a demo.
//
//   smoke                       the checks below
//   smoke --tx [--as alice]     also mint 1 set on an open market and burn it again
//   smoke --site <url>          also load a hosted copy: its landing page, the app at /app/, its chain proxy,
//                               and its build API (an empty intent, refused before any chain read)

import { deserializeScriptRef } from "@meshsdk/core-cst";

import { loadAttestorRecord } from "./attestor-node.js";
import { loadDaoRecord, requireDao } from "./dao-node.js";
import { ROLES, type Role, type VerdictRuntime } from "./deploy-node.js";
import { disputeOrNull } from "./dispute-node.js";
import { safeErrorText } from "./node.js";
import { loadStage } from "./stage-demo.js";
import { whole } from "./stats.js";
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
  plutusAddressFromBech32,
  positionsOf,
  quantityOf,
  readCommittee,
  readConfig,
  readDaoSettings,
  sameAssetClass,
  samePlutusAddress,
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

/** The largest market unit `--tx` mints a set at (a set costs one unit of tUSD, plus the fee). */
export const SMOKE_MAX_UNIT = 10_000_000n;

/**
 * The market `--tx` trades on: one this deployment made, never one a stranger
 * can put in front. The staged M-OPEN (deployments/<network>.stage.json) when it
 * is trading, else the tUSD market that closes last among those the creator role
 * made with a role's key as resolver (a resolver key signs its market's
 * creation, so no one else can make one that names it).
 */
function ownMarket(rt: VerdictRuntime, open: MarketUtxo[]): MarketUtxo | undefined {
  const tusd = open.filter((m) => sameAssetClass(m.datum.collateral, tusdClass(rt.scripts)));
  const staged = loadStage(rt.network)?.markets.find((m) => m.label === "M-OPEN")?.marketId;
  const stagedOpen = tusd.find((m) => staged !== undefined && m.datum.marketId === staged);
  if (stagedOpen) return stagedOpen;
  const creator = plutusAddressFromBech32(rt.wallets.creator.address);
  const keys = new Set(ROLES.map((r) => rt.wallets[r].pkh));
  return tusd
    .filter((m) => {
      const r = m.datum.resolver;
      return samePlutusAddress(m.datum.creator, creator) && r.kind === "single" && r.credential.kind === "key" && keys.has(r.credential.hash);
    })
    .sort((a, b) => b.datum.cutoff - a.datum.cutoff)[0];
}

/** Every check runs, whatever the others find; `report` sees each result as it comes. */
export async function smoke(rt: VerdictRuntime, opts: SmokeOptions = {}, report: (r: SmokeResult) => void = () => {}): Promise<SmokeResult[]> {
  const results: SmokeResult[] = [];
  const check = async (name: string, fn: () => Promise<string>) => {
    let r: SmokeResult;
    try {
      r = { name, ok: true, detail: await fn() };
    } catch (e) {
      r = { name, ok: false, detail: safeErrorText(e) };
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
      // The script from the transaction's output: an address read gives its hash only.
      if (!created.output.scriptRef) throw new Error(`${name}: the output carries no script`);
      // Computed from the script itself: not every provider returns its hash.
      const hash = deserializeScriptRef(created.output.scriptRef).hash().toString();
      if (hash !== record.hashes[name]) throw new Error(`${name}: carries ${hash}, not ${record.hashes[name]}`);
    }
    return names.join(", ");
  });

  await check("market config (S_M)", async () => {
    const s = await readConfig(provider, scripts);
    if (!s) throw new Error("not found");
    const c = s.datum.current;
    if (c.paused) throw new Error("the protocol is paused: no new markets or mints");
    // The guardian of new markets: G_ns, or the recorded dispute script (whose arbiter is G_ns).
    const dispute = disputeOrNull(rt);
    const isGns = c.guardian.kind === "script" && c.guardian.hash === scripts.gNs.hash;
    const isDispute = dispute !== null && c.guardian.kind === "script" && c.guardian.hash === dispute.hash;
    if (!isGns && !isDispute) throw new Error("the guardian is neither G_ns nor the recorded dispute script");
    if (!c.allowedCollateral.some((a) => sameAssetClass(a, tusdClass(scripts)))) throw new Error("tUSD is not allowed as collateral");
    const guardian = isGns ? "guardian G_ns" : `open disputes (bond ${Number(dispute!.params.bond) / 1e6} ADA)`;
    return `not paused; ${guardian}; collateral ${c.allowedCollateral.map(assetLabel).join(", ")}${s.datum.next ? "; a proposal is pending" : ""}`;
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
    if (open.length === 0) {
      // A fresh deployment has no market yet: say how to get past this check.
      throw new Error(`no market is trading (${markets.length} listed); create one with market-create (or stage-demo), then rerun`);
    }
    const attested = attestor ? markets.filter((m) => m.datum.resolver.kind === "single" && m.datum.resolver.credential.hash === attestor).length : 0;
    return `${markets.length} markets, ${open.length} trading${attested ? `, ${attested} resolved by the attestor group` : ""}; ${canonical.length} canonical pool(s)`;
  });

  if (scripts.order) {
    await check("order venue", async () => `${(await listOrders(provider, scripts)).length} order(s)`);
  }

  if (opts.trader) {
    const who = opts.trader;
    await check(`mint 1 set and burn it (${who})`, async () => {
      const m = ownMarket(rt, open);
      if (!m) throw new Error("no tUSD market of this deployment is trading (the staged M-OPEN, or one the creator role made)");
      const { marketId, unit, mintFeeBps, collateral } = m.datum;
      const amount = (n: bigint) => `${whole(n)} ${assetLabel(collateral)}`;
      if (unit > SMOKE_MAX_UNIT) throw new Error(`${marketId.slice(0, 10)}…: its unit ${amount(unit)} is above the ${amount(SMOKE_MAX_UNIT)} a smoke trade mints at`);
      const held = async () => {
        const utxos = await rt.wallets[who].wallet.getUtxos();
        return { ...positionsOf(utxos, scripts, marketId), money: utxos.reduce((s, u) => s + quantityOf(u, assetUnit(collateral)), 0n) };
      };
      const pools = async () => (await listPools(provider, scripts, marketId)).filter((p) => isCanonicalPool(p, m.datum, scripts));
      const settings = await readConfig(provider, scripts);
      const before = await held();
      const cost = unit + fee(1n, unit, mintFeeBps);
      if (before.money < cost) throw new Error(`${who} holds ${amount(before.money)} and needs ${amount(cost)}: run the faucet`);
      const mint = await rt.send(who, mintSetParts(rt.ctx, { market: m, settings: settings!.utxo, pools: await pools(), k: 1n, now: await rt.now(), ttlMs: opts.ttlMs }));
      const mid = await settled(held, (h) => h.yes === before.yes + 1n && h.no === before.no + 1n, rt.network);
      if (before.money - mid.money !== cost) throw new Error(`minting cost ${amount(before.money - mid.money)}, expected ${amount(cost)}`);
      const burn = await rt.send(who, burnSetParts(rt.ctx, { market: m, pools: await pools(), k: 1n, now: await rt.now(), ttlMs: opts.ttlMs }));
      const after = await settled(held, (h) => h.yes === before.yes && h.no === before.no, rt.network);
      if (after.money - mid.money !== unit) throw new Error(`burning paid ${amount(after.money - mid.money)}, expected ${amount(unit)}`);
      return `${marketId.slice(0, 10)}…: paid ${amount(cost)}, got ${amount(unit)} back; mint ${mint.txHash}, burn ${burn.txHash}`;
    });
  }

  if (opts.site) {
    const site = opts.site.replace(/\/+$/, "");
    const get = opts.fetchImpl ?? fetch;
    await check("hosted app", async () => {
      // The landing page at the root, the app under /app/ with its script, the chain proxy at the root.
      // Run it after a redeploy: before one, the site still serves the previous build.
      const pages = [
        ["/", 'id="landing"', "the landing page"],
        ["/app/", 'id="root"', "the app"],
      ] as const;
      let appHtml = "";
      for (const [path, marker, what] of pages) {
        const page = await get(`${site}${path}`, { signal: AbortSignal.timeout(30_000) });
        const text = page.ok ? await page.text() : "";
        if (!text.includes(marker)) throw new Error(`${what} (${path}) did not load: answered ${page.status} without ${marker}`);
        if (path === "/app/") appHtml = text;
      }
      // A build with the wrong base names its script outside /app/assets/, and the page stays blank.
      const script = /<script\b[^>]*\bsrc="(\/app\/assets\/[^"]+\.js)"/.exec(appHtml)?.[1];
      if (!script) throw new Error("the app's page (/app/) names no script under /app/assets/");
      const js = await get(`${site}${script}`, { signal: AbortSignal.timeout(30_000) });
      const type = js.headers.get("content-type") ?? "";
      if (!js.ok || !/javascript/.test(type)) throw new Error(`the app's script (${script}) did not load: answered ${js.status} ${type || "with no content type"}`);
      const r = await get(`${site}/chain/api/v0/genesis`, { headers: { "sec-fetch-site": "same-origin" }, signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(`its chain proxy answered ${r.status}`);
      const magic = ((await r.json()) as { network_magic?: number }).network_magic;
      if (rt.network === "preprod" && magic !== 1) throw new Error(`its chain proxy is on network magic ${magic}`);
      return `${site}: the landing page and the app are up, the app's script loads, and the app reads the chain`;
    });
    await check("build API", async () => {
      // POST /api/build (docs/api.md) with an empty intent: refused as not an intent before the chain is read,
      // so the check costs the provider nothing. A 503 means the function has no provider or deployment record.
      const r = await get(`${site}/api/build`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(30_000),
      });
      const body = (await r.json().catch(() => null)) as { error?: unknown } | null;
      const error = typeof body?.error === "string" ? body.error : null;
      if (r.status === 503) throw new Error(`it answered 503: ${error ?? "no reason given"}`);
      if (r.status !== 400 || error === null) throw new Error(`an empty intent answered ${r.status}${error ? ` (${error})` : ""}, not 400 with a reason: is the build API deployed?`);
      if (r.headers.get("access-control-allow-origin") !== "*") throw new Error("its answer does not let other origins read it (no Access-Control-Allow-Origin: *)");
      return `${site}/api/build refuses an empty intent with a reason (${error})`;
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
