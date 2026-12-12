// The derived-market commands of verdict-cli.ts on the TxEmulator, run
// exactly as from the shell: market-create --combo, --range and --given,
// derived-propose, and resolver-run proposing every derived market whose legs
// decide it; then the keeper finding the formula of a market created
// elsewhere from its creation's message, and ignoring a message whose formula
// does not hash to the market's resolver. `runtimeFromEnv` is an emulator
// runtime and the records go to a temporary directory, so nothing is written
// under deployments/.

import { ready } from "@cardano-sdk/crypto";
import { message, MeshWallet, TxBuilder } from "@meshsdk/core";
import { registerWithdrawalScript } from "@contracts-library/meshjs";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { describe, expect, it, vi } from "vitest";

import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Connection, DEPLOYMENTS_DIR as dir, deployOn, questionsPath, recordQuestion, roleWallets, runtimeFromEnv, runtimeOn } from "./deploy-node.js";
import { derivedPath, findDerived, loadDerivedRecord } from "./derived-node.js";
import { derivedRound } from "./keepers/derived.js";
import type { ChainProvider } from "./node.js";
import { checkRangeLegs, formulaOfFlags, parseArgs, runVerdictCommand } from "./verdict-cli.js";
import {
  adaUsdQuestion,
  comboFormula,
  createDerivedMarketParts,
  createMarketParts,
  derivedResolver,
  derivedScripts,
  derivedTimeline,
  formulaLines,
  getMarket,
  givenFormula,
  listMarkets,
  type QuestionDoc,
  rangeFormula,
  readConfig,
  TUSD_NAME,
} from "./verdict/index.js";

vi.mock("./deploy-node.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./deploy-node.js")>();
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  return {
    ...actual,
    DEPLOYMENTS_DIR: mkdtempSync(`${tmpdir()}/verdict-derived-`),
    runtimeFromEnv: vi.fn(),
    recordQuestion: vi.fn(),
    questionsPath: vi.fn(actual.questionsPath),
  };
});

const A = "a1".repeat(32);
const B = "b2".repeat(32);

describe("derived options", () => {
  it("market-create takes one formula: --combo, --range, or --given with --then", () => {
    expect(parseArgs(["--combo", `${A}:no,${B}`], "market-create").flags).toEqual({ combo: `${A}:no,${B}` });
    expect(parseArgs(["m"], "derived-propose")).toEqual({ args: ["m"], flags: {} });
    expect(() => parseArgs(["m", "--combo", A], "derived-propose")).toThrow(/Unknown option --combo for derived-propose/);
    expect(formulaOfFlags({})).toBeNull();
    expect(formulaOfFlags({ combo: `${A}:no,${B.toUpperCase()}` })).toEqual(comboFormula([{ marketId: A, side: "No" }, { marketId: B, side: "Yes" }]));
    expect(formulaOfFlags({ range: `${A},${B}` })).toEqual(rangeFormula(A, B));
    expect(formulaOfFlags({ given: `${A}:no`, then: B })).toEqual(givenFormula(A, B, "No"));
    expect(() => formulaOfFlags({ combo: A, range: `${A},${B}` })).toThrow(/one formula/);
    expect(() => formulaOfFlags({ then: B })).toThrow(/--then goes with --given/);
    expect(() => formulaOfFlags({ given: A })).toThrow(/--given needs --then/);
    expect(() => formulaOfFlags({ range: `${A}:yes,${B}` })).toThrow(/Not a leg/);
    expect(() => formulaOfFlags({ range: A })).toThrow(/two market ids/);
    expect(() => formulaOfFlags({ combo: `${A}:void` })).toThrow(/Not a leg/);
    expect(() => formulaOfFlags({ combo: `${A},${A}:no` })).toThrow(/twice/);
    expect(() => formulaOfFlags({ given: A, then: A })).toThrow(/twice/);
  });

  it("--range takes two ADA/USD thresholds on the same minute, the lower one before the higher", () => {
    const at = Date.parse("2026-12-12T18:30:00Z");
    expect(() => checkRangeLegs([adaUsdQuestion("0.11", at), adaUsdQuestion("0.13", at)])).not.toThrow();
    // The other order could end Yes only if the two legs' resolvers contradicted each other.
    expect(() => checkRangeLegs([adaUsdQuestion("0.13", at), adaUsdQuestion("0.11", at)])).toThrow(/lower threshold's market before the higher one: 0.13 is not below 0.11/);
    expect(() => checkRangeLegs([adaUsdQuestion("0.12", at), adaUsdQuestion("0.12", at)])).toThrow(/0.12 is not below 0.12/);
    expect(() => checkRangeLegs([adaUsdQuestion("0.11", at), adaUsdQuestion("0.13", at + 60_000)])).toThrow(
      /same minute, not 2026-12-12T18:30:00.000Z and 2026-12-12T18:31:00.000Z/,
    );
    expect(() => checkRangeLegs(["Will A happen?", adaUsdQuestion("0.13", at)].map((q) => (typeof q === "string" ? { title: q, description: "", sources: [], voidRule: "" } : q)))).toThrow(
      /two ADA\/USD threshold markets/,
    );
    expect(() => checkRangeLegs([null, adaUsdQuestion("0.13", at)])).toThrow(/use --combo/);
  });
});

async function world() {
  await ready();
  const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
  const provider = em as unknown as ChainProvider;
  const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
  const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
  em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
  for (const r of ["creator", "resolver", "alice", "bob", "g1"] as const) em.fund(wallets[r].address, { lovelace: 500_000_000n });
  const conn: Connection = { network: "devnet", provider, networkInput: "preprod", builder, wallets, now: async () => em.time, waitFor: async () => {} };
  const { record } = await deployOn(conn);
  const rt = await runtimeOn(conn, record);
  vi.mocked(runtimeFromEnv).mockResolvedValue(rt);
  const questions = join(mkdtempSync(join(tmpdir(), "verdict-q-")), "devnet.questions.json");
  vi.mocked(questionsPath).mockReturnValue(questions);
  const out: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(" ")));
  const run = async (...argv: string[]) => {
    out.length = 0;
    await runVerdictCommand(argv[0]!, argv.slice(1));
    return out.join("\n");
  };
  const created = (text: string) => /Created (?:derived )?market ([0-9a-f]{64})/.exec(text)![1]!;
  return { em, rt, run, created, questions };
}

describe("derived commands (emulator)", () => {
  it("create a combo, a range and a conditional from the CLI; derived-propose and resolver-run propose them once the legs decide", async () => {
    const { em, rt, run, created, questions } = await world();
    expect(dir).toMatch(/verdict-derived-/);
    // The legs: plain markets the resolver's key answers.
    const leg = async (q: string) => created(await run("market-create", q, "--trading", "2m", "--resolution", "5m", "--claim", "1h"));
    // Start on a whole minute, so the two ADA/USD thresholds below are observed at the same one.
    em.advanceTo({ time: Math.ceil(em.time / 60_000) * 60_000 + 1_000 });
    const a = await leg("Will A happen?");
    const b = await leg("Will B happen?");
    const c = await leg("Will C happen?");
    // A range's legs: two ADA/USD thresholds, answered by alice's key here (so the resolver's round never fetches prices).
    const threshold = async (t: string) =>
      created(await run("market-create", "--ada-usd", t, "--trading", "2m", "--resolution", "5m", "--claim", "1h", "--resolver", "alice"));
    const lo = await threshold("0.11");
    const hi = await threshold("0.13");
    // The questions file the frontend reads (recordQuestion is stubbed here).
    const recorded = vi.mocked(recordQuestion).mock.calls.map((call) => call[1]);
    writeFileSync(questions, JSON.stringify(["Will A happen?", "Will B happen?", "Will C happen?", ...recorded]));

    await expect(run("market-create", "Q?", "--combo", `${a},${b}`)).rejects.toThrow(/question is written from its legs/);
    await expect(run("market-create", "--combo", `${a},${b}`, "--dao")).rejects.toThrow(/resolver is its formula/);
    await expect(run("market-create", "--combo", `${a},${"00".repeat(32)}`)).rejects.toThrow(/No market 0{64} on devnet to use as a leg/);

    const combo = await run("market-create", "--combo", `${a}:yes,${b}:yes`);
    expect(combo).toMatch(/Created derived market [0-9a-f]{64}\./);
    expect(combo).toMatch(/registered in this transaction/);
    const comboId = created(combo);
    // The question states the legs, by their own questions.
    const doc = vi.mocked(recordQuestion).mock.calls.at(-1)![1] as QuestionDoc;
    expect(doc.title).toBe(`Will "Will A happen?" end Yes and "Will B happen?" end Yes?`);
    expect(doc.sources).toEqual([`Verdict market ${a}: Will A happen?`, `Verdict market ${b}: Will B happen?`]);
    // The same formula again: the instance is registered already, so this creation does not register it.
    const again = await run("market-create", "--combo", `${a}:yes,${b}:yes`);
    expect(again).toMatch(/already registered/);
    const againId = created(again);
    await expect(run("market-create", "--range", `${a},${c}`)).rejects.toThrow(/two ADA\/USD threshold markets/);
    await expect(run("market-create", "--range", `${hi},${lo}`)).rejects.toThrow(/lower threshold's market before the higher one: 0.13 is not below 0.11/);
    const range = await run("market-create", "--range", `${lo},${hi}`);
    expect(range).toMatch(/Will ADA\/USD be at or above 0.11 and below 0.13 USD at /);
    const rangeId = created(range);
    const givenId = created(await run("market-create", "--given", `${c}:no`, "--then", `${b}`));

    // The record names each market's formula and instance, which is its resolver.
    expect(existsSync(derivedPath("devnet"))).toBe(true);
    const rec = loadDerivedRecord("devnet");
    expect(rec.markets.map((e) => e.marketId)).toEqual([comboId, againId, rangeId, givenId]);
    for (const e of rec.markets) {
      const md = (await getMarket(em, rt.scripts, e.marketId))!.datum;
      expect(md.resolver).toEqual({ kind: "single", credential: { kind: "script", hash: e.hash } });
      expect(e.txs.create).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(rec.markets[0]!.hash).toBe(rec.markets[1]!.hash);

    // Before the legs decide: nothing to propose.
    const ma = (await getMarket(em, rt.scripts, a))!.datum;
    em.advanceTo({ time: ma.resolveAfter + 1000 });
    await expect(run("derived-propose", comboId)).rejects.toThrow(/do not decide it yet/);
    await expect(run("derived-propose", a)).rejects.toThrow(/is not a derived market/);
    const waiting = await run("resolver-run", "--dry-run");
    expect(waiting).toMatch(new RegExp(`derived \\(resolver pays\\): wait on ${comboId.slice(0, 16)}… \\(the legs do not decide it yet`));

    // A ends Yes, B Yes, C No; ADA/USD ends inside the range (at or above 0.11, below 0.13).
    await run("market-propose", a, "yes");
    await run("market-propose", b, "yes");
    await run("market-propose", c, "no");
    const mlo = (await getMarket(em, rt.scripts, lo))!.datum;
    em.advanceTo({ time: Math.max(em.time, mlo.resolveAfter + 1000) });
    await run("market-propose", lo, "yes", "--as", "alice");
    await run("market-propose", hi, "no", "--as", "alice");
    const finals = await Promise.all([a, b, c, lo, hi].map(async (id) => (await getMarket(em, rt.scripts, id))!.datum.status));
    em.advanceTo({ time: Math.max(...finals.map((s) => (s.kind === "Proposed" ? s.finalizeAfter : 0))) + 1000 });

    const dry = await run("resolver-run", "--dry-run");
    expect(dry).toMatch(new RegExp(`would propose Yes on ${comboId.slice(0, 16)}… \\(from 2 of 2 legs\\)`));
    expect(dry).toMatch(new RegExp(`would propose Yes on ${rangeId.slice(0, 16)}… \\(from 2 of 2 legs\\)`));
    expect(dry).toMatch(new RegExp(`would propose Yes on ${givenId.slice(0, 16)}… \\(from 2 of 2 legs\\)`));

    // Anyone may propose: alice pays.
    const proposed = await run("derived-propose", comboId, "--as", "alice");
    expect(proposed).toMatch(new RegExp(`Proposed Yes for derived market ${comboId} from 2 leg\\(s\\)`));
    expect(proposed).toContain(`read leg ${a}`);
    expect((await getMarket(em, rt.scripts, comboId))!.datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });
    expect(loadDerivedRecord("devnet").markets.find((e) => e.marketId === comboId)!.txs.propose).toMatch(/^[0-9a-f]{64}$/);

    const round = await run("resolver-run");
    for (const id of [againId, rangeId, givenId]) {
      expect(round).toMatch(new RegExp(`derived \\(resolver pays\\): propose Yes on ${id.slice(0, 16)}…`));
      expect((await getMarket(em, rt.scripts, id))!.datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });
    }
    expect(await run("resolver-run")).toMatch(/derived \(resolver pays\): nothing to do/);
  }, 240_000);

  it("the keeper finds the formula of a market created elsewhere in its creation's message, and only when it hashes to the market's resolver", async () => {
    const { em, rt, run, created } = await world();
    const a = created(await run("market-create", "Will A happen?", "--trading", "2m", "--resolution", "5m", "--claim", "1h"));
    const b = created(await run("market-create", "Will B happen?", "--trading", "2m", "--resolution", "5m", "--claim", "1h"));
    const legs = (await listMarkets(em, rt.scripts)).filter((m) => [a, b].includes(m.datum.marketId));
    const settings = (await readConfig(em, rt.scripts))!;
    const seedOf = async () => (await rt.wallets.alice.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
    const terms = (resolverHash: string) => ({
      questionHash: "ab".repeat(32),
      collateral: { policy: rt.scripts.testUsd.hash, name: TUSD_NAME },
      unit: 2_000_000n,
      ...derivedTimeline(settings.datum.current, em.time, legs.map((l) => l.datum), { ttlMs: 60_000 }),
      resolver: derivedResolver(resolverHash),
      creator: rt.wallets.alice.address,
    });
    // The provider serves each creation's message and which transaction minted each beacon.
    const messages = new Map<string, string[]>();
    const minted = new Map<string, string>();
    Object.assign(em, {
      get: async (url: string) => {
        const meta = /^txs\/([0-9a-f]{64})\/metadata$/.exec(url);
        if (meta) return messages.has(meta[1]!) ? [{ label: "674", json_metadata: { msg: messages.get(meta[1]!) } }] : [];
        const asset = /^assets\/([0-9a-f]+)$/.exec(url);
        if (asset && minted.has(asset[1]!)) return { asset: asset[1], initial_mint_tx_hash: minted.get(asset[1]!) };
        throw Object.assign(new Error("Request failed with status code 404"), { response: { status: 404 } });
      },
    });

    // Alice creates a combo with the SDK, as the browser would: no record here.
    const f = comboFormula([{ marketId: a, side: "Yes" }, { marketId: b, side: "Yes" }]);
    const d = derivedScripts(rt.ctx, f);
    const honest = createDerivedMarketParts(rt.ctx, d, { seed: await seedOf(), settings, terms: terms(d.hash), now: em.time, ttlMs: 60_000, legs });
    const h1 = (await rt.send("alice", honest)).txHash;
    messages.set(h1, formulaLines(honest.marketId, f));
    minted.set(rt.scripts.outcome.hash + honest.marketId, h1);

    // And one whose message states another formula than the one its resolver commits to.
    const g = givenFormula(a, b);
    const dg = derivedScripts(rt.ctx, g);
    const lying = createMarketParts(rt.ctx, { seed: await seedOf(), settings, terms: terms(dg.hash), now: em.time, ttlMs: 60_000, knownScriptResolvers: [dg.hash] });
    const h2 = (await rt.send("alice", { ...lying, parts: [...lying.parts, registerWithdrawalScript(dg.script), message({ text: formulaLines(lying.marketId, f) })] })).txHash;
    messages.set(h2, formulaLines(lying.marketId, f));
    minted.set(rt.scripts.outcome.hash + lying.marketId, h2);

    expect(loadDerivedRecord("devnet").markets.map((e) => e.marketId)).not.toContain(honest.marketId);
    const sources = {
      read: async (h: string) => messages.get(h) ?? null,
      mintTx: async (m: { datum: { marketId: string } }) => minted.get(rt.scripts.outcome.hash + m.datum.marketId) ?? null,
    };
    // A provider whose asset index has not caught up with the creation yet, or
    // that serves it without its message for now: not derived for this round
    // only, and asked again next round.
    const honestMarket = (await getMarket(em, rt.scripts, honest.marketId))!;
    let mintReads = 0;
    expect(await findDerived(rt, honestMarket, { ...sources, mintTx: async () => (mintReads++, null) })).toBeNull();
    expect(await findDerived(rt, honestMarket, { ...sources, mintTx: async () => (mintReads++, null) })).toBeNull();
    expect(mintReads).toBe(2);
    expect(await findDerived(rt, honestMarket, { ...sources, read: async () => null })).toBeNull();
    expect(await findDerived(rt, honestMarket, { ...sources, read: async () => undefined })).toBeUndefined();
    const found = await findDerived(rt, honestMarket, sources);
    expect(found?.hash).toBe(d.hash);
    // Found once, it is kept: no further reads.
    expect((await findDerived(rt, honestMarket, { read: async () => null, mintTx: async () => null }))?.hash).toBe(d.hash);
    expect(await findDerived(rt, (await getMarket(em, rt.scripts, lying.marketId))!, sources)).toBeNull();

    em.advanceTo({ time: Math.max(...legs.map((l) => l.datum.resolveAfter)) + 1000 });
    await run("market-propose", a, "yes");
    await run("market-propose", b, "yes");
    const sb = (await getMarket(em, rt.scripts, b))!.datum.status;
    em.advanceTo({ time: (sb.kind === "Proposed" ? sb.finalizeAfter : 0) + 1000 });
    const out = await run("resolver-run");
    expect(out).toMatch(new RegExp(`derived \\(resolver pays\\): propose Yes on ${honest.marketId.slice(0, 16)}…`));
    expect(out).not.toContain(lying.marketId.slice(0, 16));
    expect((await getMarket(em, rt.scripts, honest.marketId))!.datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });
    expect((await getMarket(em, rt.scripts, lying.marketId))!.datum.status.kind).toBe("Open");
    // The same keeper round, called directly, has nothing left to do.
    expect(await derivedRound(rt, sources)).toEqual([]);
    // The record holds only the markets this CLI created.
    expect(loadDerivedRecord("devnet").markets.map((e) => e.marketId)).not.toContain(honest.marketId);
  }, 240_000);

  it("the guardian keeper checks a derived proposal against its legs, and as arbiter confirms one disputed, so the bond goes to the treasury", async () => {
    const { em, rt, run, created, questions } = await world();
    // The committee makes the dispute script the guardian of new markets.
    // One run registers it and proposes it, with the minimum claim window, in the same proposal.
    expect(await run("dispute-deploy", "--min-claim", "1d")).toMatch(/Registered the dispute guardian[\s\S]*Rerun after/);
    em.advanceTo({ time: (await readConfig(em, rt.scripts))!.datum.nextApply! + 1000 });
    expect(await run("dispute-deploy")).toMatch(/new markets are open to disputes/);

    const leg = async (q: string) => created(await run("market-create", q, "--trading", "2m", "--resolution", "5m"));
    const a = await leg("Will A happen?");
    const b = await leg("Will B happen?");
    writeFileSync(questions, JSON.stringify(["Will A happen?", "Will B happen?", ...vi.mocked(recordQuestion).mock.calls.map((call) => call[1])]));
    const comboId = created(await run("market-create", "--combo", `${a}:yes,${b}:yes`));
    const short = `${comboId.slice(0, 16)}…`;

    const ma = (await getMarket(em, rt.scripts, a))!.datum;
    em.advanceTo({ time: ma.resolveAfter + 1000 });
    await run("market-propose", a, "yes");
    await run("market-propose", b, "yes");
    const sb = (await getMarket(em, rt.scripts, b))!.datum.status;
    em.advanceTo({ time: (sb.kind === "Proposed" ? sb.finalizeAfter : 0) + 1000 });
    await run("derived-propose", comboId, "--as", "alice");

    // The guardian applies the formula to the legs on chain: it agrees, and vetoes nothing.
    const watch = await run("guardian-watch", "--veto", "--arbitrate");
    expect(watch).toMatch(new RegExp(`agrees Yes on ${short} \\(derived: from 2 of 2 legs\\)`));
    expect(watch).not.toMatch(/ALERT|veto|skip/);

    // Bob disputes the correct proposal anyway; the arbiter keeper confirms it.
    expect(await run("market-dispute", comboId)).toMatch(/bob disputed the proposal with a bond of 50 ADA/);
    expect((await getMarket(em, rt.scripts, comboId))!.datum.status.kind).toBe("Disputed");
    const arb = await run("guardian-watch", "--arbitrate");
    expect(arb).toMatch(new RegExp(`decide Yes on ${short} \\(derived: from 2 of 2 legs\\)`));
    expect(arb).not.toMatch(/ALERT/);
    expect((await getMarket(em, rt.scripts, comboId))!.datum.status).toEqual({ kind: "Decided", outcome: "Yes" });
    // Decided as proposed: the bond, less the settler's tip, goes to the treasury (DB3).
    expect(await run("bond-settle", "--as", "alice")).toMatch(/settled \(forfeited\)/);
    expect(await run("bonds")).toMatch(/No dispute bonds/);
  }, 240_000);
});
