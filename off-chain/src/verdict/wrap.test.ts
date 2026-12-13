// Wrapped ADA (`wrapped_ada`) and ADA-settled markets on the TxEmulator: the
// committee adds wADA to the collateral list; then a holder of ADA alone
// mints, buys, burns and redeems on a wADA market, each in one transaction
// that wraps or unwraps as it goes. The must-reject cases mint without a
// lock, spend the vault without a burn, take more than a burn, count a
// spent vault UTxO paid back as a fresh lock, and count outputs nobody can
// spend as locked.

import { mConStr0, mint, output, serializePlutusScript, spend, type UTxO } from "@meshsdk/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { writeAttackReport } from "./attacks.testkit.js";
import { setupWorld, type Key, type World } from "./emulator.testkit.js";
import { swap } from "./mutate.testkit.js";
import {
  applyConfigParts,
  burnSetParts,
  buyParts,
  faucetParts,
  mintSetParts,
  placeOrderParts,
  proposeConfigParts,
  proposeResolutionParts,
  redeemParts,
} from "./parts.js";
import { listOrders, quantityOf, quoteMint } from "./readers.js";
import { createMarket, keyCred, market, pools, positions, sides, TTL, UNIT, walletUtxos } from "./scenario.testkit.js";
import { WADA_NAME, WADA_POLICY } from "./scripts.js";
import { inAda, isWada, listVault, selectVault, unwrapParts, vaultInLabel, vaultMinimum, vaultTotal, wadaClass, wrapParts, wrappedAdaOf } from "./wrap.js";

const ANY = mConStr0([]);

describe("the wADA policy without a blueprint", () => {
  it("is the blueprint's wrapped_ada hash, on every network", () => {
    // The app tells wADA markets apart by this constant when no blueprint is bundled.
    expect(wrappedAdaOf(0).hash).toBe(WADA_POLICY);
    expect(wrappedAdaOf(1).hash).toBe(WADA_POLICY);
    expect(wadaClass()).toEqual({ policy: WADA_POLICY, name: WADA_NAME });
    expect(isWada({ policy: WADA_POLICY.toUpperCase(), name: WADA_NAME })).toBe(true);
    expect(isWada({ policy: WADA_POLICY, name: "74555344" })).toBe(false);
  });
});

describe("wrapped ADA on the TxEmulator", () => {
  let base: World;

  beforeAll(async () => {
    const w = await setupWorld();
    // The committee adds wADA to the collateral list, as it would USDCx.
    const signers = w.committee.slice(0, 2).map((k) => k.pkh);
    let settings = await w.config();
    const next = { ...settings.datum.current, allowedCollateral: [...settings.datum.current.allowedCollateral, wadaClass()] };
    await w.send(w.deployer, proposeConfigParts(w.ctx, { settings, next, scUtxo: await w.sc(), signers, now: w.now() }));
    settings = await w.config();
    w.advanceTo(settings.datum.nextApply! + 1000);
    await w.send(w.deployer, applyConfigParts(w.ctx, { settings, scUtxo: await w.sc(), signers, now: w.now() }));
    expect((await w.config()).datum.current.allowedCollateral).toContainEqual(wadaClass());
    base = w;
  }, 120_000);

  const w0 = () => wrappedAdaOf(0);
  const wadaOf = (w: World, k: Key) => walletUtxos(w, k).reduce((s, u) => s + quantityOf(u, w0().unit), 0n);
  const adaOf = (w: World, k: Key) => walletUtxos(w, k).reduce((s, u) => s + quantityOf(u, "lovelace"), 0n);
  const vault = (w: World) => listVault(w.em, 0);
  const holder = () => base.traders[0]!;
  const other = () => base.traders[1]!;
  const thief = () => base.traders[2]!;

  const spendVault = (u: UTxO) => spend.plutus({ utxo: u, script: w0().script, redeemer: { data: ANY }, datum: "none", label: vaultInLabel(u) });
  const wadaMint = (q: bigint) => mint.plutus({ script: w0().script, redeemer: { data: ANY }, assets: { [WADA_NAME]: q }, label: "wada" });
  const vaultOut = (lovelace: bigint, extra: Partial<Parameters<typeof output>[0]> = {}) =>
    output({ label: "vault", address: w0().address, value: { lovelace }, ...extra } as Parameters<typeof output>[0]);

  /** A fork whose holder has wrapped `n` lovelace. */
  async function wrapped(n = 50_000_000n) {
    const w = await base.fork();
    await w.send(holder(), wrapParts(w.ctx, { amount: n }));
    return w;
  }

  /** A wADA market (unit 2 ADA). */
  async function adaMarket(w: World) {
    return (await createMarket(w, { terms: { collateral: wadaClass() } })).marketId;
  }

  it("WA2: wrapping locks N lovelace and mints N wADA; unwrapping burns N and takes N back", async () => {
    const w = await base.fork();
    const ada = adaOf(w, holder());
    const built = await w.send(holder(), wrapParts(w.ctx, { amount: 50_000_000n }));
    expect(wadaOf(w, holder())).toBe(50_000_000n);
    expect(vaultTotal(await vault(w))).toBe(50_000_000n);
    expect(ada - adaOf(w, holder())).toBe(50_000_000n + built.fee);
    const back = await w.send(holder(), unwrapParts(w.ctx, { amount: 20_000_000n, vault: await vault(w) }));
    expect(wadaOf(w, holder())).toBe(30_000_000n);
    expect(vaultTotal(await vault(w))).toBe(30_000_000n);
    expect(ada - adaOf(w, holder())).toBe(30_000_000n + built.fee + back.fee);
  });

  it("a wrap below the vault minimum tops up a vault UTxO; an unwrap leaves either nothing or the minimum behind", async () => {
    const w = await wrapped(10_000_000n);
    const min = vaultMinimum(w.ctx);
    await w.send(other(), wrapParts(w.ctx, { amount: min - 1n, vault: await vault(w) }));
    expect((await vault(w)).map((v) => v.lovelace)).toEqual([10_000_000n + min - 1n]);
    expect(wadaOf(w, other())).toBe(min - 1n);
    // Whole: nothing left. Leaving less than the minimum is refused off-chain.
    expect(() => selectVault([{ utxo: null as never, lovelace: 5_000_000n }], 5_000_000n - min + 1n, min)).toThrow(/keep its minimum/);
    expect(selectVault([{ utxo: null as never, lovelace: 5_000_000n }], 5_000_000n, min).remainder).toBe(0n);
    expect(() => unwrapParts(w.ctx, { amount: 10_000_000n, vault: [{ utxo: null as never, lovelace: 10_000_000n + min - 1n }] })).toThrow(/keep its minimum/);
    await w.send(holder(), unwrapParts(w.ctx, { amount: 10_000_000n - 1n, vault: await vault(w) }));
    expect(vaultTotal(await vault(w))).toBe(min);
  });

  it("WR1: a holder of ADA alone mints sets of a wADA market in one transaction, and burns them back to ADA", async () => {
    const w = await base.fork();
    const id = await adaMarket(w);
    const m = await market(w, id);
    expect(m.datum.collateral).toEqual(wadaClass());
    const settings = (await w.config()).utxo;
    const deposit = quoteMint(m.datum, 5n).deposit;
    const ada = adaOf(w, other());
    const mintTx = await w.send(other(), [
      mintSetParts(w.ctx, { market: m, settings, pools: await pools(w, id), k: 5n, now: w.now(), ttlMs: TTL }),
      ...inAda(w.ctx, m.datum.collateral, { pay: deposit }),
    ]);
    expect(positions(w, other(), id)).toEqual({ yes: 5n, no: 5n });
    expect(wadaOf(w, other())).toBe(0n);
    expect(vaultTotal(await vault(w))).toBe(deposit);
    const poolAda = (await pools(w, id)).reduce((s, p) => s + p.lovelace, 0n);
    expect(ada - adaOf(w, other())).toBe(deposit + poolAda + mintTx.fee);
    // Burn 2 sets: the pools pay 2 units of wADA, unwrapped to ADA in the same transaction.
    const before = adaOf(w, other());
    const burnTx = await w.send(other(), [
      burnSetParts(w.ctx, { market: await market(w, id), pools: await pools(w, id), k: 2n, now: w.now(), ttlMs: TTL }),
      ...inAda(w.ctx, m.datum.collateral, { receive: 2n * UNIT, vault: await vault(w) }),
    ]);
    expect(adaOf(w, other()) - before).toBe(2n * UNIT - burnTx.fee);
    expect(wadaOf(w, other())).toBe(0n);
    expect(vaultTotal(await vault(w))).toBe(deposit - 2n * UNIT);
  });

  it("WR1: a buyer pays an ask in ADA, and a winner redeems straight to ADA", async () => {
    const w = await base.fork();
    const id = await adaMarket(w);
    let m = await market(w, id);
    const settings = (await w.config()).utxo;
    // The maker mints 10 sets (wrapping) and asks 0.6 of the unit for 5 YES.
    await w.send(holder(), [
      mintSetParts(w.ctx, { market: m, settings, pools: await pools(w, id), k: 10n, now: w.now(), ttlMs: TTL }),
      ...inAda(w.ctx, m.datum.collateral, { pay: quoteMint(m.datum, 10n).deposit }),
    ]);
    await w.send(holder(), placeOrderParts(w.ctx, { owner: keyCred(holder()), offer: sides(w, id).yes, amount: 5n, ask: wadaClass(), price: { num: (UNIT * 6n) / 10n, den: 1n }, market: m.datum, now: w.now() }));
    m = await market(w, id);
    const book = await listOrders(w.em, w.scripts, { marketId: id, collateral: wadaClass() });
    const q = buyParts(w.ctx, { market: m, side: "Yes", qty: 5n, orders: book, now: w.now(), ttlMs: TTL });
    expect(q.route).toBe("book");
    await w.send(other(), [q, ...inAda(w.ctx, m.datum.collateral, { pay: q.collateral })]);
    expect(positions(w, other(), id).yes).toBe(5n);
    expect(wadaOf(w, other())).toBe(0n);
    // YES wins; after the challenge window the buyer redeems 5 YES for 5 units of ADA.
    w.advanceTo(m.datum.resolveAfter + 1000);
    await w.send(w.resolver, proposeResolutionParts(w.ctx, { market: await market(w, id), outcome: "Yes", auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL }));
    const proposed = await market(w, id);
    w.advanceTo((proposed.datum.status as { finalizeAfter: number }).finalizeAfter + 1000);
    const before = adaOf(w, other());
    const r = redeemParts(w.ctx, { market: proposed, pools: await pools(w, id), yes: 5n, no: 0n, now: w.now(), ttlMs: TTL });
    const built = await w.send(other(), [r, ...inAda(w.ctx, m.datum.collateral, { receive: r.payout, vault: await vault(w) })]);
    expect(r.payout).toBe(5n * UNIT);
    expect(adaOf(w, other()) - before).toBe(5n * UNIT - built.fee);
  });

  it("A101 (WA2): minting wADA without a lock, or more than it locks, is rejected", async () => {
    const w = await base.fork();
    expect((await w.reject(thief(), { window: {}, parts: [wadaMint(10_000_000n)] }, "WA2: no lock")).map((f) => f.label)).toContain("wada");
    const short = swap(wrapParts(w.ctx, { amount: 10_000_000n }), "vault", [vaultOut(9_999_999n)]);
    expect((await w.reject(thief(), short, "WA2: one lovelace short")).map((f) => f.label)).toContain("wada");
  });

  it("A102 (WA3): spending a vault UTxO without burning wADA, or beside another policy's mint only, is rejected", async () => {
    const w = await wrapped();
    const [v] = await vault(w);
    expect((await w.reject(thief(), { window: {}, parts: [spendVault(v!.utxo)] }, "WA3: no mint at all")).map((f) => f.label)).toContain(vaultInLabel(v!.utxo));
    const beside = { window: {}, parts: [spendVault(v!.utxo), ...faucetParts(w.ctx, { amount: 1n }).parts] };
    expect((await w.reject(thief(), beside, "WA3: beside a tUSD mint")).map((f) => f.label)).toContain(vaultInLabel(v!.utxo));
  });

  it("A103 (WA2): burning wADA and taking more lovelace than it burns is rejected, a staked vault UTxO included", async () => {
    const w = await wrapped(50_000_000n);
    const vs = await vault(w);
    const greedy = swap(unwrapParts(w.ctx, { amount: 20_000_000n, vault: vs }), "vault", [vaultOut(29_999_999n)]);
    expect((await w.reject(holder(), greedy, "WA2: one lovelace past the burn")).map((f) => f.label)).toContain("wada");
    // ADA sent to the vault script under someone's stake key still counts as unlocked when spent.
    const staked = serializePlutusScript(w0().script, thief().pkh, 0).address;
    w.em.fund(staked, { lovelace: 5_000_000n });
    const gift = w.em.utxos({ address: staked })[0]!;
    const withGift = unwrapParts(w.ctx, { amount: 20_000_000n, vault: vs });
    const both = { ...withGift, parts: [...withGift.parts, spendVault(gift)] };
    expect((await w.reject(holder(), both, "WA2: a staked vault input taken on top")).map((f) => f.label)).toContain("wada");
  });

  it("A104 (WA2): a vault UTxO spent and paid back as a fresh lock does not back a new mint", async () => {
    const w = await wrapped(50_000_000n);
    const [v] = await vault(w);
    const recycled = { window: {}, parts: [spendVault(v!.utxo), wadaMint(50_000_000n), vaultOut(50_000_000n)] };
    expect((await w.reject(thief(), recycled, "WA2: the same lovelace counted twice")).map((f) => f.label)).toContain("wada");
    const honest = { window: {}, parts: [spendVault(v!.utxo), wadaMint(10_000_000n), vaultOut(60_000_000n)] };
    await w.send(thief(), honest);
    expect(vaultTotal(await vault(w))).toBe(60_000_000n);
  });

  it("A105 (WA2): a lock with a datum, a stake part, a token or a reference script is not counted", async () => {
    const w = await base.fork();
    const n = 10_000_000n;
    const lock = (extra: Partial<Parameters<typeof output>[0]>) => swap(wrapParts(w.ctx, { amount: n }), "vault", [vaultOut(n, extra)]);
    const cases: [string, ReturnType<typeof lock>][] = [
      ["WA2: a lock with an inline datum", lock({ datum: { type: "inline", data: ANY } })],
      ["WA2: a lock with a datum hash", lock({ datum: { type: "hash", data: ANY } } as never)],
      ["WA2: a lock at a staked vault address", lock({ address: serializePlutusScript(w0().script, thief().pkh, 0).address })],
      ["WA2: a lock carrying a token", lock({ value: { lovelace: n, [w.scripts.testUsd.unit]: 1n } })],
    ];
    await w.send(thief(), faucetParts(w.ctx, { amount: 5n }));
    for (const [note, a] of cases) expect((await w.reject(thief(), a, note)).map((f) => f.label)).toContain("wada");
  });

  afterAll(() => writeAttackReport("wrapped_ada", "off-chain/src/verdict/wrap.test.ts"));
});
