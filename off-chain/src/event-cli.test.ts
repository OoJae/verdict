// The range-event commands through runVerdictCommand on the TxEmulator:
// event-deploy publishes the reference script, event-create --ada-usd
// creates three threshold markets and a range event over them, a second
// event links the same markets with --ranges, alice mints, burns and
// redeems, the resolver answers, and event-sweep closes the event after its
// claim deadline. Also: events runs without MNEMONIC, help covers every
// event command, and event-create refuses options that do not go together
// before anything runs. Records go to a temporary directory.

import { MeshWallet, output, TxBuilder } from "@meshsdk/core";
import { ready } from "@cardano-sdk/crypto";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { checkArity, commandHelp } from "./cli-usage.js";
import { type Connection, deployOn, roleWallets, runtimeFromEnv, runtimeOn } from "./deploy-node.js";
import { EVENT_COMMANDS } from "./event-cli.js";
import { eventRuntime, loadEventsRecord, redeemHeld } from "./event-node.js";
import type { ChainProvider } from "./node.js";
import { runVerdictCommand } from "./verdict-cli.js";
import { eventPositionsOf, getEvent, getMarket, outcomeName } from "./verdict/index.js";

const { DIR } = vi.hoisted(() => {
  // vi.mock is hoisted above the imports, so the directory is made here.
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  return { DIR: fs.mkdtempSync(path.join(os.tmpdir(), "event-cli-")) };
});

vi.mock("./deploy-node.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./deploy-node.js")>();
  return { ...actual, DEPLOYMENTS_DIR: DIR, runtimeFromEnv: vi.fn() };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("event-create's options", () => {
  it("are refused before anything runs when they do not go together", async () => {
    const refused = (argv: string[], message: RegExp) => {
      const flags: Record<string, string | true> = {};
      const args: string[] = [];
      for (let i = 0; i < argv.length; i++) {
        const a = argv[i]!;
        if (!a.startsWith("--")) args.push(a);
        else if (["--dao", "--attestor"].includes(a)) flags[a.slice(2)] = true;
        else flags[a.slice(2)] = argv[++i]!;
      }
      expect(() => checkArity("event-create", args, flags)).toThrow(message);
    };
    refused([], /^event-create takes one of --ada-usd, --ranges or --options\nusage: event-create --ada-usd/);
    refused(["--ada-usd", "0.12", "--ranges", "ab"], /^event-create takes one of --ada-usd, --ranges or --options, not --ada-usd and --ranges\n/);
    refused(["--ada-usd", "0.12,0.13", "Where?"], /^event-create --ada-usd writes the question and the labels from the thresholds: drop "Where\?"$/);
    refused(["--ada-usd", "0.12,0.13", "--labels", "a,b,c"], /drop --labels$/);
    refused(["--ada-usd", "0.12,0.13", "--dao", "--attestor"], /^A market has one resolver: --dao or --attestor, not both$/);
    refused(["--ada-usd", "0.12,0.13", "--dao", "--resolver", "bob"], /^--dao names the markets' resolver: drop --resolver$/);
    // Before, these were dropped: the linked markets' own windows and resolvers apply.
    refused(["--ranges", "aa,bb", "--trading", "2h"], /^--trading applies only with --ada-usd, which creates the markets; with --ranges the linked markets' own resolvers and windows apply$/);
    refused(["--options", "aa,bb", "Which?", "--attestor"], /^--attestor applies only with --ada-usd/);
    refused(["--options", "aa,bb", "Which?", "--doc", "q.json"], /^event-create takes a question or --doc, not two: drop "Which\?" or --doc$/);
    refused(["--options", "aa,bb", "Which", "one?"], /^event-create takes the question as one argument: quote it, as in event-create --options \.\.\. "Which one\?"$/);
    // What goes together passes.
    expect(() => checkArity("event-create", ["Which one?"], { options: "aa,bb", labels: "a,b", unit: "4" })).not.toThrow();
    expect(() => checkArity("event-create", [], { ranges: "aa,bb", doc: "q.json" })).not.toThrow();
    expect(() => checkArity("event-create", [], { "ada-usd": "0.12,0.13", attestor: true, trading: "1h", claim: "8d" })).not.toThrow();
    expect(vi.mocked(runtimeFromEnv)).not.toHaveBeenCalled();
  });

  it("the Justfile passes each argument as typed, so a quoted question stays one argument", () => {
    const just = readFileSync(fileURLToPath(new URL("../Justfile", import.meta.url)), "utf-8");
    expect(just).toMatch(/\[positional-arguments\]\nevent-create \*args: _install\n {4}npx tsx src\/cli\.ts event-create "\$@"\n/);
  });

  it("help covers every event command, with its default role", () => {
    for (const c of EVENT_COMMANDS) expect(commandHelp(c)).toMatch(new RegExp(`^usage: ${c}`));
    expect(commandHelp("events")).toContain("Takes no --as: it only reads.");
    expect(commandHelp("event-mint")).toContain("Acts as alice unless --as names another role.");
    expect(commandHelp("event-create")).toMatch(/usage: event-create --ada-usd <t1>,<t2>,\.\.\. .*\[--as role\]\n {7}event-create --ranges/);
  });
});

describe("range event commands (emulator)", () => {
  it("event-deploy, event-create --ada-usd and --ranges, events, event-mint, event-burn, event-redeem and event-sweep", async () => {
    await ready();
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
    const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
    for (const r of ["creator", "resolver", "mm", "alice", "bob"] as const) em.fund(wallets[r].address, { lovelace: 500_000_000n });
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

    expect(await run("events")).toMatch(/No events on devnet/);
    // It only reads, so it runs without MNEMONIC.
    expect(vi.mocked(runtimeFromEnv).mock.lastCall![2]).toEqual({ readOnly: true });
    await run("event-burn", "ab".repeat(32), "1").catch(() => {});
    expect(vi.mocked(runtimeFromEnv).mock.lastCall![2]).toEqual({ readOnly: false });
    await expect(run("event-mint", "xyz", "1")).rejects.toThrow(/^xyz is not an event id: give the 64 hex characters that events prints/);
    await expect(run("event-create", "--ada-usd", "0.13,0.12")).rejects.toThrow(/must ascend/);
    await expect(run("event-create", "--ranges")).rejects.toThrow(/--ranges needs a value/);
    expect(await run("event-deploy")).toMatch(/Published the event script/);
    expect(await run("event-deploy")).toMatch(/already published/);

    const created = await run("event-create", "--ada-usd", "0.12,0.125,0.13", "--trading", "10m");
    expect(created).toMatch(/Created the market "at or above 0.125 USD"/);
    expect(created).toMatch(/outcomes: \(0\) below 0.12 USD; \(1\) 0.12 to below 0.125 USD; \(2\) 0.125 to below 0.13 USD; \(3\) 0.13 USD or above/);
    const rec = loadEventsRecord("devnet", DIR)!;
    const [ranges] = rec.events;
    expect(ranges!.markets).toHaveLength(3);
    // The same markets again, linked by id prefix: the thresholds come from their published questions.
    const linked = await run("event-create", "--ranges", ranges!.markets.map((m) => m.slice(0, 16)).join(","));
    expect(linked).toMatch(/Created the range event/);
    expect(linked).toMatch(/\(3\) 0.13 USD or above/);
    await expect(run("event-create", "--options", ranges!.markets.join(","))).rejects.toThrow(/Give the event's question/);

    const listed = await run("events");
    expect(listed).toMatch(/Ranges, 4 outcomes {2}Trading/);
    expect(listed).toMatch(/Where will ADA\/USD be at/);

    const id = ranges!.eventId;
    await run("faucet", "100000000", "--to", "alice");
    expect(await run("event-mint", id.slice(0, 12), "3")).toMatch(/Minted 3 set\(s\) of .* as alice, for 6.03 tUSD/);
    expect(await run("event-burn", id, "1")).toMatch(/Burned 1 set\(s\) .* for 2 tUSD/);

    // alice gives bob one token of the lowest range, so she holds unequal amounts.
    const { ev } = await eventRuntime(rt, DIR);
    await rt.send("alice", { window: {}, parts: [output({ address: wallets.bob.address, value: { [ev.hash + outcomeName(id, 0)]: 1n } })] });
    const e0 = (await getEvent(em, ev, id))!;
    expect(eventPositionsOf(await wallets.alice.wallet.getUtxos(), ev, e0.datum)).toEqual([1n, 2n, 2n, 2n]);
    // A failed read of the linked markets is an error, not a pending result: nothing falls back to burning sets.
    const outcomeAddress = rt.scripts.outcome.address;
    const failing = new Proxy(provider, {
      get(target, prop, receiver) {
        if (prop === "fetchAddressUTxOs") {
          return async (address: string, asset?: string) => {
            if (address === outcomeAddress) throw new Error("429 Too Many Requests");
            return target.fetchAddressUTxOs(address, asset);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await expect(redeemHeld({ ...rt, provider: failing }, ev, e0, "alice", 60_000)).rejects.toThrow(/429 Too Many Requests/);
    // While the result is pending, only the complete set is burnt, and the rest waits.
    const waited = await run("event-redeem", id);
    expect(waited).toMatch(/alice burned 1 of outcome 0, 1 of outcome 1, 1 of outcome 2, 1 of outcome 3 for 2 tUSD/);
    expect(waited).toMatch(
      /the rest waits until every linked market is final \(from \d{4}-\d\d-\d\dT[\d:.]+Z, unless a proposal is vetoed or disputed before then\): 0 of outcome 0, 1 of outcome 1, 1 of outcome 2, 1 of outcome 3/,
    );
    // With no complete set left, unpaired positions wait for the result.
    await expect(run("event-redeem", id)).rejects.toThrow(/^Not valid yet: the event is not final before /);

    // The resolver answers Yes, Yes, No: range 2 won.
    const md = (await getMarket(em, rt.scripts, ranges!.markets[0]!))!.datum;
    em.advanceTo({ time: md.resolveAfter + 1000 });
    for (const [m, a] of ranges!.markets.map((m, i) => [m, ["yes", "yes", "no"][i]!] as const)) await run("market-propose", m, a, "--as", "resolver");
    const fin = (await getMarket(em, rt.scripts, ranges!.markets[2]!))!.datum.status;
    em.advanceTo({ time: (fin.kind === "Proposed" ? fin.finalizeAfter : 0) + 1000 });
    expect(await run("events")).toMatch(/result: 0.125 to below 0.13 USD won/);
    expect(await run("event-redeem", id)).toMatch(/alice burned 0 of outcome 0, 1 of outcome 1, 1 of outcome 2, 1 of outcome 3 for 2 tUSD/);
    expect(await run("event-redeem", id, "--as", "bob")).toMatch(/bob burned 1 of outcome 0, .* for 0 tUSD/);
    expect(await run("event-redeem", id)).toMatch(/alice holds no positions/);

    await expect(run("event-sweep", id)).rejects.toThrow(/Not valid yet/);
    em.advanceTo({ time: e0.datum.claimDeadline + 120_000 });
    expect(await run("event-sweep", id)).toMatch(/Swept .*: 0.021 tUSD to the protocol, 0.009 tUSD and the vault's deposit to the creator/);
    expect(await run("events")).not.toMatch(new RegExp(id));
  }, 240_000);
});
