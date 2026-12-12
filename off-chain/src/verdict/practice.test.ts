// Practice mode (`practice`) on its own ledger: Verdict deployed through
// runDeploy on a practice ledger, a market's life with the clock moved by
// hand, a snapshot written and opened again, and the refusals (PM1-PM6): the
// ledger and the scripts refuse here what they refuse on the TxEmulator, by
// the same script and redeemer. Then the live attack catalogue, put to a
// practice ledger that holds a market in every phase the catalogue needs:
// every attack is refused by the script the attack report recorded.

import { TxBuildError, TxBuilder } from "@meshsdk/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { recordRejection, writeAttackReport } from "./attacks.testkit.js";
import { challengeParts, type DisputeScripts, disputeScripts, registerDisputeParts, standFrom } from "./dispute.js";
import { setupWorld, type Key, type World } from "./emulator.testkit.js";
import { attackRow, LIVE_ATTACKS, runLiveAttacks, statedBudgets, verdictsOf } from "./live-attacks.js";
import { positionsPart, swap } from "./mutate.js";
import { applyConfigParts, compose, faucetParts, mintSetParts, placeOrderParts, proposeConfigParts, proposeResolutionParts } from "./parts.js";
import { ledgerOf, practiceWorld } from "./practice.testkit.js";
import { PracticeLedger, PracticeRejection, PracticeWallet, parseSnapshot, snapshotGaps } from "./practice.js";
import { createMarket, faucet, keyCred, market, mintSets, positions, sides, TTL, tusdOf } from "./scenario.testkit.js";

type Failure = Awaited<ReturnType<World["reject"]>>[number];

/** Record a refusal by a ledger rule for the attack report. */
function recordLedger(rule: string, note: string): void {
  recordRejection([{ tag: "LEDGER", index: 0, part: rule, logs: [] }], note);
}

/** Submit a transaction to the practice ledger, expecting a refusal; returns it. */
async function refused(ledger: PracticeLedger, tx: string | undefined): Promise<PracticeRejection> {
  if (tx === undefined) throw new Error("The transaction was not signed");
  try {
    await ledger.submitTx(tx);
  } catch (e) {
    if (e instanceof PracticeRejection) return e;
    throw e;
  }
  throw new Error("Expected the practice ledger to refuse the transaction, but it applied it");
}

describe("practice ledger", () => {
  let base: World;

  beforeAll(async () => {
    base = await practiceWorld();
  }, 180_000);

  afterAll(() => writeAttackReport("practice", "off-chain/src/verdict/practice.test.ts"));

  it("deploys Verdict through runDeploy and reads it back", async () => {
    const w = await base.fork();
    const settings = await w.config();
    expect(settings.datum.current.paused).toBe(false);
    const ledger = ledgerOf(w);
    expect(ledger.accounts().length).toBeGreaterThan(0);
    expect(ledger.history().length).toBeGreaterThan(3);
  }, 120_000);

  it("mints sets on a market and exports a snapshot that opens again", async () => {
    const w = await base.fork();
    const trader = w.traders[0]!;
    await faucet(w, trader, 50_000_000n);
    const { marketId } = await createMarket(w);
    await mintSets(w, trader, marketId, 3n);
    expect(positions(w, trader, marketId)).toMatchObject({ yes: 3n, no: 3n });
    const snap = parseSnapshot(JSON.parse(JSON.stringify(ledgerOf(w).exportSnapshot("test"))));
    expect(snapshotGaps(snap, w.record)).toEqual([]);
    const again = await PracticeLedger.open(snap);
    expect(again.now()).toBe(ledgerOf(w).now());
    const m = await market(w, marketId);
    const held = await again.fetchUTxOs(m.utxo.input.txHash, m.utxo.input.outputIndex);
    expect(held).toEqual([m.utxo]);
    expect(again.supplyOf(w.scripts.outcome.hash).size).toBe(ledgerOf(w).supplyOf(w.scripts.outcome.hash).size);
    expect(tusdOf(w, trader)).toBeLessThan(50_000_000n);
  }, 120_000);

  it("a practice wallet gets test ADA and signs", async () => {
    const w = await base.fork();
    const ledger = ledgerOf(w);
    const wallet = await PracticeWallet.create(ledger);
    ledger.fund(wallet.address, 100_000_000n);
    expect(await wallet.getLovelace()).toBe("100000000");
  }, 120_000);

  it("PM1: a transaction its signer did not sign never lands", async () => {
    const w = await base.fork();
    const ledger = ledgerOf(w);
    const t = w.traders[0]!;
    const before = ledger.history().length;
    const built = await w.build(t, faucetParts(w.ctx, { amount: 1_000_000n }));
    const r = await refused(ledger, built.tx);
    expect(r.phase).toBe(1);
    expect(r.rule).toMatch(/Missing.*(KeyHash|Witness)/i);
    recordLedger(r.rule, "PM1: a faucet mint submitted without its payer's signature");
    expect(ledger.history()).toHaveLength(before);
  }, 120_000);

  it("PM2: the second of two transactions spending one UTxO never lands", async () => {
    const w = await base.fork();
    const ledger = ledgerOf(w);
    const t = w.traders[0]!;
    // Both are built before either is applied: they spend the same wallet UTxOs.
    const a = await w.build(t, faucetParts(w.ctx, { amount: 1_000_000n }));
    const b = await w.build(t, faucetParts(w.ctx, { amount: 2_000_000n }));
    for (const x of [a, b]) await x.sign({ signers: [t.signer] });
    await a.submit();
    const r = await refused(ledger, b.signedTx);
    expect(r.phase).toBe(1);
    expect(r.rule).toMatch(/Utxo|Input/i);
    recordLedger(r.rule, "PM2: a transaction spending a UTxO another transaction already spent");
  }, 120_000);

  it("PM3: a transaction whose validity ended before the clock jumped never lands", async () => {
    const w = await base.fork();
    const ledger = ledgerOf(w);
    const t = w.traders[0]!;
    await faucet(w, t, 10_000_000n);
    const { marketId } = await createMarket(w);
    const m = await market(w, marketId);
    const settings = await w.config();
    const built = await w.build(t, mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: [], k: 1n, now: w.now(), ttlMs: TTL }));
    await built.sign({ signers: [t.signer] });
    ledger.jumpTo(w.now() + TTL + 60_000);
    const r = await refused(ledger, built.signedTx);
    expect(r.phase).toBe(1);
    expect(r.rule).toMatch(/Expired|Validity|Interval/i);
    recordLedger(r.rule, "PM3: a mint submitted after the clock moved past its validity interval");
  }, 120_000);

  it("PM4 (K2): a script refuses here what it refuses on the TxEmulator, by the same redeemer", async () => {
    const em = await setupWorld();
    const results: Failure[][] = [];
    for (const w of [await base.fork(), em]) {
      const t = w.traders[0]!;
      await faucet(w, t, 50_000_000n);
      const { marketId } = await createMarket(w);
      const m = await market(w, marketId);
      const settings = await w.config();
      const ok = mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: [], k: 10n, now: w.now(), ttlMs: TTL });
      const bad = swap(ok, "positions", [positionsPart(w.ctx, marketId, 10n, 9n)]);
      if (w === em) {
        // Not recorded: the TxEmulator's row is must-reject's A9.
        try {
          await w.build(t, bad);
          throw new Error("the TxEmulator accepted it");
        } catch (e) {
          if (!TxBuildError.is(e, "EVALUATION_FAILED")) throw e;
          results.push(e.details.failures.map((f) => ({ tag: f.tag, index: f.index, label: f.label, part: f.part, logs: f.logs })));
        }
      } else {
        results.push(await w.reject(t, bad, "PM4, K2: minting 10 YES with 9 NO, evaluated by the practice ledger"));
      }
    }
    const [practice, emulator] = results.map((fs) => fs!.map((f) => `${f.tag}:${f.index}:${f.label ?? ""}`).sort());
    expect(practice).toEqual(emulator);
    expect(practice).toContain("REWARD:0:accountant");
  }, 180_000);

  it("PM4 (K2): a signed transaction a script refuses never lands, and the ledger names the redeemer", async () => {
    const w = await base.fork();
    const ledger = ledgerOf(w);
    const t = w.traders[0]!;
    await faucet(w, t, 50_000_000n);
    const { marketId } = await createMarket(w);
    const m = await market(w, marketId);
    const settings = await w.config();
    const ok = mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: [], k: 10n, now: w.now(), ttlMs: TTL });
    const bad = swap(ok, "positions", [positionsPart(w.ctx, marketId, 10n, 9n)]);
    // Built with every budget stated, so nothing evaluates it before the ledger does.
    const params = await ledger.fetchProtocolParameters();
    const builder = new TxBuilder({ network: "preprod", provider: ledger, evaluator: statedBudgets({ mem: Number(params.maxTxExMem), steps: Number(params.maxTxExSteps) }) });
    const built = await builder.build(compose(bad), { payer: t.address });
    await built.sign({ signers: [t.signer] });
    const before = ledger.history().length;
    const r = await refused(ledger, built.signedTx);
    expect(r.phase).toBe(2);
    const redeemer = built.redeemers.find((x) => x.tag === r.failure!.tag && x.index === r.failure!.index);
    expect(redeemer?.label).toBe("accountant");
    expect(r.failure!.scriptHash).toBe(w.scripts.pool.hash);
    recordRejection([{ tag: r.failure!.tag, index: r.failure!.index, label: redeemer!.label, part: "accountant", logs: r.failure!.logs }], "PM4, K2: a signed mint of 10 YES with 9 NO, submitted to the practice ledger");
    expect(ledger.history()).toHaveLength(before);
  }, 120_000);

  it("PM5: the clock only moves forward, to the earliest slot at or after the time asked", async () => {
    const w = await base.fork();
    const ledger = ledgerOf(w);
    const t0 = ledger.now();
    const c = ledger.jumpTo(t0 + 1_500);
    expect(c.now).toBeGreaterThanOrEqual(t0 + 1_500);
    expect(c.now - (t0 + 1_500)).toBeLessThan(1_000);
    expect(() => ledger.jumpTo(t0)).toThrow(/forward/);
    expect(ledger.now()).toBe(c.now);
  }, 120_000);

  it("PM6: a snapshot without the deployment's settings or one of its reference scripts does not open as that deployment", async () => {
    const w = await base.fork();
    const snap = ledgerOf(w).exportSnapshot("test");
    const pool = w.record.refs?.pool;
    expect(pool).toBeTruthy();
    const without = { ...snap, utxos: snap.utxos.filter((u) => `${u.input.txHash}#${u.input.outputIndex}` !== `${pool!.txHash}#${pool!.outputIndex}`) };
    expect(snapshotGaps(parseSnapshot(JSON.parse(JSON.stringify(without))), w.record)).toEqual([expect.stringMatching(/pool/)]);
    const smUnit = w.record.settingsNfts.sm;
    const noSm = { ...snap, utxos: snap.utxos.filter((u) => !u.output.amount.some((a) => a.unit === smUnit)) };
    expect(snapshotGaps(parseSnapshot(JSON.parse(JSON.stringify(noSm))), w.record).join(" ")).toMatch(/S_M/);
  }, 120_000);
});

describe("the live attack catalogue on a practice ledger with a market in every phase", () => {
  const CW = 30 * 60_000;
  const BOND = 50_000_000n;
  let w: World;
  let dispute: DisputeScripts;

  beforeAll(async () => {
    // A challenge window long enough that a proposal and a dispute stay open
    // while the attacks are built (the catalogue keeps two minutes of margin).
    w = await practiceWorld(Date.UTC(2026, 11, 10, 12), { challengeWindow: CW });
    const ledger = ledgerOf(w);
    const [mm, trader, challenger] = w.traders as [Key, Key, Key];
    for (const k of [mm, trader, challenger]) await faucet(w, k, 500_000_000n);

    // A market past its claim deadline, with collateral left in its pools.
    const swept = await createMarket(w);
    await mintSets(w, trader, swept.marketId, 2n);
    ledger.jumpTo(swept.terms.claimDeadline + 1_000);

    // The dispute script becomes the guardian of new markets.
    dispute = disputeScripts(w.ctx, { arbiter: { kind: "script", hash: w.scripts.gNs.hash }, bond: BOND });
    await w.send(w.deployer, registerDisputeParts(dispute));
    const signers = w.committee.slice(0, 2).map((k) => k.pkh);
    let settings = await w.config();
    await w.send(w.deployer, proposeConfigParts(w.ctx, { settings, next: { ...settings.datum.current, guardian: { kind: "script", hash: dispute.hash } }, scUtxo: await w.sc(), signers, now: w.now() }));
    settings = await w.config();
    ledger.jumpTo(settings.datum.nextApply! + 1_000);
    await w.send(w.deployer, applyConfigParts(w.ctx, { settings, scUtxo: await w.sc(), signers, now: w.now() }));

    // A proposed market and a disputed one.
    const proposed = await createMarket(w);
    const disputed = await createMarket(w);
    for (const id of [proposed.marketId, disputed.marketId]) await mintSets(w, trader, id, 2n);
    ledger.jumpTo(Math.max(proposed.terms.resolveAfter, disputed.terms.resolveAfter) + 1_000);
    for (const id of [proposed.marketId, disputed.marketId]) {
      await w.send(w.resolver, proposeResolutionParts(w.ctx, { market: await market(w, id), outcome: "Yes", auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL }));
    }
    await w.send(challenger, challengeParts(w.ctx, dispute, { market: await market(w, disputed.marketId), challenger: challenger.address, now: w.now(), ttlMs: TTL }));
    expect(standFrom((await market(w, disputed.marketId)).datum)! - w.now()).toBeGreaterThan(5 * 60_000);

    // A trading market with pools and an ask on its book, trading for three hours.
    const settingsNow = await w.config();
    const trading = await createMarket(w, { unit: 1_000_000n, terms: { cutoff: w.now() + 3 * 3_600_000, resolveAfter: w.now() + 3 * 3_600_000, resolutionTimeout: w.now() + 4 * 3_600_000, claimDeadline: w.now() + 4 * 3_600_000 + 2 * CW + settingsNow.datum.current.minClaimWindow } });
    await mintSets(w, mm, trading.marketId, 10n);
    const md = (await market(w, trading.marketId)).datum;
    await w.send(mm, placeOrderParts(w.ctx, { owner: keyCred(mm), offer: sides(w, trading.marketId).yes, amount: 5n, ask: w.tusd, price: { num: 620_000n, den: 1n }, market: md, now: w.now(), validUntil: md.cutoff }));
  }, 300_000);

  it("refuses every attack of the catalogue, by the script the attack report recorded", async () => {
    const ledger = ledgerOf(w);
    const before = ledger.history().length;
    const results = await runLiveAttacks({ provider: ledger, network: "preprod", ctx: w.ctx, now: ledger.now(), dispute, evaluate: verdictsOf(ledger), onePerAttack: true });
    const rows = results.map(attackRow);
    const byKey = new Map<string, (typeof rows)[number][]>();
    for (const r of rows) byKey.set(r.attack, [...(byKey.get(r.attack) ?? []), r]);
    for (const a of LIVE_ATTACKS) {
      const mine = byKey.get(a.key) ?? [];
      const evaluated = mine.find((r) => r.verdict);
      expect(evaluated, `${a.key}: ${mine.map((r) => r.skipped ?? r.error).join("; ")}`).toBeDefined();
      expect(evaluated!.verdict, a.key).toBe("refused");
      expect(evaluated!.refusedBy, a.key).toEqual(expect.arrayContaining(a.expected));
      expect(evaluated!.matches, a.key).toBe(true);
    }
    // Evaluated, never applied.
    expect(ledger.history()).toHaveLength(before);
  }, 300_000);
});
