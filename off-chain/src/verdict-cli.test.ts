// The venue and keeper commands of verdict-cli.ts on the TxEmulator:
// `runtimeFromEnv` is replaced by an emulator runtime (deployed by `deployOn`),
// so the commands run exactly as from the shell, with no network access and
// nothing written under deployments/ (the keepers read a temporary questions
// file, or the chain through a stubbed `get`, and a stubbed price source).

import { ready } from "@cardano-sdk/crypto";
import { MeshWallet, TxBuilder } from "@meshsdk/core";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type Connection,
  deployOn,
  questionsPath,
  recordQuestion,
  type Role,
  roleWallets,
  runtimeFromEnv,
  runtimeOn,
  type VerdictRuntime,
} from "./deploy-node.js";
import { adaUsdTerms } from "./keepers/ada-usd.js";
import type { ChainProvider } from "./node.js";
import { fmtPrice, parseArgs, parseOutRef, parsePrice, plainRouteError, runVerdictCommand } from "./verdict-cli.js";
import {
  type Action,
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
  quantityOf,
  type QuestionDoc,
  questionText,
  readCommittee,
  readConfig,
  sameAssetClass,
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

  it("states every collateral amount of a route error in tUSD, and leaves other errors as they are", () => {
    const plain = (msg: string, floor?: string) => (plainRouteError(new Error(msg), "tUSD", floor) as Error).message;
    expect(plain("No route sells 1 No at or above 1000000/20 per token: book: the No bids buy 0 of 1; burn: the Yes asks cost 1000000, at least the 1000000 the sets pay")).toBe(
      "No route sells 1 No at or above 0.05 tUSD per token: book: the No bids buy 0 of 1; burn: the Yes asks cost 1 tUSD, at least the 1 tUSD the sets pay",
    );
    expect(plain("No route sells 2 Yes at or above 1000000/20 per token: book: outside the price limit (20000); burn: Pools hold 1500000, short of the 2000000 owed", "the floor")).toBe(
      "No route sells 2 Yes: book: outside the price limit (0.02 tUSD in all); burn: Pools hold 1.5 tUSD, short of the 2 tUSD owed (the floor)",
    );
    expect(plain("No route buys 3 No at or below 2100000/3 per token: book: the No asks sell 1 of 3; mint: outside the price limit (2250000)")).toBe(
      "No route buys 3 No at or below 0.7 tUSD per token: book: the No asks sell 1 of 3; mint: outside the price limit (2.25 tUSD in all)",
    );
    const other = new Error("Sell a positive quantity");
    expect(plainRouteError(other, "tUSD")).toBe(other);
  });
});

describe("argument parsing", () => {
  it("reads --flag=value, and refuses a value on a flag that takes none, a missing value, a repeat and an option the command does not take", () => {
    expect(parseArgs(["m", "yes", "5", "--max-price=0.60", "--as=bob", "--network=preview"], "buy")).toEqual({
      args: ["m", "yes", "5"],
      flags: { "max-price": "0.60", as: "bob", network: "preview" },
    });
    expect(parseArgs(["m", "yes", "5", "--max-price", "0.60", "--ttl", "5m"], "buy").flags).toEqual({ "max-price": "0.60", ttl: "5m" });
    // A flag that takes no value never swallows the next argument.
    expect(parseArgs(["--dry-run", "now"], "resolver-run")).toEqual({ args: ["now"], flags: { "dry-run": true } });
    expect(() => parseArgs(["--dry-run=true"], "resolver-run")).toThrow(/--dry-run takes no value/);
    expect(() => parseArgs(["m", "yes", "1", "--max-price"], "buy")).toThrow(/--max-price needs a value/);
    expect(() => parseArgs(["m", "yes", "1", "--max-price="], "buy")).toThrow(/--max-price needs a value/);
    expect(() => parseArgs(["m", "yes", "1", "--max-price", "--as", "bob"], "buy")).toThrow(/--max-price needs a value/);
    expect(() => parseArgs(["m", "yes", "1", "--min-price", "0.5"], "buy")).toThrow(/Unknown option --min-price for buy/);
    expect(() => parseArgs(["m", "1", "--as", "alice", "--as", "bob"], "market-mint")).toThrow(/--as is given twice/);
    // A command that acts as fixed roles, or only reads, refuses --as rather than ignoring it.
    expect(() => parseArgs(["--as", "alice"], "markets")).toThrow(/^markets takes no --as: it only reads$/);
    expect(() => parseArgs(["usdcx", "--as", "alice"], "collateral-allow")).toThrow(/^collateral-allow takes no --as: the committee \(c1 \+ c2\) signs and the deployer pays$/);
    for (const c of ["dispute-deploy", "dao-deploy", "attest-deploy"]) expect(() => parseArgs(["--as", "bob"], c)).toThrow(new RegExp(`^${c} takes no --as: `));
    expect(() => parseArgs(["--frobnicate"])).toThrow(/Unknown option --frobnicate/);
  });
});

/** Verdict deployed on a fresh emulator, `funded` roles holding ADA, and the CLI's runtime pointed at it. */
async function emulatorRuntime(funded: Role[]) {
  await ready();
  const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
  const provider = em as unknown as ChainProvider;
  const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
  const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
  em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
  for (const r of funded) em.fund(wallets[r].address, { lovelace: 500_000_000n });
  const conn: Connection = { network: "devnet", provider, networkInput: "preprod", builder, wallets, now: async () => em.time, waitFor: async () => {} };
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
  return { em, rt, wallets, run };
}

/** The CIP-20 lines of every transaction `rt` sends from now on, by hash, as a provider serves them. */
function recordMessages(rt: VerdictRuntime): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const send = rt.send;
  rt.send = async (payer, actions, signers) => {
    const built = await send(payer, actions, signers);
    const parts = ([actions].flat() as unknown[]).flatMap((a) => (a && typeof a === "object" && "parts" in a ? (a as { parts: unknown[] }).parts : [a]));
    for (const p of parts.flat(4) as { kind?: string; metadataLabel?: string; value?: { value: [unknown, { value: { value: string }[] }][] } }[]) {
      if (p?.kind === "metadata" && p.metadataLabel === "674") out.set(built.txHash, p.value!.value[0]![1].value.map((x) => x.value));
    }
    return built;
  };
  return out;
}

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
    expect(bought).toMatch(/^ {2}fill [0-9a-f]{64}#\d+: takes 2 YES, gives 1\.24 tUSD$/m);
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
    expect(await run("order-cancel", ref)).toMatch(/^Cancelled [0-9a-f]{64}#\d+ as mm: 1\.05 tUSD offered and 0 NO of proceeds returned\./);
    expect(await listOrders(em, rt.scripts, { marketId: id })).toHaveLength(4);
    await expect(run("order-cancel", ref)).rejects.toThrow(/not an open order/);
    expect((await getMarket(em, rt.scripts, id))?.datum.status.kind).toBe("Open");
  }, 120_000);
});

describe("venue limits and expiry (emulator)", () => {
  it("buy pays at most the unit per token without --max-price; a bid at the unit is refused; faucet, order and cancel transactions expire", async () => {
    const { em, rt, wallets, run } = await emulatorRuntime(["creator", "mm", "alice"]);
    const sends = vi.spyOn(rt, "send");
    const expiresSoon = () => {
      const w = (sends.mock.calls.at(-1)![1] as Action).window;
      return w.until !== undefined && w.until <= em.time + 120_000;
    };
    for (const r of ["mm", "alice"] as const) {
      await run("faucet", "100000000", "--to", r);
      expect(expiresSoon()).toBe(true);
    }
    const settings = (await readConfig(em, rt.scripts))!;
    const seed = (await wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
    const create = createMarketParts(rt.ctx, {
      seed,
      settings,
      terms: {
        questionHash: "ce".repeat(32),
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
    const tusd = async () => (await wallets.alice.wallet.getUtxos()).reduce((s, u) => s + quantityOf(u, rt.scripts.testUsd.unit), 0n);

    // mm asks 900 tUSD for one YES of a market whose tokens pay 1 tUSD at most, and bids 0.001 for a NO.
    await run("market-mint", id, "1", "--as", "mm");
    const ask = await run("order-place", id, "yes", "ask", "1", "900");
    expect(expiresSoon()).toBe(true);
    await expect(run("order-place", id, "no", "bid", "1", "1")).rejects.toThrow(/A bid must be below the unit/);
    await expect(run("order-place", id, "no", "bid", "1", "1.5")).rejects.toThrow(/A bid must be below the unit/);
    await run("order-place", id, "no", "bid", "1", "0.001");
    const start = await tusd();
    await expect(run("buy", id, "yes", "1", "--max-price=0.60", "--as", "alice")).rejects.toThrow(/No route buys 1 Yes/);
    // Minting a set (1.005) and selling its NO for 0.001 costs 1.004: more than a YES can pay.
    // The error states the limit and each route in tUSD, not as ratios of base units.
    await expect(run("buy", id, "yes", "1", "--as", "alice")).rejects.toThrow(
      /^No route buys 1 Yes at or below 1 tUSD per token: book: the Yes asks sell 0 of 1; mint: outside the price limit \(1\.004 tUSD in all\)$/,
    );
    expect(await tusd()).toBe(start);
    expect(positionsOf(await wallets.alice.wallet.getUtxos(), rt.scripts, id).yes).toBe(0n);
    // An explicit limit above the unit takes the mint route, never the 900 tUSD ask.
    expect(await run("buy", id, "yes", "1", "--max-price", "1.01", "--as", "alice")).toMatch(/route mint: 1\.004 tUSD/);
    expect(start - (await tusd())).toBe(1_004_000n);

    const ref = /order ([0-9a-f]{64}#\d+)/.exec(ask)![1]!;
    await run("order-cancel", ref);
    expect(expiresSoon()).toBe(true);
  }, 120_000);
});

describe("sell's default floor (emulator)", () => {
  it("without --min-price a sell takes at least a twentieth of the unit per token, and says so; --min-price sells lower", async () => {
    const { em, rt, wallets, run } = await emulatorRuntime(["creator", "mm", "alice"]);
    for (const r of ["mm", "alice"] as const) await run("faucet", "100000000", "--to", r);
    const settings = (await readConfig(em, rt.scripts))!;
    const seed = (await wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
    const create = createMarketParts(rt.ctx, {
      seed,
      settings,
      terms: {
        questionHash: "cf".repeat(32),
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
    const held = async () => positionsOf(await wallets.alice.wallet.getUtxos(), rt.scripts, id);

    // alice holds 2 YES; the only bid for YES is a dust bid of 0.001 tUSD, and no NO is offered (no burn route).
    await run("market-mint", id, "2", "--as", "alice");
    await run("order-place", id, "yes", "bid", "2", "0.001");
    // The floor is stated once, in tUSD; the route outside it says what it would pay, in tUSD too.
    await expect(run("sell", id, "yes", "1", "--as", "alice")).rejects.toThrow(
      /^No route sells 1 Yes: book: outside the price limit \(0\.001 tUSD in all\); burn: the No asks sell 0 of 1 \(without --min-price a sell takes at least 0\.05 tUSD per token \(a twentieth of the unit\); pass --min-price to sell lower\)$/,
    );
    expect(await held()).toEqual({ yes: 2n, no: 2n });
    // Asked for, the dust price is taken, and the default is not mentioned.
    const low = await run("sell", id, "yes", "1", "--min-price", "0.001", "--as", "alice");
    expect(low).toMatch(/route book: 0\.001 tUSD/);
    expect(low).not.toMatch(/without --min-price/);
    expect(await held()).toEqual({ yes: 1n, no: 2n });
    // A bid above the floor sells without --min-price, and the output states the floor it applied.
    await run("order-place", id, "yes", "bid", "1", "0.4");
    const fair = await run("sell", id, "yes", "1", "--as", "alice");
    expect(fair).toMatch(/route book: 0\.4 tUSD/);
    expect(fair).toMatch(/\(without --min-price a sell takes at least 0\.05 tUSD per token \(a twentieth of the unit\); pass --min-price to sell lower\)/);
    expect(await held()).toEqual({ yes: 0n, no: 2n });
  }, 120_000);
});

describe("amounts in the CLI's output (emulator)", () => {
  it("gives collateral in tUSD and lovelace in ADA: faucet, markets, orders, fills, a route's reason, redeem and sweep", async () => {
    const { em, rt, wallets, run } = await emulatorRuntime(["creator", "resolver", "mm", "alice"]);
    expect(await run("faucet", "100000000", "--to", "mm")).toMatch(/^Minted 100 tUSD \(100000000 base units\) to addr_test1[0-9a-z]+\.\n {2}tx: [0-9a-f]{64}$/);
    await run("faucet", "100000000", "--to", "alice");
    const settings = (await readConfig(em, rt.scripts))!;
    const seed = (await wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
    const create = createMarketParts(rt.ctx, {
      seed,
      settings,
      terms: {
        questionHash: "d0".repeat(32),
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

    // alice and mm mint 3 sets between them: 3.015 tUSD with the mint fee.
    await run("market-mint", id, "2", "--as", "alice");
    await run("market-mint", id, "1", "--as", "mm");
    expect(await run("markets")).toContain("\n  unit 1 tUSD, locked 3.015 tUSD in 1 pool(s)\n");

    // mm asks the whole unit for a YES: buying it to burn a set with alice's NO pays her nothing.
    const ask = await run("order-place", id, "yes", "ask", "1", "1");
    expect(ask).toMatch(/; \d+(\.\d+)? ADA locked$/);
    await expect(run("sell", id, "no", "1", "--min-price", "0.01", "--as", "alice")).rejects.toThrow(
      /^No route sells 1 No at or above 0\.01 tUSD per token: book: the No bids buy 0 of 1; burn: the Yes asks cost 1 tUSD, at least the 1 tUSD the sets pay$/,
    );
    // With a NO bid the book sells; the fill and the burn route's reason are in tUSD too.
    await run("order-place", id, "no", "bid", "1", "0.3");
    const sold = await run("sell", id, "no", "1", "--as", "alice");
    expect(sold).toContain("\n  route book: 0.3 tUSD (0.3 per token), 0 ADA left in outputs\n");
    expect(sold).toMatch(/^ {2}fill [0-9a-f]{64}#\d+: takes 0\.3 tUSD, gives 1 NO$/m);
    expect(sold).toContain("\n  (burn: the Yes asks cost 1 tUSD, at least the 1 tUSD the sets pay)");
    const ref = /order ([0-9a-f]{64}#\d+)/.exec(ask)![1]!;
    expect(await run("order-cancel", ref)).toMatch(/^Cancelled [0-9a-f]{64}#\d+ as mm: 1 YES offered and 0 tUSD of proceeds returned\./);

    // Yes wins: alice's 2 YES pay 2 tUSD and her NO nothing.
    const md = (await getMarket(em, rt.scripts, id))!.datum;
    em.advanceTo({ time: md.resolveAfter + 1000 });
    await run("market-propose", id, "yes");
    const proposed = (await getMarket(em, rt.scripts, id))!.datum.status;
    em.advanceTo({ time: (proposed as { finalizeAfter: number }).finalizeAfter + 1000 });
    expect(await run("market-redeem", id, "--as", "alice")).toMatch(/^Redeemed 2 YES \+ 1 NO for 2 tUSD as alice\./);
    // After the claim deadline mm's YES is forfeit: the 1.015 tUSD left is split, 30% to the creator.
    em.advanceTo({ time: md.claimDeadline + 1000 });
    expect(await run("market-sweep", id)).toMatch(/^Swept [0-9a-f]{64}: 0\.7105 tUSD to the protocol, 0\.3045 tUSD to the creator\.\n/);
  }, 120_000);
});

describe("amounts in the CLI's errors (emulator)", () => {
  it("market-burn says how many sets the role holds; order-place checks --min-fill in tokens, for a bid as for an ask", async () => {
    const { em, rt, wallets, run } = await emulatorRuntime(["creator", "mm", "alice"]);
    await run("faucet", "100000000", "--to", "alice");
    const settings = (await readConfig(em, rt.scripts))!;
    const seed = (await wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
    const create = createMarketParts(rt.ctx, {
      seed,
      settings,
      terms: {
        questionHash: "d1".repeat(32),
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

    // One set minted: burning three is refused for the sets alice holds, the cause, not for the pools' shortfall.
    await run("market-mint", id, "1", "--as", "alice");
    await expect(run("market-burn", id, "3", "--as", "alice")).rejects.toThrow(
      new RegExp(`^alice holds 1 complete set\\(s\\) of ${id.slice(0, 16)}… \\(1 YES, 1 NO\\); burning 3 set\\(s\\) needs 3\\.$`),
    );
    expect(await run("market-burn", id, "1", "--as", "alice")).toMatch(/^Burned 1 set\(s\) of /);

    // A bid's min fill goes to the order in tUSD (4 × 0.35 here); the bound is stated in the tokens typed.
    await expect(run("order-place", id, "no", "bid", "3", "0.35", "--min-fill", "4")).rejects.toThrow(
      /^--min-fill counts tokens and must be within 1\.\.3 \(the order's quantity\); got 4$/,
    );
    await expect(run("order-place", id, "yes", "ask", "1", "0.5", "--min-fill", "2")).rejects.toThrow(
      /^--min-fill counts tokens and must be within 1\.\.1 \(the order's quantity\); got 2$/,
    );
    expect(await listOrders(em, rt.scripts, { marketId: id })).toEqual([]);
  }, 120_000);
});

describe("commands before a deployment (emulator)", () => {
  it("market-create and collateral-allow say to deploy when S_M or S_C is not on chain", async () => {
    const { em, rt, run } = await emulatorRuntime([]);
    // A provider that finds nothing at any address, as on a network with no deployment.
    const empty = new Proxy(em, {
      get: (t, k) => (k === "fetchAddressUTxOs" ? async () => [] : (Reflect.get(t, k) as unknown)),
    }) as unknown as ChainProvider;
    vi.mocked(runtimeFromEnv).mockResolvedValue({ ...rt, provider: empty });
    await expect(run("market-create", "Q?")).rejects.toThrow(/^S_M is not on chain: deploy before this$/);
    await expect(run("collateral-allow", "ab".repeat(28) + "55534441")).rejects.toThrow(/^S_M or S_C is not on chain: deploy before this$/);
  }, 120_000);
});

describe("collateral-allow (emulator)", () => {
  it("applies only the proposal it makes: the current config plus that asset", async () => {
    const { em, rt, run } = await emulatorRuntime([]);
    const unitA = "ab".repeat(28) + "55534441";
    const unitB = "cd".repeat(28) + "55534442";
    const config = async () => (await readConfig(em, rt.scripts))!;
    const allows = async (unit: string) =>
      (await config()).datum.current.allowedCollateral.some((c) => sameAssetClass(c, { policy: unit.slice(0, 56), name: unit.slice(56) }));

    expect(await run("collateral-allow", unitA)).toMatch(/proposed allowing/);
    expect(await run("collateral-allow", unitA)).toMatch(/is proposed; it can be applied from/);
    em.advanceTo({ time: (await config()).datum.nextApply! + 61_000 });
    expect(await run("collateral-allow", unitA)).toMatch(/allowed .* as market collateral/);
    expect(await allows(unitA)).toBe(true);

    // A pending proposal that adds unitB and also raises the mint fee is not collateral-allow's to apply.
    const s = await config();
    const sc = (await readCommittee(em, rt.scripts))!;
    const signers = [rt.wallets.c1.pkh, rt.wallets.c2.pkh];
    const cur = s.datum.current;
    const next = { ...cur, mintFeeBps: 100, allowedCollateral: [...cur.allowedCollateral, { policy: unitB.slice(0, 56), name: unitB.slice(56) }] };
    const p = proposeConfigParts(rt.ctx, { settings: s, next, scUtxo: sc.utxo, signers, now: em.time });
    await rt.send("deployer", p, ["c1", "c2"]);
    em.advanceTo({ time: p.nextApply + 61_000 });
    await expect(run("collateral-allow", unitB)).rejects.toThrow(
      /^S_M has another proposal pending \(it adds .* but changes more\); apply or replace that one before proposing another$/,
    );
    expect((await config()).datum.current.mintFeeBps).toBe(cur.mintFeeBps);
    expect(await allows(unitB)).toBe(false);
    // The committee can still apply it deliberately.
    await rt.send("deployer", applyConfigParts(rt.ctx, { settings: await config(), scUtxo: sc.utxo, signers, now: em.time }), ["c1", "c2"]);
    expect((await config()).datum.current.mintFeeBps).toBe(100);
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
    await expect(run("resolver-run", "--dry-run=true")).rejects.toThrow(/--dry-run takes no value/);
    expect((await getMarket(em, rt.scripts, id))!.datum.status.kind).toBe("Open");
    expect(await run("resolver-run", "--dry-run")).toMatch(/would propose Yes on /);
    expect((await getMarket(em, rt.scripts, id))!.datum.status.kind).toBe("Open");
    const proposed = await run("resolver-run");
    expect(proposed).toMatch(/resolver \(resolver\): propose Yes on /);
    expect(proposed).toMatch(/tx: [0-9a-f]{64}/);
    expect((await getMarket(em, rt.scripts, id))!.datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });
    // The guardian sees the same prices and agrees.
    expect(await run("guardian-watch", "--veto")).toMatch(/guardian \(g1\+g2\): agrees Yes on /);
  }, 120_000);

  it("guardian-watch keeps a question it found on chain for later rounds, and finds another through its beacon's minting transaction", async () => {
    const { em, rt, run } = await emulatorRuntime(["creator", "resolver", "g1"]);
    // No questions file: the guardian finds the questions on chain.
    vi.mocked(questionsPath).mockReturnValue(join(mkdtempSync(join(tmpdir(), "verdict-q-")), "devnet.questions.json"));
    const messages = recordMessages(rt);
    const minted = new Map<string, string>();
    const urls: string[] = [];
    // The provider serves each transaction's CIP-20 message, and which transaction minted the beacons in `minted`.
    Object.assign(em, {
      get: async (url: string) => {
        urls.push(url);
        const meta = /^txs\/([0-9a-f]{64})\/metadata$/.exec(url);
        if (meta) return messages.has(meta[1]!) ? [{ label: "674", json_metadata: { msg: messages.get(meta[1]!) } }] : [];
        const asset = /^assets\/([0-9a-f]+)$/.exec(url);
        if (asset && minted.has(asset[1]!)) return { asset: asset[1], initial_mint_tx_hash: minted.get(asset[1]!) };
        throw Object.assign(new Error("Request failed with status code 404"), { response: { status: 404 } });
      },
    });
    const create = async (threshold: string) => {
      const out = await run("market-create", "--ada-usd", threshold, "--trading", "2m", "--resolution", "10m", "--unit", "1000000");
      return { id: /Created market ([0-9a-f]{64})/.exec(out)![1]!, tx: /tx: ([0-9a-f]{64})/.exec(out)![1]! };
    };

    // Round 1: market A is open, written last by its creation, whose message names its question.
    const a = await create("0.1250");
    expect(await run("guardian-watch")).toMatch(/guardian \(g1\+g2\): nothing to do/);
    expect(urls).toContain(`txs/${a.tx}/metadata`);
    // Market B, whose beacon's minting transaction the provider serves (it does not for A).
    const b = await create("0.1200");
    minted.set(rt.scripts.outcome.hash + b.id, b.tx);
    em.advanceTo({ time: (await getMarket(em, rt.scripts, b.id))!.datum.cutoff + 2 * 60_000 });
    // Both proposed No with no message: neither market's last transaction names its question now.
    for (const m of [a, b]) await run("market-propose", m.id, "no");

    // Round 2: A's question is the one round 1 kept; B's is read from its creation, found through the beacon.
    urls.length = 0;
    const out = await run("guardian-watch", "--veto");
    expect(out).not.toMatch(/ALERT|skip/);
    for (const m of [a, b]) expect(out).toMatch(new RegExp(`guardian \\(g1\\+g2\\): veto Yes on ${m.id.slice(0, 16)}`));
    expect(urls).toContain(`assets/${rt.scripts.outcome.hash}${b.id}`);
    expect(urls).toContain(`txs/${b.tx}/metadata`);
    expect(urls).not.toContain(`assets/${rt.scripts.outcome.hash}${a.id}`);
    for (const m of [a, b]) expect((await getMarket(em, rt.scripts, m.id))!.datum.status).toMatchObject({ kind: "Disputed", proposed: "No" });
  }, 120_000);

  it("guardian-watch alerts on a proposal whose question it could not look up because every metadata read failed", async () => {
    const { em, rt, run } = await emulatorRuntime(["creator", "resolver", "g1"]);
    // No questions file: the market reads as created elsewhere.
    vi.mocked(questionsPath).mockReturnValue(join(mkdtempSync(join(tmpdir(), "verdict-q-")), "devnet.questions.json"));
    // The provider names the beacon's minting transaction, but answers every metadata read with a server error.
    const minted = new Map<string, string>();
    const urls: string[] = [];
    Object.assign(em, {
      get: async (url: string) => {
        urls.push(url);
        const asset = /^assets\/([0-9a-f]+)$/.exec(url);
        if (asset && minted.has(asset[1]!)) return { asset: asset[1], initial_mint_tx_hash: minted.get(asset[1]!) };
        const status = /^txs\/[0-9a-f]{64}\/metadata$/.test(url) ? 500 : 404;
        throw Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });
      },
    });
    // A threshold no other test uses, so no question kept from an earlier test answers for it.
    const created = await run("market-create", "--ada-usd", "0.1310", "--trading", "2m", "--resolution", "10m", "--unit", "1000000");
    const id = /Created market ([0-9a-f]{64})/.exec(created)![1]!;
    minted.set(rt.scripts.outcome.hash + id, /tx: ([0-9a-f]{64})/.exec(created)![1]!);
    em.advanceTo({ time: (await getMarket(em, rt.scripts, id))!.datum.cutoff + 2 * 60_000 });
    await run("market-propose", id, "no");

    // The question may be an ADA/USD one the guardian must check: an alert, not a skip, and no veto.
    const out = await run("guardian-watch", "--veto");
    expect(out).toMatch(new RegExp(`ALERT guardian \\(g1\\+g2\\): cannot check on ${id.slice(0, 16)}… \\(no published question document\\)`));
    expect(out).not.toMatch(/skip/);
    expect(urls.filter((u) => u.endsWith("/metadata")).length).toBeGreaterThanOrEqual(2);
    expect((await getMarket(em, rt.scripts, id))!.datum.status).toMatchObject({ kind: "Proposed", outcome: "No" });
  }, 120_000);
});
