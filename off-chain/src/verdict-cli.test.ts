// The venue and keeper commands of verdict-cli.ts on the TxEmulator:
// `runtimeFromEnv` is replaced by an emulator runtime (deployed by `deployOn`),
// so the commands run exactly as from the shell, with no network access and
// nothing written under deployments/ (the keepers read a temporary questions
// file and a stubbed price source).

import { ready } from "@cardano-sdk/crypto";
import { MeshWallet, TxBuilder } from "@meshsdk/core";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Connection, deployOn, questionsPath, recordQuestion, roleWallets, runtimeFromEnv, runtimeOn } from "./deploy-node.js";
import { adaUsdTerms } from "./keepers/ada-usd.js";
import type { ChainProvider } from "./node.js";
import { fmtPrice, parseOutRef, parsePrice, runVerdictCommand } from "./verdict-cli.js";
import {
  applyConfigParts,
  bestBidAsk,
  createMarketParts,
  faucetParts,
  getMarket,
  listOrders,
  marketTimeline,
  mintSetParts,
  placeOrderParts,
  positionsOf,
  proposeConfigParts,
  type QuestionDoc,
  questionText,
  readCommittee,
  readConfig,
  yesName,
} from "./verdict/index.js";

vi.mock("./deploy-node.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./deploy-node.js")>();
  return { ...actual, runtimeFromEnv: vi.fn(), questionsPath: vi.fn(actual.questionsPath), recordQuestion: vi.fn() };
});

// Both price sources answer 0.13 USD.
vi.mock("./keepers/ada-usd.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./keepers/ada-usd.js")>();
  return { ...actual, observe: vi.fn(async () => ({ kraken: 0.13, coinbase: 0.13 })) };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("venue CLI helpers", () => {
  it("parses and prints tUSD prices and out refs", () => {
    expect(parsePrice("0.62")).toBe(620_000n);
    expect(parsePrice("1")).toBe(1_000_000n);
    expect(parsePrice("0.000001")).toBe(1n);
    expect(() => parsePrice("0.0000001")).toThrow(/at most 6 decimals/);
    expect(() => parsePrice("0")).toThrow(/positive/);
    expect(() => parsePrice("-1")).toThrow(/Not a price/);
    expect(fmtPrice(620_000n)).toBe("0.62");
    expect(fmtPrice(1_000_000n)).toBe("1");
    expect(fmtPrice({ num: 2_420_000n, den: 4n })).toBe("0.605");
    expect(parseOutRef(`${"ab".repeat(32)}#3`)).toEqual({ txHash: "ab".repeat(32), outputIndex: 3 });
    expect(() => parseOutRef("ab#3")).toThrow(/out ref/);
  });
});

describe("venue commands (emulator)", () => {
  it("mm-quote, orders, buy, sell, order-place and order-cancel", async () => {
    await ready();
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
    const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
    for (const r of ["creator", "mm", "alice"] as const) em.fund(wallets[r].address, { lovelace: 500_000_000n });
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
    vi.mocked(runtimeFromEnv).mockResolvedValue(rt);

    for (const r of ["mm", "alice"] as const) {
      await rt.send(r, faucetParts(rt.ctx, { amount: 100_000_000n, to: wallets[r].address }));
    }
    // A market with unit 1 tUSD, created directly (market-create writes deployments/).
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
    const id = create.marketId;

    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(" ")));
    const run = async (...argv: string[]) => {
      out.length = 0;
      await runVerdictCommand(argv[0]!, argv.slice(1));
      return out.join("\n");
    };
    const held = async (r: "mm" | "alice") => positionsOf(await wallets[r].wallet.getUtxos(), rt.scripts, id);

    // mm quotes YES 0.58 / 0.62 and NO 0.38 / 0.42, minting the 5 sets it lacks.
    expect(await run("mm-quote", id, "--mid", "0.6", "--size", "5")).toMatch(/minted 5 set/);
    const book = await listOrders(em, rt.scripts, { marketId: id });
    expect(book).toHaveLength(4);
    const top = bestBidAsk(book, id);
    expect([top.yes.bid?.price, top.yes.ask?.price, top.no.bid?.price, top.no.ask?.price]).toEqual([
      { num: 580_000n, den: 1n },
      { num: 620_000n, den: 1n },
      { num: 380_000n, den: 1n },
      { num: 420_000n, den: 1n },
    ]);
    expect(await held("mm")).toEqual({ yes: 0n, no: 0n });
    const listing = await run("orders", id);
    expect(listing).toMatch(/YES {2}bid 0\.58 x 5 {2}\| {2}ask 0\.62 x 5/);
    expect(listing).toMatch(/NO {2}bid 0\.38 x 5 {2}\| {2}ask 0\.42 x 5/);
    expect(listing).toMatch(/ask 0\.62 +x 5 +[0-9a-f]{64}#\d+ {2}mm/);

    // alice buys 2 YES: the ask (1.24) beats minting and selling NO at 0.38 (2.01 − 0.76 = 1.25).
    const bought = await run("buy", id, "yes", "2", "--max-price", "0.63", "--as", "alice");
    expect(bought).toMatch(/route book: 1\.24 tUSD \(0\.62 per token\)/);
    expect(bought).toMatch(/\(mint: 1\.25 tUSD/);
    expect(await held("alice")).toEqual({ yes: 2n, no: 0n });
    await expect(run("buy", id, "yes", "1", "--max-price", "0.5", "--as", "alice")).rejects.toThrow(/No route buys 1 Yes/);

    // alice sells 1 YES back: the bid pays 0.58; buying NO at 0.42 and burning pays the same, so the book wins.
    const sold = await run("sell", id, "yes", "1", "--as", "alice");
    expect(sold).toMatch(/route book: 0\.58 tUSD/);
    expect(await held("alice")).toEqual({ yes: 1n, no: 0n });

    // mm places a NO bid (3 at 0.35, fills of 2 or more) with a 5 minute expiry, then cancels it.
    const placed = await run("order-place", id, "no", "bid", "3", "0.35", "--min-fill", "2", "--until", "5m");
    const ref = /order ([0-9a-f]{64}#\d+)/.exec(placed)![1]!;
    expect(placed).toMatch(/min fill 2 token\(s\); valid until /);
    const bid = (await listOrders(em, rt.scripts, { marketId: id })).find((o) => `${o.utxo.input.txHash}#${o.utxo.input.outputIndex}` === ref)!;
    expect(bid.datum).toMatchObject({ minFill: 700_000n, priceNum: 1n, priceDen: 350_000n, validUntil: em.time + 300_000 });
    expect(bid.offered).toBe(1_050_000n);
    expect(bid.book).toMatchObject({ side: "No", kind: "bid", size: 3n });
    await expect(run("order-cancel", ref, "--as", "alice")).rejects.toThrow(/belongs to mm, not alice/);
    expect(await run("order-cancel", ref)).toMatch(/Cancelled .* 1050000 offered and 0 proceeds returned/);
    expect(await listOrders(em, rt.scripts, { marketId: id })).toHaveLength(4);
    await expect(run("order-cancel", ref)).rejects.toThrow(/not an open order/);
    expect((await getMarket(em, rt.scripts, id))?.datum.status.kind).toBe("Open");
  }, 120_000);
});

describe("stats (emulator)", () => {
  it("counts the live orders of every collateral, and reads without MNEMONIC", async () => {
    await ready();
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
    const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
    em.fund(wallets.creator.address, { lovelace: 500_000_000n });
    // A second collateral, held by mm.
    const usdc = { policy: "ab".repeat(28), name: "55534443" };
    em.fund(wallets.mm.address, { lovelace: 500_000_000n });
    em.fund(wallets.mm.address, { lovelace: 5_000_000n, [usdc.policy + usdc.name]: 100_000_000n });
    const conn: Connection = { network: "devnet", provider, networkInput: "preprod", builder, wallets, now: async () => em.time, waitFor: async () => {} };
    const { record } = await deployOn(conn);
    const rt = await runtimeOn(conn, record);
    vi.mocked(runtimeFromEnv).mockResolvedValue(rt);

    // The committee allows it (propose, wait out the delay, apply).
    const signers = [wallets.c1.pkh, wallets.c2.pkh];
    const sc = (await readCommittee(em, rt.scripts))!;
    let settings = (await readConfig(em, rt.scripts))!;
    const next = { ...settings.datum.current, allowedCollateral: [...settings.datum.current.allowedCollateral, usdc] };
    const proposal = proposeConfigParts(rt.ctx, { settings, next, scUtxo: sc.utxo, signers, now: em.time });
    await rt.send("deployer", proposal, ["c1", "c2"]);
    em.advanceTo({ time: proposal.nextApply + 61_000 });
    settings = (await readConfig(em, rt.scripts))!;
    await rt.send("deployer", applyConfigParts(rt.ctx, { settings, scUtxo: sc.utxo, signers, now: em.time }), ["c1", "c2"]);

    // A market in it, and mm's YES ask on its book.
    settings = (await readConfig(em, rt.scripts))!;
    const seed = (await wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
    const create = createMarketParts(rt.ctx, {
      seed,
      settings,
      terms: {
        questionHash: "cd".repeat(32),
        collateral: usdc,
        unit: 1_000_000n,
        ...marketTimeline(settings.datum.current, em.time, { ttlMs: 60_000, tradingMs: 600_000 }),
        resolver: { kind: "single", credential: { kind: "key", hash: wallets.resolver.pkh } },
        creator: wallets.creator.address,
      },
      now: em.time,
      ttlMs: 60_000,
    });
    await rt.send("creator", create, ["resolver"]);
    const md = (await getMarket(em, rt.scripts, create.marketId))!;
    await rt.send("mm", mintSetParts(rt.ctx, { market: md, settings: settings.utxo, pools: [], k: 1n, now: em.time, ttlMs: 60_000 }));
    const yes = { policy: rt.scripts.pool.hash, name: yesName(create.marketId) };
    const owner = { kind: "key" as const, hash: wallets.mm.pkh };
    await rt.send("mm", placeOrderParts(rt.ctx, { owner, offer: yes, amount: 1n, ask: usdc, price: { num: 500_000n, den: 1n }, market: md.datum, now: em.time }));

    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(" ")));
    await runVerdictCommand("stats", ["--json"]);
    expect(JSON.parse(out.join("\n")).orders).toEqual({ live: 1, asks: 1, bids: 0 });
    expect(vi.mocked(runtimeFromEnv)).toHaveBeenLastCalledWith(undefined, expect.any(Function), { readOnly: true });
  }, 120_000);
});

describe("keeper commands (emulator)", () => {
  it("resolver-run proposes the observed answer and guardian-watch checks it", async () => {
    await ready();
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
    const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
    for (const r of ["creator", "resolver", "g1"] as const) em.fund(wallets[r].address, { lovelace: 300_000_000n });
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
    vi.mocked(runtimeFromEnv).mockResolvedValue(rt);

    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(" ")));
    const run = async (...argv: string[]) => {
      out.length = 0;
      await runVerdictCommand(argv[0]!, argv.slice(1));
      return out.join("\n");
    };

    // "ADA/USD at or above 0.1250 at the cutoff?", observed at the cutoff on a whole minute.
    const created = await run("market-create", "--ada-usd", "0.1250", "--trading", "2m", "--resolution", "10m", "--unit", "1000000");
    const id = /Created market ([0-9a-f]{64})/.exec(created)![1]!;
    const doc = vi.mocked(recordQuestion).mock.calls.at(-1)![1] as QuestionDoc;
    const md = (await getMarket(em, rt.scripts, id))!.datum;
    expect(md.cutoff % 60_000).toBe(0);
    expect(md.resolveAfter).toBe(md.cutoff);
    expect(adaUsdTerms(doc)).toEqual({ threshold: "0.1250", observeAt: md.cutoff });
    expect(md.questionHash).toBe(createHash("sha256").update(questionText(doc)).digest("hex"));
    await expect(run("market-create", "--ada-usd", "abc")).rejects.toThrow(/--ada-usd takes a threshold/);
    // The keepers read it from a temporary questions file.
    const file = join(mkdtempSync(join(tmpdir(), "verdict-q-")), "devnet.questions.json");
    writeFileSync(file, JSON.stringify([doc]));
    vi.mocked(questionsPath).mockReturnValue(file);
    const cutoff = md.cutoff;

    // Before resolve_after the resolver has nothing to do.
    expect(await run("resolver-run")).toMatch(/resolver \(resolver\): nothing to do/);
    em.advanceTo({ time: cutoff + 2 * 60_000 });
    expect(await run("resolver-run", "--dry-run")).toMatch(/would propose Yes on /);
    expect((await getMarket(em, rt.scripts, id))!.datum.status.kind).toBe("Open");
    const proposed = await run("resolver-run");
    expect(proposed).toMatch(/resolver \(resolver\): propose Yes on /);
    expect(proposed).toMatch(/tx: [0-9a-f]{64}/);
    expect((await getMarket(em, rt.scripts, id))!.datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });
    // The guardian sees the same prices and agrees.
    expect(await run("guardian-watch", "--veto")).toMatch(/guardian \(g1\+g2\): agrees Yes on /);
  }, 120_000);
});
