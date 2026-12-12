// The combo-settle keeper against tickets that no take made. Anyone can pay a
// ticket-shaped output to the combo address: the validator then pays it out
// only from what the settler supplies, so a keeper that settled every listed
// ticket, and topped thin deposits up to the ledger's minimum, would pay for
// them. Here bob plants such outputs. By default the round leaves alone every
// ticket that does not name its payer; with --all it never adds lovelace to a
// payout, and it submits at most --max transactions a round.

import { mkdtempSync } from "node:fs";
import { join } from "node:path";

import { MeshWallet, TxBuilder, minCoin, output } from "@meshsdk/core";
import { ready } from "@cardano-sdk/crypto";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { describe, expect, it, vi } from "vitest";

import { comboRound, deployCombo, requireCombo } from "./combo-node.js";
import { type Connection, deployOn, roleWallets, runtimeOn } from "./deploy-node.js";
import type { ChainProvider } from "./node.js";
import { comboDatumToData, comboPaidToData, decodeComboPaid, plutusAddressFromBech32 } from "./verdict/codec.js";
import { listCombos, quantityOf } from "./verdict/index.js";
import type { ComboDatum, PlutusAddress } from "./verdict/types.js";

const { DIR } = vi.hoisted(() => {
  // vi.mock is hoisted above the imports, so the directory is made here.
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  return { DIR: fs.mkdtempSync(path.join(os.tmpdir(), "combo-keeper-")) };
});

vi.mock("./deploy-node.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./deploy-node.js")>();
  return { ...actual, DEPLOYMENTS_DIR: DIR };
});

/**
 * A deployment with a combo instance on a fresh TxEmulator, bob holding a
 * little tUSD, and a way to plant ticket-shaped outputs at the combo address.
 * Each confirmed transaction moves the chain `confirmMs` on, as waiting for
 * one does on preprod.
 */
async function world(confirmMs = 0) {
  await ready();
  const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
  const provider = em as unknown as ChainProvider;
  const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
  const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
  em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
  for (const r of ["creator", "resolver", "g1", "mm", "alice", "bob"] as const) em.fund(wallets[r].address, { lovelace: 500_000_000n });
  const conn: Connection = { network: "devnet", provider, networkInput: "preprod", builder, wallets, now: async () => em.time, waitFor: async () => {} };
  const { record } = await deployOn(conn);
  const rt = await runtimeOn(conn, record);
  const dir = mkdtempSync(join(DIR, "world-"));
  await deployCombo(rt, { settleWindow: 60_000, dir });
  const c = await requireCombo(rt, dir);
  const unit = rt.scripts.testUsd.unit;
  const tusd = { policy: rt.scripts.testUsd.hash, name: "74555344" };
  await rt.send("deployer", { window: {}, parts: [output({ address: wallets.bob.address, value: { lovelace: 5_000_000n, [unit]: 100n } })] });
  if (confirmMs > 0) conn.waitFor = async () => void em.advanceTo({ time: em.time + confirmMs });
  const bob = plutusAddressFromBech32(wallets.bob.address);
  const mm = plutusAddressFromBech32(wallets.mm.address);
  const now = em.time;
  let n = 0;
  // A ticket no take made: 1-unit stakes, settle_by already past, holding exactly two deposits and the pot, so the SDK lists it.
  const datumOf = (maker: PlutusAddress, taker: PlutusAddress, deposit: bigint): ComboDatum => ({
    maker,
    legs: [{ marketId: (++n).toString(16).padStart(64, "0"), side: "Yes" }],
    onVoid: "RefundAll",
    stake: tusd,
    makerStake: 1n,
    takerStake: 1n,
    deposit,
    takeUntil: 0,
    settleBy: now - 1,
    taken: { taker, quote: { txHash: "00".repeat(32), outputIndex: n } },
  });
  const plant = (d: ComboDatum) => output({ address: c.address, value: { lovelace: 2n * d.deposit, [unit]: 2n }, datum: { type: "inline", data: comboDatumToData(d) } });
  const cpus = 4310;
  const ticketMin = minCoin(plant(datumOf(bob, bob, 10_000_000n)), { coinsPerUtxoSize: cpus });
  const payMin = minCoin(
    output({ address: wallets.bob.address, value: { lovelace: 1n, [unit]: 2n }, datum: { type: "inline", data: comboPaidToData({ txHash: "ff".repeat(32), outputIndex: 9 }, "Taker") } }),
    { coinsPerUtxoSize: cpus },
  );
  const ada = async (r: "bob" | "mm") => (await provider.fetchAddressUTxOs(wallets[r].address)).reduce((s, u) => s + quantityOf(u, "lovelace"), 0n);
  return { em, provider, rt, c, bob, mm, datumOf, plant, ticketMin, payMin, ada };
}

describe("combo keeper and planted tickets (emulator)", () => {
  it("leaves other parties' tickets alone by default, never tops up a deposit, and caps a round with --all", async () => {
    const { provider, rt, c, bob, mm, datumOf, plant, ticketMin, payMin, ada } = await world();
    // Thin: enough for the ticket output itself, not for a payout. Full: enough for both.
    const thin = (ticketMin + 1n) / 2n + 2_000n;
    const full = payMin + 100_000n;
    expect(thin).toBeLessThan(payMin);
    const thinTickets = Array.from({ length: 10 }, () => plant(datumOf(bob, bob, thin)));
    const fullTickets = Array.from({ length: 4 }, () => plant(datumOf(bob, bob, full)));
    const mmTicket = datumOf(mm, bob, full);
    await rt.send("bob", { window: {}, parts: [...thinTickets, ...fullTickets, plant(mmTicket)] });
    expect(await listCombos(provider, c)).toHaveLength(15);

    // By default: only the ticket that names mm. mm pays its fee and gets back the deposit bob put in under its name.
    const mm0 = await ada("mm");
    const first = await comboRound(rt, c, { payer: "mm" });
    expect(first.filter((e) => e.action === "refunded")).toHaveLength(1);
    expect(first.at(-1)).toMatchObject({ ref: "14 ticket(s)", action: "left alone:" });
    expect((await ada("mm")) - mm0).toBeGreaterThan(0n);
    expect(await listCombos(provider, c)).toHaveLength(14);

    // --all, at most 2 a round: a thin ticket fails before anything is sent, and only 2 full ones are refunded.
    const mm1 = await ada("mm");
    const dry = await comboRound(rt, c, { payer: "mm", all: true, max: 2, dryRun: true });
    expect(dry.filter((e) => e.action === "would refund")).toHaveLength(14);
    expect(await ada("mm")).toBe(mm1);
    const second = await comboRound(rt, c, { payer: "mm", all: true, max: 2 });
    const failed = second.filter((e) => e.action === "failed");
    for (const e of failed) expect(e.note).toMatch(/below the \d+ a payout needs; the SDK does not pay the difference/);
    const refunded = second.filter((e) => e.action === "refunded");
    expect(refunded).toHaveLength(2);
    // A failure sends nothing, so it does not count towards --max; after the second refund the rest wait.
    expect(failed.length + second.filter((e) => e.action === "left for the next round").length).toBe(12);
    // mm paid two fees and nothing else.
    const spent = mm1 - (await ada("mm"));
    expect(spent).toBeGreaterThan(0n);
    expect(spent).toBeLessThan(2n * 1_000_000n);
    // Each payout holds exactly the deposit: nothing added.
    for (const e of refunded) {
      const outs = await provider.fetchUTxOs(e.txHash!);
      const paid = outs.filter((u) => u.output.plutusData && (() => {
        try {
          decodeComboPaid(u.output.plutusData!);
          return true;
        } catch {
          return false;
        }
      })());
      expect(paid).toHaveLength(2);
      for (const u of paid) expect(quantityOf(u, "lovelace")).toBe(full);
    }
    expect(await listCombos(provider, c)).toHaveLength(12);

    // Which tickets the second round met before its cap follows the order of the UTxOs, which
    // changes with the transaction hash. With room under the cap for every full ticket left, each
    // thin one is tried: all ten fail without counting towards --max, and both full ones are refunded.
    const third = await comboRound(rt, c, { payer: "mm", all: true, max: 3 });
    expect(third.filter((e) => e.action === "failed")).toHaveLength(10);
    expect(third.filter((e) => e.action === "refunded")).toHaveLength(2);
    expect(await listCombos(provider, c)).toHaveLength(10);
  }, 240_000);

  it("reads the chain time again before each ticket, so a round outlasts its first transactions' validity", async () => {
    // Each confirmation takes 90 s and a transaction is valid for 2 minutes: the third ticket of a
    // round that read the time once would be built already expired.
    const { provider, rt, c, bob, mm, datumOf, plant, payMin } = await world(90_000);
    await rt.send("bob", { window: {}, parts: [0, 1, 2].map(() => plant(datumOf(mm, bob, payMin + 100_000n))) });
    const events = await comboRound(rt, c, { payer: "mm" });
    expect(events.map((e) => e.action)).toEqual(["refunded", "refunded", "refunded"]);
    expect(await listCombos(provider, c)).toEqual([]);
  }, 240_000);
});
