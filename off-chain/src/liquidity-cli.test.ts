// The curve, wrapped-ADA and collect commands through runVerdictCommand on the
// TxEmulator: a maker opens, re-prices and closes a curve, a buyer's `buy`
// takes it, ADA is wrapped and unwrapped, the committee allows wADA and a
// wADA market is minted in ADA, and a collect order is left and collected.

import { MeshWallet, TxBuilder } from "@meshsdk/core";
import { ready } from "@cardano-sdk/crypto";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type Connection, deployOn, roleWallets, runtimeFromEnv, runtimeOn } from "./deploy-node.js";
import { parseShare } from "./liquidity-cli.js";
import type { ChainProvider } from "./node.js";
import { runVerdictCommand } from "./verdict-cli.js";
import { createMarketParts, getMarket, listCurves, marketTimeline, positionsOf, readConfig, wadaClass } from "./verdict/index.js";

vi.mock("./deploy-node.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./deploy-node.js")>();
  return { ...actual, runtimeFromEnv: vi.fn() };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("liquidity commands", () => {
  it("parses --price as YES's share of the unit", () => {
    expect(parseShare("0.6")).toBe(6_000);
    expect(parseShare(".25")).toBe(2_500);
    expect(parseShare("0.0001")).toBe(1);
    for (const bad of ["0", "1", "0.00001", "1.2", "60", "-0.5"]) expect(() => parseShare(bad)).toThrow(/--price/);
  });

  it("curve-open, curves, buy through the curve, re-price, curve-close, wrap, unwrap, vault, a wADA market, collect-order and collect-run (emulator)", async () => {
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
    const create = async (collateral: { policy: string; name: string }, q: string) => {
      const settings = (await readConfig(em, rt.scripts))!;
      const seed = (await wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
      const c = createMarketParts(rt.ctx, {
        seed,
        settings,
        terms: {
          questionHash: q.repeat(32),
          collateral,
          unit: 1_000_000n,
          ...marketTimeline(settings.datum.current, em.time, { ttlMs: 60_000, tradingMs: 600_000 }),
          resolver: { kind: "single", credential: { kind: "key", hash: wallets.resolver.pkh } },
          creator: wallets.creator.address,
        },
        now: em.time,
        ttlMs: 60_000,
      });
      await rt.send("creator", c, ["resolver"]);
      return c.marketId;
    };
    const held = async (role: "alice" | "mm", id: string) => positionsOf(await wallets[role].wallet.getUtxos(), rt.scripts, id);

    await expect(run("curve-open", "abc", "10", "--fee", "1001")).rejects.toThrow();
    await run("faucet", "300000000", "--to", "mm");
    await run("faucet", "100000000", "--to", "alice");
    const id = await create({ policy: rt.scripts.testUsd.hash, name: "74555344" }, "d1");

    // The maker holds nothing: curve-open mints the sets in the same transaction.
    expect(await run("curve-open", id, "50", "--price", "0.6", "--fee", "30")).toMatch(/Opened a curve on [0-9a-f]+ as mm \(minted 50 set\(s\)\)[\s\S]*33 YES \+ 50 NO; YES at 0.6 of the unit/);
    expect(await run("curves", id)).toMatch(/YES 0.60241 \/ NO 0.39759 of the unit; fee 0.3%[\s\S]*33 YES \+ 50 NO.*owner mm/);
    expect(await run("orders", id)).toMatch(/curve {2}YES 0.60241 \/ NO 0.39759 at the margin/);
    const bought = await run("buy", id, "yes", "5", "--as", "alice");
    expect(bought).toMatch(/Bought 5 Yes[\s\S]*route curve:[\s\S]*curve [0-9a-f]{64}#\d+: gives it \d NO, takes \d YES; \d set\(s\) minted/);
    expect((await held("alice", id)).yes).toBe(5n);

    // Re-price in one transaction, then close.
    const [c1] = await listCurves(em, rt.scripts, { marketId: id });
    const ref1 = `${c1!.utxo.input.txHash}#${c1!.utxo.input.outputIndex}`;
    await expect(run("curve-close", ref1, "--as", "alice")).rejects.toThrow(/not an open curve of alice/);
    expect(await run("curve-open", id, "40", "--price", "0.45", "--replace", ref1)).toMatch(/Opened a curve[\s\S]*40 YES \+ 33 NO; YES at 0.45/);
    const [c2, more] = await listCurves(em, rt.scripts, { marketId: id });
    expect(more).toBeUndefined();
    const ref2 = `${c2!.utxo.input.txHash}#${c2!.utxo.input.outputIndex}`;
    expect(await run("curve-close", ref2)).toMatch(/Closed [0-9a-f]+#\d+ as mm: 40 YES, 33 NO/);
    expect(await run("curves")).toMatch(/No curves on devnet/);

    // Wrapped ADA.
    expect(await run("wrap", "10", "--as", "alice")).toMatch(/Wrapped 10 ADA as alice/);
    expect(await run("unwrap", "4", "--as", "alice")).toMatch(/Unwrapped 4 ADA as alice/);
    expect(await run("vault")).toMatch(/The vault holds 6 ADA in 1 UTxO/);
    await expect(run("unwrap", "5.9", "--as", "alice")).rejects.toThrow(/keep its minimum/);

    // The committee allows wADA; a wADA market is minted in ADA.
    expect(await run("collateral-allow", "wada")).toMatch(/proposed allowing wADA/);
    em.advanceTo({ time: (await readConfig(em, rt.scripts))!.datum.nextApply! + 1000 });
    expect(await run("collateral-allow", "wada")).toMatch(/allowed wADA \([0-9a-f]+\) as market collateral/);
    const adaId = await create(wadaClass(), "d2");
    expect(await run("vault")).toMatch(/6 ADA/);
    expect(await run("market-mint", adaId, "3", "--as", "alice")).toMatch(/Minted 3 set\(s\)/);
    expect(await held("alice", adaId)).toEqual({ yes: 3n, no: 3n });
    // 3 units and the 0.5% fee were wrapped on top of the 6 already there.
    expect(await run("vault")).toMatch(/The vault holds 9.015 ADA/);
    // A bid locks wADA, wrapped from ADA; cancelling it unwraps it again.
    const bid = await run("order-place", adaId, "no", "bid", "2", "0.4", "--as", "alice");
    expect(bid).toMatch(/Placed a No bid: 2 at 0.4 wADA as alice/);
    expect(await run("vault")).toMatch(/The vault holds 9.815 ADA/);
    const ref = /order ([0-9a-f]{64}#\d+)/.exec(bid)![1]!;
    expect(await run("order-cancel", ref, "--as", "alice")).toMatch(/Cancelled [0-9a-f]+#\d+ as alice: 0.8 wADA offered/);
    expect(await run("vault")).toMatch(/The vault holds 9.015 ADA/);
    // A curve on a wADA market mints its sets in ADA: 2 units and the fee are wrapped.
    expect(await run("curve-open", adaId, "2")).toMatch(/Opened a curve on [0-9a-f]+ as mm \(minted 2 set\(s\)\)[\s\S]*2 YES \+ 2 NO/);
    expect(await run("vault")).toMatch(/The vault holds 11.025 ADA/);

    // A collect order of alice's 5 YES, collected by bob once Yes is final.
    expect(await run("collect-order", id, "yes", "--tip", "200", "--as", "alice")).toMatch(/Left a collect order of 5 Yes at 0.98 tUSD per token as alice[\s\S]*order-cancel [0-9a-f]+#\d+ --as alice/);
    await expect(run("collect-order", id, "yes", "--as", "alice")).rejects.toThrow(/alice holds 0 Yes/);
    const m = (await getMarket(em, rt.scripts, id))!;
    em.advanceTo({ time: m.datum.resolveAfter + 1000 });
    await run("market-propose", id, "yes", "--as", "resolver");
    expect(await run("collect-run", "--as", "bob")).toMatch(/collect: nothing to do/);
    em.advanceTo({ time: ((await getMarket(em, rt.scripts, id))!.datum.status as { finalizeAfter: number }).finalizeAfter + 1000 });
    expect(await run("collect-run", "--dry-run", "--as", "bob")).toMatch(/would collect on [0-9a-f]+… \(1 order\(s\), profit 100000\)/);
    expect(await run("collect-run", "--as", "bob")).toMatch(/collect: collect on [0-9a-f]+… \(1 order\(s\), paid 4900000, profit 100000\)\n {2}tx: [0-9a-f]{64}/);
  }, 240_000);
});
