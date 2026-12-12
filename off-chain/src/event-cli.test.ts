// The range-event commands through runVerdictCommand on the TxEmulator:
// event-deploy publishes the reference script, event-create --ada-usd
// creates three threshold markets and a range event over them, a second
// event links the same markets with --ranges, alice mints, burns and
// redeems, the resolver answers, and event-sweep closes the event after its
// claim deadline. Records go to a temporary directory.

import { MeshWallet, output, TxBuilder } from "@meshsdk/core";
import { ready } from "@cardano-sdk/crypto";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type Connection, deployOn, roleWallets, runtimeFromEnv, runtimeOn } from "./deploy-node.js";
import { eventRuntime, loadEventsRecord } from "./event-node.js";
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

    // alice gives bob her two tokens of the lowest range, so she holds unequal amounts.
    const { ev } = await eventRuntime(rt, DIR);
    await rt.send("alice", { window: {}, parts: [output({ address: wallets.bob.address, value: { [ev.hash + outcomeName(id, 0)]: 2n } })] });
    const e0 = (await getEvent(em, ev, id))!;
    expect(eventPositionsOf(await wallets.alice.wallet.getUtxos(), ev, e0.datum)).toEqual([0n, 2n, 2n, 2n]);
    // Unpaired positions wait for the result.
    await expect(run("event-redeem", id)).rejects.toThrow(/Not valid yet/);

    // The resolver answers Yes, Yes, No: range 2 won.
    const md = (await getMarket(em, rt.scripts, ranges!.markets[0]!))!.datum;
    em.advanceTo({ time: md.resolveAfter + 1000 });
    for (const [m, a] of ranges!.markets.map((m, i) => [m, ["yes", "yes", "no"][i]!] as const)) await run("market-propose", m, a, "--as", "resolver");
    const fin = (await getMarket(em, rt.scripts, ranges!.markets[2]!))!.datum.status;
    em.advanceTo({ time: (fin.kind === "Proposed" ? fin.finalizeAfter : 0) + 1000 });
    expect(await run("events")).toMatch(/result: 0.125 to below 0.13 USD won/);
    expect(await run("event-redeem", id)).toMatch(/alice burned 0 of outcome 0, 2 of outcome 1, 2 of outcome 2, 2 of outcome 3 for 4 tUSD/);
    expect(await run("event-redeem", id, "--as", "bob")).toMatch(/bob burned 2 of outcome 0, .* for 0 tUSD/);
    expect(await run("event-redeem", id)).toMatch(/alice holds no positions/);

    await expect(run("event-sweep", id)).rejects.toThrow(/Not valid yet/);
    em.advanceTo({ time: e0.datum.claimDeadline + 120_000 });
    expect(await run("event-sweep", id)).toMatch(/Swept .*: 0.021 tUSD to the protocol, 0.009 tUSD and the vault's deposit to the creator/);
    expect(await run("events")).not.toMatch(new RegExp(id));
  }, 240_000);
});
