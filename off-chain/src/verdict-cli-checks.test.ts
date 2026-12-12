// The mistakes a newcomer makes with the CLI, run as from the shell on the
// TxEmulator: an argument past a command's last one, a command run in the
// wrong phase, as the wrong role or without the funds, a market id typed
// short, numbers that are not whole, options a rerun would drop. Each is
// refused before anything is built, in the market's terms (its deadlines, its
// roles, tUSD and ADA), with what to do next. Also help, the output that
// names amounts and windows, and the commands that run without MNEMONIC.
// Records go to a temporary directory, so nothing is written under deployments/.

import { ready } from "@cardano-sdk/crypto";
import { MeshWallet, TxBuilder } from "@meshsdk/core";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  type Connection,
  deployFromEnv,
  deployOn,
  type Role,
  roleWallets,
  runtimeFromEnv,
  runtimeOn,
  type VerdictRuntime,
} from "./deploy-node.js";
import type { ChainProvider } from "./node.js";
import { runVerdictCommand, VERDICT_COMMANDS } from "./verdict-cli.js";
import { checkArity, commandHelp, helpText, USAGE } from "./cli-usage.js";
import {
  createMarketParts,
  faucetParts,
  getMarket,
  listOrders,
  marketTimeline,
  positionsOf,
  readConfig,
} from "./verdict/index.js";

const { DIR } = vi.hoisted(() => {
  // vi.mock is hoisted above the imports, so the directory is made here.
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  return { DIR: fs.mkdtempSync(path.join(os.tmpdir(), "verdict-cli-checks-")) };
});

vi.mock("./deploy-node.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./deploy-node.js")>();
  return {
    ...actual,
    DEPLOYMENTS_DIR: DIR,
    runtimeFromEnv: vi.fn(),
    deployFromEnv: vi.fn(),
    deploymentPath: (n: string) => actual.deploymentPath(n, DIR),
    questionsPath: (n: string) => actual.questionsPath(n, DIR),
    recordQuestion: (n: string, q: string) => actual.recordQuestion(n, q, DIR),
    loadRecord: (n: string) => actual.loadRecord(n, DIR),
  };
});

// Both price sources answer 0.13 USD.
vi.mock("./keepers/ada-usd.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./keepers/ada-usd.js")>();
  return { ...actual, observe: vi.fn(async () => ({ kraken: 0.13, coinbase: 0.13 })) };
});

afterEach(() => {
  vi.restoreAllMocks();
});

const short = (id: string) => `${id.slice(0, 16)}…`;
const ISO = "\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z";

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
  return { em, rt, wallets, run, out };
}

/** A tUSD market with a 1 tUSD unit, created directly; its windows default to the config's minimums. */
async function unitMarket(rt: VerdictRuntime, em: TxEmulator, q: string, tradingMs = 600_000) {
  const settings = (await readConfig(em, rt.scripts))!;
  const seed = (await rt.wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
  const create = createMarketParts(rt.ctx, {
    seed,
    settings,
    terms: {
      questionHash: q.repeat(32),
      collateral: { policy: rt.scripts.testUsd.hash, name: "74555344" },
      unit: 1_000_000n,
      ...marketTimeline(settings.datum.current, em.time, { ttlMs: 60_000, tradingMs }),
      resolver: { kind: "single", credential: { kind: "key", hash: rt.wallets.resolver.pkh } },
      creator: rt.wallets.creator.address,
    },
    now: em.time,
    ttlMs: 60_000,
  });
  await rt.send("creator", create, ["resolver"]);
  return (await getMarket(em, rt.scripts, create.marketId))!;
}

describe("an argument past a command's last one", () => {
  it("is refused before anything runs, with the option it was likely meant for", async () => {
    const id = "ab".repeat(32);
    const refused = async (argv: string[], message: RegExp) => {
      await expect(runVerdictCommand(argv[0]!, argv.slice(1))).rejects.toThrow(message);
    };
    // The price typed without --max-price: before, the buy went through at up to the unit per token.
    await refused(["buy", id, "yes", "1", "0.30", "--as", "alice"], /^Unexpected argument 0\.30 \(did you mean --max-price 0\.30\?\)\nusage: buy <marketId> yes\|no <qty> \[--max-price p\] \[--as role\]$/);
    await refused(["sell", id, "no", "2", "0.4"], /^Unexpected argument 0\.4 \(did you mean --min-price 0\.4\?\)/);
    await refused(["mm-quote", id, "0.6"], /^Unexpected argument 0\.6 \(did you mean --mid 0\.6\?\)/);
    // A role typed without --to or --as: before, the deployer got the tUSD, and alice staked instead of the resolver.
    await refused(["faucet", "1000000", "alice"], /^Unexpected argument alice \(did you mean --to alice\?\)/);
    await refused(["dao-stake", "100", "resolver"], /^Unexpected argument resolver \(did you mean --as resolver\?\)/);
    await refused(["market-mint", id, "1", "2"], /^Unexpected argument 2\nusage: market-mint <marketId> <k> \[--as role\]$/);
    // An unquoted question: before, the market's question was its opening word.
    await refused(["market-create", "Will", "it", "rain?"], /^market-create takes the question as one argument: quote it, as in market-create "Will it rain\?"$/);
    await refused(["market-create", "Which?", "--doc", "q.json"], /^market-create takes a question, --doc or --ada-usd, not two: drop "Which\?" or --doc$/);
    await refused(["market-create", "Which?", "--ada-usd", "0.13"], /not two: drop "Which\?" or --ada-usd$/);
    // A dispute command too.
    await refused(["market-dispute", id, "bob"], /^Unexpected argument bob \(did you mean --as bob\?\)/);
    expect(vi.mocked(runtimeFromEnv)).not.toHaveBeenCalled();
    // A command that takes no --as does not suggest it.
    expect(() => checkArity("markets", ["alice"], {})).toThrow(/^Unexpected argument alice\nusage: markets$/);
  });
});

describe("help", () => {
  it("covers every command, and <command> --help or -h prints its usage with no keys and no network", async () => {
    expect(Object.keys(USAGE).sort()).toEqual([...VERDICT_COMMANDS].sort());
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(" ")));
    await runVerdictCommand("market-mint", ["--help"]);
    await runVerdictCommand("collateral-allow", ["-h"]);
    expect(vi.mocked(runtimeFromEnv)).not.toHaveBeenCalled();
    expect(out[0]).toMatch(/^usage: market-mint <marketId> <k> \[--as role\]\n\n {2}Mint k complete sets/);
    expect(out[0]).toContain("Acts as alice unless --as names another role.");
    expect(out[1]).toMatch(/^usage: collateral-allow usdcx\|wada\|<unit>\n/);
    expect(out[1]).toContain("Takes no --as: the committee (c1 + c2) signs and the deployer pays.");
    // The real defaults: mm-quote's mid is half the unit; order-place without --until lasts until the cutoff.
    const flat = (c: string) => commandHelp(c).replace(/\s+/g, " ");
    expect(flat("mm-quote")).toContain("--mid defaults to half the unit (0.5 for a 1 tUSD unit)");
    expect(flat("order-place")).toContain("Without --until the order lasts until the market's cutoff");
    expect(flat("faucet")).toContain("at most 10000 tUSD (10000000000) per transaction");
    const all = helpText();
    for (const c of VERDICT_COMMANDS) expect(all).toContain(`\n  ${c}`);
    expect(all).toContain("help <command>, or <command> --help, shows one command in full.");
  });
});

describe("the Justfile's market-create", () => {
  it("passes each argument as typed, so an unquoted question reaches the CLI as several and is refused", () => {
    const just = readFileSync(join(import.meta.dirname, "../Justfile"), "utf-8");
    expect(just).toMatch(/\[positional-arguments\]\nmarket-create \*args: _install\n {4}npx tsx src\/cli\.ts market-create "\$@"\n/);
  });
});

describe("numbers, recipients and the faucet's limit (emulator)", () => {
  it("says what a number must be, refuses a recipient that is neither a role nor an address, and states the faucet's limit in tUSD", async () => {
    const { em, rt, run } = await emulatorRuntime(["creator", "alice"]);
    const amount = /^The amount \(tUSD base units: 1000000 is 1 tUSD\) must be a positive whole number; got /;
    for (const bad of ["1.5", "abc", "-5", "0"]) await expect(run("faucet", bad)).rejects.toThrow(amount);
    await expect(run("faucet", "20000000000")).rejects.toThrow(
      /^The faucet mints at most 10000 tUSD \(10000000000 base units\) per transaction; got 20000 tUSD\. Run it more than once for more\.$/,
    );
    await expect(run("faucet", "1000000", "--to", "alcie")).rejects.toThrow(/^--to alcie is neither a role \(deployer, refs, .*, bob\) nor a testnet address \(addr_test1…\)$/);
    await expect(run("faucet", "1000000", "--to", "addr1qx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3n0d3vllmyqwsx5wktcd8cc3sq835lu7drv2xwl2wywfgse35a3x")).rejects.toThrow(
      /nor a testnet address/,
    );
    const m = await unitMarket(rt, em, "e1");
    const id = m.datum.marketId;
    for (const bad of ["abc", "-1", "1.5"]) {
      await expect(run("market-mint", id, bad)).rejects.toThrow(new RegExp(`^k \\(the number of sets\\) must be a positive whole number; got ${bad.replace(".", "\\.")}$`));
    }
    await expect(run("market-create", "Unit?", "--unit", "1.5")).rejects.toThrow(/^--unit \(base units: 1000000 is 1 tUSD\) must be a positive whole number; got 1\.5$/);
    await expect(run("market-create", "Unit?", "--unit", "1")).rejects.toThrow(
      /^--unit is in base units \(6 decimals: 1000000 is 1 tUSD\); it must be even and at least 1000000 \(1\); got 1$/,
    );
    await expect(run("dao-deploy", "--execute", "1.5")).rejects.toThrow(/^--execute must be a positive whole number; got 1\.5$/);
  }, 120_000);
});

describe("market ids (emulator)", () => {
  it("takes the start of an id (8 characters or more), and says what an id is when it is not one", async () => {
    const { em, rt, run } = await emulatorRuntime(["creator", "alice"]);
    await run("faucet", "100000000", "--to", "alice");
    const id = (await unitMarket(rt, em, "e2")).datum.marketId;
    // The keepers print 16 characters; that start is enough.
    expect(await run("market-mint", id.slice(0, 16), "1")).toMatch(new RegExp(`^Minted 1 set\\(s\\) of ${id} as alice\\.`));
    expect(await run("market-mint", id.toUpperCase(), "1")).toMatch(/^Minted 1 set/);
    const hint = "a market id is 64 hex characters; just markets lists them";
    await expect(run("market-propose", "zz", "yes")).rejects.toThrow(`zz is not a market id: ${hint}`);
    await expect(run("market-mint", "abc123", "1")).rejects.toThrow(/^abc123 is too short: give a market id, or its start, 8 characters or more/);
    await expect(run("market-mint", rt.scripts.outcome.hash + id, "1")).rejects.toThrow(/has 120 characters: .* \(this is the beacon's unit: the market id is its last 64\)$/);
    await expect(run("market-mint", "00000000", "1")).rejects.toThrow(/^No market on devnet has an id starting 00000000 \(a market id is 64 hex/);
    await expect(run("market-mint", "00".repeat(32), "1")).rejects.toThrow(/^No market 0{64} on devnet: it was retired, or never created/);
  }, 120_000);
});

describe("the wrong phase, the wrong role and missing funds (emulator)", () => {
  it("are refused before building, in the market's deadlines, naming the role and the tUSD it needs", async () => {
    const { em, rt, run } = await emulatorRuntime(["creator", "resolver", "mm", "alice", "bob", "g1"]);
    for (const r of ["mm", "alice", "bob"]) await run("faucet", "100000000", "--to", r);
    const m = await unitMarket(rt, em, "e3");
    const md = m.datum;
    const id = md.marketId;
    const sends = vi.spyOn(rt, "send");

    // While trading: propose, redeem, sweep, retire and veto are too early, and say when they can run.
    const trading = `Trading is open until ${new Date(md.cutoff).toISOString()}; the resolver can propose from ${new Date(md.resolveAfter).toISOString()} until ${new Date(md.resolutionTimeout).toISOString()}\\.`;
    await expect(run("market-propose", id, "yes")).rejects.toThrow(new RegExp(`^Too early to propose on ${short(id)}\\. ${trading}$`));
    await run("market-mint", id, "2", "--as", "alice");
    await expect(run("market-redeem", id, "--as", "alice")).rejects.toThrow(
      new RegExp(`^The result of ${short(id)} is not final yet\\. ${trading} Redeem once a proposed result is final, or from ${ISO} as Void if no one proposes\\.$`),
    );
    await expect(run("market-sweep", id)).rejects.toThrow(new RegExp(`^Sweep ${short(id)} after its claim deadline, ${ISO}; holders can redeem until then\\. ${trading}$`));
    await expect(run("market-retire", id)).rejects.toThrow(new RegExp(`^Retire ${short(id)} after its claim deadline`));
    await expect(run("market-veto", id)).rejects.toThrow(new RegExp(`^Nothing to veto on ${short(id)}\\. ${trading}$`));

    // The wrong role: the resolver key is resolver's, and the command says so.
    await expect(run("market-propose", id, "yes", "--as", "alice")).rejects.toThrow(
      new RegExp(`^alice is not the resolver of ${short(id)}: its resolver key is resolver's, so pass --as resolver\\.$`),
    );

    // Missing funds and tokens, in tUSD and tokens, with where to get more.
    await expect(run("market-mint", id, "1", "--as", "resolver")).rejects.toThrow(
      /^resolver has 0 tUSD; minting 1 set\(s\) \(1 × the 1 tUSD unit, plus the 0\.005 tUSD mint fee\) needs 1\.005 tUSD\. Mint test tUSD with: just faucet 2000000 --to resolver$/,
    );
    await expect(run("order-place", id, "yes", "ask", "10", "0.62")).rejects.toThrow(new RegExp(`^mm holds 0 free YES of ${short(id)}; asking 10 needs 10\\.$`));
    await expect(run("order-place", id, "no", "bid", "100000", "0.3", "--as", "bob")).rejects.toThrow(
      /^bob has 100 tUSD; bidding for 100000 at 0\.3 needs 30000 tUSD\. Mint test tUSD with: just faucet 10000000000 --to bob \(at most 10000 tUSD per transaction: run it more than once\)$/,
    );
    await expect(run("sell", id, "no", "1", "--as", "creator")).rejects.toThrow(new RegExp(`^creator holds 0 free NO of ${short(id)}; selling 1 needs 1\\.$`));
    await expect(run("mm-quote", id, "--as", "resolver")).rejects.toThrow(
      /^resolver has 0 tUSD; quoting 10 a side \(minting 10 set\(s\) and two bids of 10\) needs 19\.65 tUSD\. Mint test tUSD with: just faucet 20000000 --to resolver$/,
    );
    // Burning more sets than held names the sets, not the pools' shortfall.
    await expect(run("market-burn", id, "5", "--as", "alice")).rejects.toThrow(new RegExp(`^alice holds 2 complete set\\(s\\) of ${short(id)} \\(2 YES, 2 NO\\); burning 5 set\\(s\\) needs 5\\.$`));
    // Tokens in the role's open asks are named: order-cancel returns them.
    await run("market-mint", id, "3", "--as", "mm");
    await run("order-place", id, "yes", "ask", "3", "0.6");
    await expect(run("order-place", id, "yes", "ask", "1", "0.6")).rejects.toThrow(
      new RegExp(`^mm holds 0 free YES of ${short(id)}; asking 1 needs 1\\. 3 more are in its open asks: order-cancel returns them \\(just orders ${id} lists them\\)\\.$`),
    );
    // A route the builder cannot pay for: the shortfall in the role's wallet, in tUSD.
    await expect(run("buy", id, "yes", "1", "--as", "resolver")).rejects.toThrow(
      /^resolver has 0 tUSD; this transaction needs 0\.6 tUSD, fees and deposits included\. Mint test tUSD with: just faucet 1000000 --to resolver$/,
    );
    // And in ADA, for a role with none.
    await expect(run("faucet", "1000000", "--as", "a3")).rejects.toThrow(
      new RegExp(`^a3 has 0 ADA; this transaction needs [\\d.]+ ADA, fees and deposits included\\. Send a3 test ADA \\(${rt.wallets.a3.address}\\), from the deployer or a testnet faucet\\.$`),
    );

    // Past the cutoff: minting and trading say trading closed, and what is left to do.
    em.advanceTo({ time: md.cutoff + 1000 });
    const closed = `Trading on ${short(id)} closed at ${new Date(md.cutoff).toISOString()}`;
    await expect(run("market-mint", id, "1", "--as", "alice")).rejects.toThrow(new RegExp(`^${closed}: no more sets can be minted\\. Trading closed at`));
    await expect(run("buy", id, "yes", "1", "--as", "alice")).rejects.toThrow(
      new RegExp(`^${closed}: the books are closed\\. .* Complete sets can still be burned \\(market-burn\\) until the claim deadline\\.$`),
    );

    // Proposed: redeem says from when, and a second proposal says one is in.
    await run("market-propose", id, "yes");
    const proposed = (await getMarket(em, rt.scripts, id))!.datum.status as { finalizeAfter: number };
    await expect(run("market-redeem", id, "--as", "alice")).rejects.toThrow(
      new RegExp(`^The result of ${short(id)} is not final yet\\. Yes is proposed; it is final after ${ISO} unless it is vetoed or disputed before then\\. Redeem from ${new Date(proposed.finalizeAfter).toISOString()}, if it is not vetoed or disputed before then\\.$`),
    );
    await expect(run("market-propose", id, "no")).rejects.toThrow(new RegExp(`^${short(id)} has a proposal already\\. Yes is proposed`));
    await expect(run("market-arbitrate", id, "no")).rejects.toThrow(new RegExp(`^Nothing to decide on ${short(id)}\\. Yes is proposed`));

    // After the claim deadline: redeem is too late, and retire names the creator's role.
    em.advanceTo({ time: md.claimDeadline + 1000 });
    await expect(run("market-redeem", id, "--as", "alice")).rejects.toThrow(
      new RegExp(`^Positions of ${short(id)} can no longer be redeemed\\. The claim deadline ${ISO} has passed: anyone may sweep what is left \\(market-sweep\\), then the creator may retire the market \\(market-retire\\)\\.$`),
    );
    await expect(run("market-retire", id, "--as", "alice")).rejects.toThrow(
      new RegExp(`^alice is not the creator of ${short(id)}: its creator key is creator's, so pass --as creator\\.$`),
    );
    // The refusals above sent nothing: only the buy and the faucet reached the builder, whose
    // shortfall is reported, and the last is the resolver's real proposal.
    const sentFor = sends.mock.calls.map((c) => c[0]);
    expect(sentFor.filter((r) => r === "resolver" || r === "a3" || r === "creator")).toEqual(["resolver", "a3", "resolver"]);
  }, 180_000);
});

describe("market-create's output (emulator)", () => {
  it("names the unit, the creation fee and every window, says when a window was raised, and reads a --doc with the file named", async () => {
    const { run } = await emulatorRuntime(["creator", "resolver"]);
    const out = await run("market-create", "Ten ms?", "--trading", "10", "--unit", "1000000");
    expect(out).toMatch(/\n {2}unit 1 tUSD \(1000000 base units\): a YES pays it if the result is Yes, a NO if it is No, each half of it if Void; creator paid the 2 ADA creation fee\n/);
    expect(out).toMatch(new RegExp(`\\n {2}trading until ${ISO}; the resolver proposes from ${ISO} until ${ISO}; claim by ${ISO}\\n`));
    expect(out).toMatch(/\n {2}--trading 10ms is shorter than the trading window's minimum on devnet, 10s: the market uses 10s$/);
    // The default unit is 2 tUSD, as the docs say.
    expect(await run("market-create", "Default unit?")).toMatch(/\n {2}unit 2 tUSD \(2000000 base units\)/);

    await expect(run("market-create", "--doc", join(DIR, "missing.json"))).rejects.toThrow(/^--doc .*missing\.json: no such file$/);
    writeFileSync(join(DIR, "bad.json"), "{not json");
    await expect(run("market-create", "--doc", join(DIR, "bad.json"))).rejects.toThrow(
      /^--doc .*bad\.json is not valid JSON \(.*\); a question document is \{"title", "description", "sources", "voidRule"\}$/,
    );
    writeFileSync(join(DIR, "untitled.json"), JSON.stringify({ description: "d" }));
    await expect(run("market-create", "--doc", join(DIR, "untitled.json"))).rejects.toThrow(/untitled\.json: a question document needs a title/);
  }, 120_000);
});

describe("amounts and names in the output (emulator)", () => {
  it("market-mint says what it paid, market-burn what it returned, and markets shows each market's question and resolver", async () => {
    const { run } = await emulatorRuntime(["creator", "resolver", "alice"]);
    await run("faucet", "100000000", "--to", "alice");
    const id = /Created market ([0-9a-f]{64})/.exec(await run("market-create", "Will it rain in Lagos on Friday?", "--unit", "1000000", "--trading", "10m"))![1]!;
    expect(await run("market-mint", id, "2")).toMatch(/\n {2}paid 2\.01 tUSD: 2 × the 1 tUSD unit, plus the 0\.01 tUSD mint fee$/);
    expect(await run("market-burn", id, "1")).toMatch(/\n {2}returned 1 tUSD: 1 × the 1 tUSD unit$/);
    const listing = await run("markets");
    expect(listing).toContain(`${id}  Trading  (Open)\n  question: Will it rain in Lagos on Friday?\n  resolver: key `);
    expect(listing).toMatch(/\n {2}resolver: key [0-9a-f]{12}… \(resolver\)\n/);
    // stats --json names the tUSD amount beside the base units.
    const json = JSON.parse(await run("stats", "--json")) as { locked: string; lockedTusd: string };
    expect(BigInt(json.locked)).toBeGreaterThan(0n);
    expect(Math.round(Number(json.lockedTusd) * 1e6)).toBe(Number(json.locked));
  }, 120_000);
});

describe("a retired market's orders (emulator)", () => {
  it("retire warns of the orders left on its book; orders lists them to cancel; stats counts them; sweep says what is not there", async () => {
    const { em, rt, run } = await emulatorRuntime(["creator", "mm"]);
    await run("faucet", "100000000", "--to", "mm");
    const md = (await unitMarket(rt, em, "e4")).datum;
    const id = md.marketId;
    await run("market-mint", id, "2", "--as", "mm");
    await run("order-place", id, "yes", "ask", "2", "0.6");
    em.advanceTo({ time: md.claimDeadline + 1000 });
    expect(await run("market-sweep", id)).toMatch(/^Swept /);
    await expect(run("market-sweep", id)).rejects.toThrow(new RegExp(`^Nothing to sweep: ${id} has no pools left \\(swept already, or no set was ever minted\\)$`));
    expect(await run("market-retire", id)).toMatch(
      new RegExp(`^Retired ${id}\\.\\n {2}tx: [0-9a-f]{64}\\n {2}1 order\\(s\\) on its book still hold funds: their owners take them back with order-cancel \\(just orders ${id} lists them\\)$`),
    );
    // Before, orders said only that there was no market.
    const listed = await run("orders", id);
    expect(listed).toMatch(new RegExp(`^No market ${id} on devnet: it was retired\\. 1 order\\(s\\) made on it still hold funds; each owner takes them back with order-cancel <ref>:\\n`));
    const ref = /YES ask ([0-9a-f]{64}#\d+) {2}mm: 2 YES left, 0 tUSD of proceeds$/m.exec(listed)![1]!;
    expect(await run("stats")).toContain("venue: 0 live order(s), 0 ask(s) and 0 bid(s); 1 expired order(s) still hold funds (their owners take them back with order-cancel)");
    expect(await run("order-cancel", ref)).toMatch(/^Cancelled .* 2 YES offered/);
    expect(await listOrders(em, rt.scripts, { marketId: id })).toEqual([]);
    await expect(run("orders", id)).rejects.toThrow(new RegExp(`^No market ${id} on devnet, and no order on its book holds funds`));
    // Neither market nor pools: say so, rather than "Nothing to sweep".
    await expect(run("market-sweep", "00".repeat(32))).rejects.toThrow(/^No market or pools of 0{64} on devnet: nothing to sweep \(swept already, or no such market\)$/);
    await expect(run("market-sweep", id.slice(0, 16))).rejects.toThrow(new RegExp(`^No market on devnet has an id starting ${id.slice(0, 16)}`));
    expect(positionsOf(await rt.wallets.mm.wallet.getUtxos(), rt.scripts, id)).toEqual({ yes: 2n, no: 2n });
  }, 120_000);
});

describe("resolver-run's wording (emulator)", () => {
  it("skips a question it never answers, says when the sources are read, and passes over a market too near its timeout", async () => {
    const { em, run } = await emulatorRuntime(["creator", "resolver"]);
    const plain = /Created market ([0-9a-f]{64})/.exec(await run("market-create", "Will it snow?", "--resolution", "10m", "--unit", "1000000"))![1]!;
    const ada = /Created market ([0-9a-f]{64})/.exec(await run("market-create", "--ada-usd", "0.1250", "--resolution", "10m", "--unit", "1000000"))![1]!;
    // Its resolution window is the devnet minimum, 10 s: all of it within 30 s of the timeout.
    const close = /Created market ([0-9a-f]{64})/.exec(await run("market-create", "Near the timeout?", "--trading", "5m", "--unit", "1000000"))![1]!;
    const rt = (await vi.mocked(runtimeFromEnv).mock.results[0]!.value) as VerdictRuntime;
    const adaMd = (await getMarket(em, rt.scripts, ada))!.datum;
    const closeMd = (await getMarket(em, rt.scripts, close))!.datum;
    const plainLine = new RegExp(`resolver \\(resolver\\): skip on ${short(plain)} \\(not an ADA/USD threshold question\\)`);
    expect(closeMd.resolveAfter).toBeGreaterThan(adaMd.cutoff + 60_000);
    // At the observation time: the sources' candle is not out for another minute.
    em.advanceTo({ time: adaMd.cutoff + 1000 });
    let out = await run("resolver-run", "--dry-run");
    expect(out).toMatch(plainLine);
    expect(out).toMatch(
      new RegExp(`resolver \\(resolver\\): wait on ${short(ada)} \\(the sources are read from ${new Date(adaMd.cutoff + 60_000).toISOString()}, a minute after the observation time\\)`),
    );
    // Inside the near market's resolution window: said, not left silent.
    em.advanceTo({ time: closeMd.resolveAfter + 1000 });
    out = await run("resolver-run", "--dry-run");
    expect(out).toMatch(plainLine);
    expect(out).toMatch(
      new RegExp(`resolver \\(resolver\\): pass over on ${short(close)} \\(its resolution window closes at ${new Date(closeMd.resolutionTimeout).toISOString()}, too soon for a proposal to land\\)`),
    );
    // Past its timeout it is no longer named.
    em.advanceTo({ time: closeMd.resolutionTimeout + 1000 });
    expect(await run("resolver-run", "--dry-run")).not.toContain(short(close));
  }, 120_000);
});

describe("reruns that would drop an option (emulator)", () => {
  it("attest-deploy refuses another threshold or size once the group is recorded", async () => {
    const { run } = await emulatorRuntime([]);
    expect(await run("attest-deploy")).toMatch(/group: 3 of 5/);
    await expect(run("attest-deploy", "--threshold", "2", "--size", "3")).rejects.toThrow(
      /^The attestor group on devnet is 3 of 5 \(.*devnet\.attestor\.json\); --threshold and --size apply only when a new group is dealt\. Rerun without them to resume or show it\.$/,
    );
    expect(await run("attest-deploy", "--threshold", "3")).toMatch(/already registered/);
  }, 120_000);
});

describe("deploy --vault on a deployment that exists", () => {
  it("says before deploying that the reference scripts are published again, for good", async () => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(" ")));
    const record = { network: "devnet", policyIds: { outcome: "o", pool: "p" }, tusdUnit: "t" };
    vi.mocked(deployFromEnv).mockResolvedValue(record as never);
    await runVerdictCommand("deploy", ["--vault", "--network", "devnet"]);
    expect(out[0]).toMatch(/^Deployed Verdict on devnet/);
    writeFileSync(join(DIR, "devnet.json"), JSON.stringify(record));
    out.length = 0;
    await runVerdictCommand("deploy", ["--vault", "--network", "devnet"]);
    expect(out[0]).toBe(
      "This deployment exists already: --vault publishes its six reference scripts again, into reference_vault, where that ADA stays locked for good. The old copies stay where they are.",
    );
  });
});

describe("smoke on a fresh deployment (emulator)", () => {
  it("says to create a market when none is trading", async () => {
    const { run, out } = await emulatorRuntime([]);
    await expect(run("smoke")).rejects.toThrow(/checks failed/);
    expect(out).toContain("FAIL markets and pools: no market is trading (0 listed); create one with market-create (or stage-demo), then rerun");
  }, 120_000);
});

describe("the commands that submit nothing (emulator)", () => {
  it("run without MNEMONIC: guardian-watch without --veto or --arbitrate, bond-settle and attestor-run with --dry-run", async () => {
    const { run } = await emulatorRuntime([]);
    const readOnly = () => vi.mocked(runtimeFromEnv).mock.lastCall![2];
    const tried = async (...argv: string[]) => {
      try {
        await run(...argv);
      } catch {
        // No dispute guardian or attestor group here: only the runtime asked for matters.
      }
      return readOnly();
    };
    expect(await tried("guardian-watch")).toEqual({ readOnly: true });
    expect(await tried("guardian-watch", "--veto")).toEqual({ readOnly: false });
    expect(await tried("guardian-watch", "--arbitrate")).toEqual({ readOnly: false });
    expect(await tried("bond-settle", "--dry-run")).toEqual({ readOnly: true });
    expect(await tried("bond-settle")).toEqual({ readOnly: false });
    expect(await tried("attestor-run", "--dry-run")).toEqual({ readOnly: true });
    expect(await tried("bonds")).toEqual({ readOnly: true });
    expect(await tried("grants")).toEqual({ readOnly: true });
    // resolver-run --dry-run still acts as the resolver key, to find the markets it serves.
    expect(await tried("resolver-run", "--dry-run")).toEqual({ readOnly: false });
  }, 120_000);
});
