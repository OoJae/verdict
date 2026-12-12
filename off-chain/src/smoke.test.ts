// `smoke` on the TxEmulator: every check passes on a fresh deployment with an
// open market, and each failure is reported without stopping the others.

import { MeshWallet, TxBuilder } from "@meshsdk/core";
import { ready } from "@cardano-sdk/crypto";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { describe, expect, it, vi } from "vitest";

import type { ChainProvider } from "./node.js";
import { type Connection, deployOn, type Role, roleWallets, runtimeOn, type VerdictRuntime } from "./deploy-node.js";
import { smoke, SMOKE_MAX_UNIT } from "./smoke.js";
import { loadStage, type StageRecord } from "./stage-demo.js";
import { compose, createMarketParts, faucetParts, marketTimeline, readConfig } from "./verdict/index.js";

vi.mock("./dao-node.js", async (orig) => ({ ...(await orig<typeof import("./dao-node.js")>()), loadDaoRecord: () => null }));
vi.mock("./attestor-node.js", async (orig) => ({ ...(await orig<typeof import("./attestor-node.js")>()), loadAttestorRecord: () => null }));
vi.mock("./stage-demo.js", async (orig) => ({ ...(await orig<typeof import("./stage-demo.js")>()), loadStage: vi.fn(() => null) }));

async function emulatorRuntime(roles: Role[]): Promise<{ em: TxEmulator; rt: VerdictRuntime }> {
  await ready();
  const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
  const provider = em as unknown as ChainProvider;
  const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
  const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
  em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
  for (const r of roles) em.fund(wallets[r].address, { lovelace: 300_000_000n });
  const conn: Connection = { network: "devnet", provider, networkInput: "preprod", builder, wallets, now: async () => em.time, waitFor: async () => {} };
  const { record } = await deployOn(conn);
  return { em, rt: await runtimeOn(conn, record) };
}

describe("smoke", () => {
  it("passes on a live deployment, trades when asked, and reports what is wrong", async () => {
    await ready();
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
    const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
    for (const r of ["creator", "alice"] as const) em.fund(wallets[r].address, { lovelace: 300_000_000n });
    const conn: Connection = {
      network: "devnet",
      provider,
      networkInput: "preprod",
      builder,
      wallets,
      now: async () => em.time,
      waitFor: async () => {},
    };
    const { record } = await deployOn(conn);
    const rt = await runtimeOn(conn, record);

    // No market yet: that check fails, the rest pass.
    const bare = await smoke(rt);
    expect(bare.filter((r) => !r.ok).map((r) => r.name)).toEqual(["markets and pools"]);

    await rt.send("alice", faucetParts(rt.ctx, { amount: 100_000_000n }));
    const settings = (await readConfig(em, rt.scripts))!;
    const seed = (await wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
    const create = createMarketParts(rt.ctx, {
      seed,
      settings,
      terms: {
        questionHash: "cd".repeat(32),
        collateral: { policy: rt.scripts.testUsd.hash, name: "74555344" },
        unit: 1_000_000n,
        ...marketTimeline(settings.datum.current, em.time, { ttlMs: 60_000, tradingMs: 600_000 }),
        resolver: { kind: "single", credential: { kind: "key", hash: wallets.resolver.pkh } },
        creator: wallets.creator.address,
      },
      now: em.time,
      ttlMs: 60_000,
    });
    await rt.send("creator", create, ["resolver"]);

    // A hosted site: the landing page at the root, the app and its script under /app/, the chain proxy at the root.
    const SCRIPT = "/app/assets/index-abc123.js";
    const site = (pages: Record<string, string>, asked: string[] = [], scripts: Record<string, Response> = {}) =>
      (async (u: string) => {
        const path = new URL(String(u)).pathname;
        asked.push(path);
        if (path === "/chain/api/v0/genesis") return Response.json({ network_magic: 1 });
        if (path in scripts) return scripts[path]!;
        if (path === "/api/build") return Response.json({ error: "action must be one of buy, sell, mint, burn, redeem, order-place, order-cancel" }, { status: 400, headers: { "access-control-allow-origin": "*" } });
        if (path === SCRIPT) return new Response("export {}", { status: 200, headers: { "content-type": "text/javascript; charset=utf-8" } });
        return new Response(pages[path] ?? pages["*"] ?? "", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
      }) as unknown as typeof fetch;
    const landing = '<main id="landing"></main>';
    const app = `<script type="module" crossorigin src="${SCRIPT}"></script><div id="root"></div>`;
    const asked: string[] = [];
    const seen: string[] = [];
    const fetchImpl = site({ "/": landing, "/app/": app }, asked);
    const all = await smoke(rt, { trader: "alice", site: "https://app.example/", ttlMs: 60_000, fetchImpl }, (r) => seen.push(r.name));
    expect(all.filter((r) => !r.ok)).toEqual([]);
    expect(seen).toEqual(all.map((r) => r.name));
    expect(all.find((r) => r.name.startsWith("mint 1 set"))?.detail).toMatch(/: paid 1\.005 tUSD, got 1 tUSD back; mint [0-9a-f]{64}, burn [0-9a-f]{64}$/);
    expect(asked).toEqual(["/", "/app/", SCRIPT, "/chain/api/v0/genesis", "/api/build"]);
    expect(all.find((r) => r.name === "hosted app")?.detail).toBe("https://app.example: the landing page and the app are up, the app's script loads, and the app reads the chain");
    expect(all.find((r) => r.name === "build API")?.detail).toBe(
      "https://app.example/api/build refuses an empty intent with a reason (action must be one of buy, sell, mint, burn, redeem, order-place, order-cancel)",
    );

    // A reference script recorded under another hash, and a site that is down.
    const wrong = { ...rt, record: { ...record, hashes: { ...record.hashes, pool: "ab".repeat(28) } } };
    const down = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    const bad = (await smoke(wrong, { site: "https://app.example", fetchImpl: down })).filter((r) => !r.ok);
    expect(bad.map((r) => r.name)).toEqual(["reference scripts are unspent and as recorded", "hosted app", "build API"]);
    expect(bad[0]!.detail).toMatch(/^pool: carries [0-9a-f]{56}, not abab/);
    expect(bad[1]!.detail).toBe('the landing page (/) did not load: answered 500 without id="landing"');

    // A site with the app still at its root (no landing page), and one with no app under /app/.
    const hosted = async (pages: Record<string, string>) =>
      (await smoke(rt, { site: "https://app.example", fetchImpl: site(pages) })).find((r) => r.name === "hosted app")!;
    expect(await hosted({ "*": app })).toMatchObject({ ok: false, detail: 'the landing page (/) did not load: answered 200 without id="landing"' });
    expect(await hosted({ "*": landing })).toMatchObject({ ok: false, detail: 'the app (/app/) did not load: answered 200 without id="root"' });

    // An app built with the wrong base (its script under /assets/), and one whose script is missing.
    expect(await hosted({ "/": landing, "/app/": '<script type="module" src="/assets/index-abc123.js"></script><div id="root"></div>' })).toMatchObject({
      ok: false,
      detail: "the app's page (/app/) names no script under /app/assets/",
    });
    const gone = (await smoke(rt, { site: "https://app.example", fetchImpl: site({ "/": landing, "/app/": app }, [], { [SCRIPT]: new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }) }) })).find((r) => r.name === "hosted app")!;
    expect(gone).toMatchObject({ ok: false, detail: `the app's script (${SCRIPT}) did not load: answered 200 text/html; charset=utf-8` });

    // A site from before the build API (the app's page for any path), and one whose function has no provider.
    const api = async (answer: Response) =>
      (await smoke(rt, { site: "https://app.example", fetchImpl: site({ "/": landing, "/app/": app }, [], { "/api/build": answer }) })).find((r) => r.name === "build API")!;
    expect(await api(new Response("<!doctype html>", { status: 405 }))).toMatchObject({ ok: false, detail: "an empty intent answered 405, not 400 with a reason: is the build API deployed?" });
    expect(await api(Response.json({ error: "The build server has no chain provider configured." }, { status: 503 }))).toMatchObject({
      ok: false,
      detail: "it answered 503: The build server has no chain provider configured.",
    });
    expect(await api(Response.json({ error: "x" }, { status: 400 }))).toMatchObject({ ok: false, detail: "its answer does not let other origins read it (no Access-Control-Allow-Origin: *)" });
  }, 120_000);
});

describe("smoke --tx", () => {
  it("trades on a market of this deployment, never on one a stranger opens to close last, and not above the unit cap", async () => {
    const { em, rt } = await emulatorRuntime(["creator", "alice"]);
    const w = rt.wallets;
    // Someone who holds none of the deployment's keys.
    const stranger = (await roleWallets(MeshWallet.brew() as string[], 0, em, em as unknown as ChainProvider)).deployer;
    em.fund(stranger.address, { lovelace: 300_000_000n });
    await rt.send("alice", faucetParts(rt.ctx, { amount: 100_000_000n }));
    /** A tUSD market opened by the creator role (or the stranger), trading for `tradingMs`, naming `creator`. */
    const open = async (tradingMs: number, o: { byStranger?: boolean; creator?: string; unit?: bigint } = {}) => {
      const payer = o.byStranger ? stranger : w.creator;
      const resolver = o.byStranger ? stranger : w.resolver;
      const settings = (await readConfig(em, rt.scripts))!;
      const seed = (await payer.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
      const create = createMarketParts(rt.ctx, {
        seed,
        settings,
        terms: {
          questionHash: "cd".repeat(32),
          collateral: { policy: rt.scripts.testUsd.hash, name: "74555344" },
          unit: o.unit ?? 1_000_000n,
          ...marketTimeline(settings.datum.current, em.time, { ttlMs: 60_000, tradingMs }),
          resolver: { kind: "single", credential: { kind: "key", hash: resolver.pkh } },
          creator: o.creator ?? payer.address,
        },
        now: em.time,
        ttlMs: 60_000,
      });
      const built = await rt.builder.build(compose(create), { payer: payer.wallet });
      await built.sign({ signers: [payer.wallet, resolver.wallet] });
      await built.submit();
      return create.marketId;
    };
    const traded = async () => (await smoke(rt, { trader: "alice", ttlMs: 60_000 })).find((x) => x.name.startsWith("mint 1 set"))!;

    const ours = await open(600_000);
    // The stranger's markets close later: one of its own, and one naming our creator (that needs no signature).
    await open(900_000, { byStranger: true });
    await open(1_200_000, { byStranger: true, creator: w.creator.address });
    const once = await traded();
    expect(once.ok).toBe(true);
    expect(once.detail.startsWith(ours.slice(0, 10))).toBe(true);

    // The staged M-OPEN is picked over the rest, even when another of ours closes later. (A fresh market:
    // each is traded once here.)
    const staged = await open(650_000);
    await open(700_000);
    vi.mocked(loadStage).mockReturnValue({ markets: [{ label: "M-OPEN", marketId: staged, target: "open", txs: {} }] } as unknown as StageRecord);
    expect((await traded()).detail.startsWith(staged.slice(0, 10))).toBe(true);
    vi.mocked(loadStage).mockReturnValue(null);

    // Ours, closing last, but its unit is above what a smoke trade mints at.
    const big = await open(1_500_000, { unit: SMOKE_MAX_UNIT * 2n });
    const capped = await traded();
    expect(capped.ok).toBe(false);
    expect(capped.detail).toBe(`${big.slice(0, 10)}…: its unit 20 tUSD is above the 10 tUSD a smoke trade mints at`);
  }, 180_000);

  it("checks the reference scripts from their transactions when address reads mark scripts by hash", async () => {
    const { em, rt } = await emulatorRuntime([]);
    // An address read as the strict provider gives it: a reference script by its hash only.
    const marked = async (address: string, asset?: string) =>
      (await em.fetchAddressUTxOs(address, asset)).map((u) => (u.output.scriptRef ? { ...u, output: { ...u.output, scriptRef: "ab".repeat(28) } } : u));
    const provider = new Proxy(em, {
      get: (t, k) => {
        if (k === "fetchAddressUTxOs") return marked;
        const v: unknown = Reflect.get(t, k, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    }) as unknown as ChainProvider;
    const r = (await smoke({ ...rt, provider })).find((x) => x.name === "reference scripts are unspent and as recorded")!;
    expect(r).toMatchObject({ ok: true });
  }, 120_000);
});
