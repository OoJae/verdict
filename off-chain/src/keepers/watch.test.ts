// The resolver and guardian keepers on the TxEmulator, with stubbed price
// sources: the resolver proposes what it observes; the guardian agrees with
// a matching proposal, vetoes a wrong one and decides the disputed market.
// A source that does not answer is never read as "no candle", nor is Kraken
// past its 12 hours of history; a proposal without a message still leads the
// guardian to its question; a disputed market's evidence is read back from
// the guardian's own veto or the proposal; the guardian alerts only on the
// questions it is expected to check; each round takes markets by deadline;
// and one market's failing step does not stop the round.

import { ready } from "@cardano-sdk/crypto";
import { MeshWallet, TxBuilder, type UTxO } from "@meshsdk/core";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Connection, deployOn, roleWallets, runtimeOn, type VerdictRuntime } from "../deploy-node.js";
import { deployDispute, requireDispute } from "../dispute-node.js";
import type { ChainProvider } from "../node.js";
import {
  applyConfigParts,
  challengeParts,
  createMarketParts,
  creationLines,
  decodeMarketDatum,
  type Evidence,
  evidenceLines,
  getMarket,
  guardianOf,
  listMarkets,
  type MarketConfig,
  type MarketUtxo,
  marketTimeline,
  type Outcome,
  proposeConfigParts,
  proposeResolutionParts,
  type QuestionDoc,
  questionText,
  readCommittee,
  readConfig,
  TUSD_NAME,
  vetoParts,
} from "../verdict/index.js";
import { adaUsdQuestion, type Observation } from "./ada-usd.js";
import { type MarketStep, withChainQuestions } from "./questions.js";
import {
  adaUsdTerms,
  assess,
  EVIDENCE_WALK,
  guardianRound,
  type KeeperEvent,
  questionsByHash,
  resolverRound,
  statedEvidence,
  withMessage,
} from "./watch.js";

const MIN = 60_000;
const at = (p: number): (() => Promise<Observation>) => async () => ({ kraken: p, coinbase: p });
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const pairs = (events: KeeperEvent[]) => events.map((e) => [e.action, e.outcome]);

afterEach(() => vi.unstubAllGlobals());

async function world() {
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
  return { em, rt: await runtimeOn(conn, record) };
}

/**
 * A market asking "ADA/USD at or above `threshold` at its cutoff?" (or
 * `question`, with no creation message), with a 10-minute (or `resolutionMs`)
 * resolution window.
 */
async function market(
  rt: VerdictRuntime,
  em: TxEmulator,
  threshold: string,
  opts: { resolutionMs?: number; announce?: boolean; question?: string | QuestionDoc } = {},
): Promise<{ id: string; doc: QuestionDoc; questionHash: string; observeAt: number; tx: string }> {
  const settings = (await readConfig(em, rt.scripts))!;
  const now = em.time;
  const tl = marketTimeline(settings.datum.current, now, { ttlMs: 60_000, tradingMs: 2 * 60_000 });
  const cutoff = Math.ceil(tl.cutoff / 60_000) * 60_000;
  const doc = adaUsdQuestion(threshold, cutoff);
  const questionHash = sha256(questionText(opts.question ?? doc));
  const seed = (await rt.wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
  const resolution = opts.resolutionMs ?? 10 * MIN;
  const create = createMarketParts(rt.ctx, {
    seed,
    settings,
    terms: {
      questionHash,
      collateral: { policy: rt.scripts.testUsd.hash, name: TUSD_NAME },
      unit: 1_000_000n,
      ...tl,
      cutoff,
      resolveAfter: cutoff,
      resolutionTimeout: cutoff + resolution,
      claimDeadline: Math.max(cutoff + 60 * MIN, cutoff + resolution + 2 * settings.datum.current.challengeWindow + 60 * MIN),
      resolver: { kind: "single", credential: { kind: "key", hash: rt.wallets.resolver.pkh } },
      creator: rt.wallets.creator.address,
    },
    now,
    ttlMs: 60_000,
  });
  // The creation message names the question, as the CLI's and the browser's do.
  const lines = creationLines({ marketId: create.marketId, questionHash, terms: { threshold, observeAt: cutoff } });
  const built = await rt.send("creator", opts.announce ? withMessage(create, lines) : create, ["resolver"]);
  return { id: create.marketId, doc, questionHash, observeAt: cutoff, tx: built.txHash };
}

/** The committee sets a config (propose, wait, apply). */
async function govern(rt: VerdictRuntime, em: TxEmulator, patch: Partial<MarketConfig>) {
  const signers = [rt.wallets.c1.pkh, rt.wallets.c2.pkh];
  let s = (await readConfig(em, rt.scripts))!;
  const sc = (await readCommittee(em, rt.scripts))!;
  const a = proposeConfigParts(rt.ctx, { settings: s, next: { ...s.datum.current, ...patch }, scUtxo: sc.utxo, signers, now: em.time });
  await rt.send("deployer", a, ["c1", "c2"]);
  em.advanceTo({ time: a.nextApply + 61_000 });
  s = (await readConfig(em, rt.scripts))!;
  await rt.send("deployer", applyConfigParts(rt.ctx, { settings: s, scUtxo: sc.utxo, signers, now: em.time }), ["c1", "c2"]);
}

/**
 * Kraken and Coinbase as fetch sees them at the emulator's time, both at
 * `price`. Kraken serves its last 720 one-minute candles whatever `since`
 * asks for, and refuses with its rate-limit error while `krakenRefuses`.
 */
function stubSources(em: TxEmulator, price: number, o: { krakenRefuses?: boolean } = {}) {
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.includes("kraken")) {
      if (o.krakenRefuses) return Response.json({ error: ["EGeneral:Too many requests"], result: {} });
      const since = Number(new URL(url).searchParams.get("since"));
      const now = Math.floor(em.time / MIN) * 60;
      const rows = [];
      for (let t = Math.ceil(Math.max(since, now - 720 * 60) / 60) * 60; t <= now; t += 60) {
        rows.push([t, `${price}`, `${price}`, `${price}`, `${price}`, `${price}`, "1", 1]);
      }
      return Response.json({ error: [], result: { ADAUSD: rows, last: now } });
    }
    const end = Date.parse(new URL(url).searchParams.get("end")!) / 1000;
    return Response.json([[end - 60, price, price, price, price, 1]]);
  });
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

/** Propose `outcome` as the resolver, with `lines` as its message when given. */
async function propose(rt: VerdictRuntime, em: TxEmulator, id: string, outcome: Outcome, lines?: string[]) {
  const mk = (await getMarket(em, rt.scripts, id))!;
  const a = proposeResolutionParts(rt.ctx, { market: mk, outcome, auth: { kind: "key", keyHash: rt.wallets.resolver.pkh }, now: em.time, ttlMs: 60_000 });
  return rt.send("resolver", lines ? withMessage(a, lines) : a);
}

/** The guardian (g1 + g2) vetoes by hand, as `market-veto` does: no message. */
async function vetoBare(rt: VerdictRuntime, em: TxEmulator, id: string, ttlMs = 60_000) {
  const mk = (await getMarket(em, rt.scripts, id))!;
  const auth = guardianOf(rt.ctx, null, mk.datum, [rt.wallets.g1.pkh, rt.wallets.g2.pkh]);
  return rt.send("g1", vetoParts(rt.ctx, { market: mk, auth, now: em.time, ttlMs }), ["g1", "g2"]);
}

/**
 * The emulator answering what the keepers read with `get` as a
 * Blockfrost-compatible provider does: a transaction's CIP-20 message (from
 * `messages`) and its inputs and outputs. Anything else is a 404.
 */
function servedAsBlockfrost(em: TxEmulator, messages: Map<string, string[]>) {
  const row = (u: UTxO) => ({
    tx_hash: u.input.txHash,
    output_index: u.input.outputIndex,
    address: u.output.address,
    amount: u.output.amount,
    inline_datum: u.output.plutusData ?? null,
    collateral: false,
    reference: false,
  });
  Object.assign(em, {
    get: async (url: string) => {
      const meta = /^txs\/([0-9a-f]{64})\/metadata$/.exec(url);
      if (meta) return messages.has(meta[1]!) ? [{ label: "674", json_metadata: { msg: messages.get(meta[1]!) } }] : [];
      const utxos = /^txs\/([0-9a-f]{64})\/utxos$/.exec(url);
      if (utxos) {
        const info = await em.fetchTxInfo(utxos[1]!);
        return { hash: utxos[1], inputs: info.inputs.map(row), outputs: info.outputs.map(row) };
      }
      throw Object.assign(new Error("Request failed with status code 404"), { response: { status: 404 } });
    },
  });
}

/** When a live market's step stops being possible: the end of its challenge window, or its decide_by. */
const deadlineOf = (u: UTxO) => {
  try {
    const st = decodeMarketDatum(u.output.plutusData!).status;
    return st.kind === "Proposed" ? st.finalizeAfter : st.kind === "Disputed" ? st.decideBy : 0;
  } catch {
    return 0;
  }
};

/** `rt` reading through a provider that lists the markets in the reverse of the order the guardian should take them: from the latest deadline to the earliest. */
function listedBackwards(rt: VerdictRuntime): VerdictRuntime {
  const provider = new Proxy(rt.provider, {
    get: (target, key) => {
      if (key === "fetchAddressUTxOs") {
        return async (address: string, asset?: string) => {
          const utxos = await target.fetchAddressUTxOs(address, asset);
          return address === rt.scripts.outcome.address ? [...utxos].sort((x, y) => deadlineOf(y) - deadlineOf(x)) : utxos;
        };
      }
      const v: unknown = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { ...rt, provider };
}

describe("ADA/USD question terms", () => {
  it("reads back the threshold and time a question document states", () => {
    const t = Date.parse("2026-12-31T00:00:00Z");
    expect(adaUsdTerms(adaUsdQuestion("0.1300", t))).toEqual({ threshold: "0.1300", observeAt: t });
    expect(adaUsdTerms({ ...adaUsdQuestion("0.1300", t), voidRule: "never" })).toBeNull();
    expect(adaUsdTerms({ ...adaUsdQuestion("0.1300", t), title: "Will it rain?" })).toBeNull();
  });
});

describe("resolver and guardian keepers (emulator)", () => {
  it("proposes the observed answer; the guardian agrees, or vetoes and decides", async () => {
    const { em, rt } = await world();
    const right = await market(rt, em, "0.1250");
    const wrong = await market(rt, em, "0.1250");
    const questions = questionsByHash([right.doc]);
    expect(questions.size).toBe(1);

    // Before the observation time, nothing to propose.
    expect((await resolverRound(rt, questions, { observe: at(0.13) })).every((e) => e.action !== "propose")).toBe(true);

    em.advanceTo({ time: adaUsdTerms(right.doc)!.observeAt + 2 * 60_000 });
    // The same question serves both markets (same hash).
    const proposed = await resolverRound(rt, questions, { observe: at(0.13) });
    expect(proposed.filter((e) => e.action === "propose").map((e) => e.outcome)).toEqual(["Yes", "Yes"]);
    for (const { id } of [right, wrong]) {
      expect((await getMarket(em, rt.scripts, id))!.datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });
    }

    // A guardian that observes the same agrees with both and does nothing.
    const agree = await guardianRound(rt, questions, { observe: at(0.13), veto: true });
    expect(agree.map((e) => e.action)).toEqual(["agrees", "agrees"]);

    // A guardian that observes 0.12 (No) only reports without --veto, then vetoes both.
    const report = await guardianRound(rt, questions, { observe: at(0.12) });
    expect(report.map((e) => e.action)).toEqual(["disagrees", "disagrees"]);
    const vetoed = await guardianRound(rt, questions, { observe: at(0.12), veto: true });
    expect(vetoed.map((e) => e.action)).toEqual(["veto", "veto"]);
    em.advanceTo({ time: em.time + 1_000 });
    const decided = await guardianRound(rt, questions, { observe: at(0.12), arbitrate: true });
    expect(decided.map((e) => [e.action, e.outcome])).toEqual([
      ["decide", "No"],
      ["decide", "No"],
    ]);
    expect((await getMarket(em, rt.scripts, right.id))!.datum.status).toEqual({ kind: "Decided", outcome: "No" });
  }, 120_000);

  it("skips markets without a published ADA/USD question", async () => {
    const { em, rt } = await world();
    const m = await market(rt, em, "0.1250");
    em.advanceTo({ time: adaUsdTerms(m.doc)!.observeAt + 2 * 60_000 });
    const events = await resolverRound(rt, new Map(), { observe: at(0.13) });
    expect(events).toEqual([{ marketId: m.id, action: "wait", note: "no published question document" }]);
  }, 120_000);
});

describe("a source that does not answer is not a source without a candle", () => {
  const t = Date.parse("2026-12-11T12:00:00Z");
  const doc = adaUsdQuestion("0.1250", t);
  const fake = { utxo: { input: { txHash: "01".repeat(32), outputIndex: 0 } }, datum: { marketId: "aa".repeat(32), questionHash: sha256(questionText(doc)) } } as MarketUtxo;
  const questions = questionsByHash([doc]);
  const seen = (o: Observation) => ({ observe: async () => o });

  it("waits on a source that failed however late it is, and applies the void rule only to an answered 'no candle'", async () => {
    const refused: Observation = { kraken: null, coinbase: 0.13, errors: { kraken: "EGeneral:Too many requests" } };
    for (const late of [2 * MIN, 11 * MIN, 6 * 60 * MIN]) {
      const a = await assess(fake, questions, t + late, seen(refused));
      expect(a.answer).toBeUndefined();
      expect(a.skipped).toBe("a source did not answer (Kraken: EGeneral:Too many requests)");
    }
    // An answered "no candle" waits out the grace period, then gives Void.
    expect((await assess(fake, questions, t + 2 * MIN, seen({ kraken: null, coinbase: 0.13 }))).answer).toBeUndefined();
    expect((await assess(fake, questions, t + 11 * MIN, seen({ kraken: null, coinbase: 0.13 }))).answer).toBe("Void");
  });

  it("past Kraken's 12 h of history, takes Kraken's close from the market's evidence, and never answers Void for the want of it", async () => {
    const late = t + 13 * 60 * MIN;
    const gone: Observation = { kraken: null, coinbase: 0.13 };
    const stated = (kraken: number | null, over: Partial<{ marketId: string; threshold: string }> = {}) => async () => ({
      action: "propose",
      outcome: "Yes" as const,
      marketId: over.marketId ?? fake.datum.marketId,
      questionHash: fake.datum.questionHash,
      observation: { kraken, coinbase: 0.13 },
      threshold: over.threshold ?? "0.1250",
      observeAt: t,
    });
    const withEvidence = await assess(fake, questions, late, { ...seen(gone), evidence: stated(0.13) });
    expect(withEvidence.answer).toBe("Yes");
    expect(withEvidence.observation).toEqual({ kraken: 0.13, coinbase: 0.13 });
    // No evidence, evidence about another market or other terms, or evidence that states no Kraken close: no answer.
    for (const evidence of [undefined, async () => null, stated(0.13, { marketId: "bb".repeat(32) }), stated(0.13, { threshold: "0.1" }), stated(null)]) {
      const a = await assess(fake, questions, late, { ...seen(gone), evidence });
      expect(a.answer).toBeUndefined();
      expect(a.skipped).toMatch(/Kraken no longer serves that minute/);
    }
    // Coinbase answering with no candle is Void whatever Kraken's close was.
    expect((await assess(fake, questions, late, seen({ kraken: null, coinbase: null }))).answer).toBe("Void");
  });

  it("a Kraken refusal after the grace period: the guardian cannot check, raises an alert, and does not veto", async () => {
    const { em, rt } = await world();
    await govern(rt, em, { challengeWindow: 15 * MIN }); // as on preprod
    const m = await market(rt, em, "0.1250");
    const questions = questionsByHash([m.doc]);
    stubSources(em, 0.13);
    em.advanceTo({ time: m.observeAt + 2 * MIN });
    expect(pairs(await resolverRound(rt, questions))).toEqual([["propose", "Yes"]]);
    em.advanceTo({ time: m.observeAt + 11 * MIN });
    expect((await guardianRound(rt, questions, { veto: true })).map((e) => e.action)).toEqual(["agrees"]);
    // The next round, Kraken rate-limits. Nothing else changed.
    stubSources(em, 0.13, { krakenRefuses: true });
    expect(await guardianRound(rt, questions, { veto: true })).toEqual([
      { marketId: m.id, action: "cannot check", level: "alert", note: "a source did not answer (Kraken: EGeneral:Too many requests)" },
    ]);
    expect((await getMarket(em, rt.scripts, m.id))!.datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });
  }, 120_000);

  it("13 h in, with a 24 h challenge window: the guardian checks each proposal's stated Kraken close against Coinbase", async () => {
    const { em, rt } = await world();
    await govern(rt, em, { challengeWindow: 24 * 60 * MIN });
    const messages = recordMessages(rt);
    const right = await market(rt, em, "0.1250");
    const wrong = await market(rt, em, "0.1250");
    const bare = await market(rt, em, "0.1250");
    const questions = questionsByHash([right.doc]);
    stubSources(em, 0.13);
    servedAsBlockfrost(em, messages);
    em.advanceTo({ time: right.observeAt + 2 * MIN });
    // `wrong` proposes No although its own evidence gives Yes; `bare` proposes with no message.
    const terms = { threshold: "0.1250", observeAt: right.observeAt };
    const claims = { questionHash: right.questionHash, observation: { kraken: 0.13, coinbase: 0.13 }, terms };
    await propose(rt, em, wrong.id, "No", evidenceLines({ action: "propose", outcome: "No", marketId: wrong.id, ...claims }));
    await propose(rt, em, bare.id, "Yes");
    // The resolver proposes `right` with its evidence.
    expect(pairs(await resolverRound(rt, questions))).toEqual([["propose", "Yes"]]);
    const messageOf = async (h: string) => messages.get(h) ?? null;
    em.advanceTo({ time: right.observeAt + 11 * 60 * MIN });
    const byMarket = (events: KeeperEvent[]) => Object.fromEntries(events.map((e) => [e.marketId, [e.action, e.outcome ?? null]]));
    expect(byMarket(await guardianRound(rt, questions, { messageOf }))).toEqual({
      [right.id]: ["agrees", "Yes"],
      [wrong.id]: ["disagrees", "Yes"],
      [bare.id]: ["agrees", "Yes"],
    });
    // Past Kraken's history: Kraken now answers with no candle for that minute.
    em.advanceTo({ time: right.observeAt + 13 * 60 * MIN });
    const r = await guardianRound(rt, questions, { veto: true, arbitrate: true, messageOf });
    expect(byMarket(r)).toEqual({
      [right.id]: ["agrees", "Yes"],
      [wrong.id]: ["veto", "Yes"],
      [bare.id]: ["cannot check", null],
    });
    expect(r.find((e) => e.marketId === bare.id)).toMatchObject({ level: "alert", note: expect.stringMatching(/no evidence on chain states its close/) });
    expect((await getMarket(em, rt.scripts, right.id))!.datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });
    expect((await getMarket(em, rt.scripts, bare.id))!.datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });
    // The veto states how it read Kraken; the guardian decides from its own evidence.
    const veto = r.find((e) => e.marketId === wrong.id)!;
    expect(messages.get(veto.txHash!)).toContain("kraken close as stated on chain (past its 12 h)");
    em.advanceTo({ time: em.time + MIN });
    const decided = await guardianRound(rt, questions, { veto: true, arbitrate: true, messageOf });
    expect(decided.find((e) => e.marketId === wrong.id)).toMatchObject({ action: "decide", outcome: "Yes" });
    expect((await getMarket(em, rt.scripts, wrong.id))!.datum.status).toEqual({ kind: "Decided", outcome: "Yes" });
  }, 120_000);

  it("a resolver back 13 h late does not propose Void for the want of Kraken's history", async () => {
    const { em, rt } = await world();
    const m = await market(rt, em, "0.1250", { resolutionMs: 4 * 24 * 60 * MIN });
    stubSources(em, 0.13);
    em.advanceTo({ time: m.observeAt + 13 * 60 * MIN });
    expect(await resolverRound(rt, questionsByHash([m.doc]))).toEqual([
      { marketId: m.id, action: "wait", note: "Kraken no longer serves that minute, and no evidence on chain states its close" },
    ]);
    expect((await getMarket(em, rt.scripts, m.id))!.datum.status.kind).toBe("Open");
  }, 120_000);
});

describe("the guardian's question lookup", () => {
  it("a proposal without a message: the guardian finds the question in the creation transaction and vetoes a wrong outcome", async () => {
    const { em, rt } = await world();
    const messages = recordMessages(rt);
    const m = await market(rt, em, "0.1250", { announce: true });
    const read = async (h: string) => messages.get(h) ?? null;
    // As a provider serves the beacon's minting transaction.
    const mintTx = async (x: MarketUtxo) => (x.datum.marketId === m.id ? m.tx : null);
    const found = new Map<string, QuestionDoc>();
    const questions = async () => withChainQuestions(await listMarkets(em, rt.scripts), new Map(), read, { mintTx, found });
    expect((await questions()).size).toBe(1);
    em.advanceTo({ time: m.observeAt + 2 * MIN });
    await propose(rt, em, m.id, "No");
    // Without the creation transaction, or a question kept from an earlier round, there is nothing to check against.
    // The proposal names no question, so this may not be a question the guardian checks: reported, not an alert.
    const blind = await withChainQuestions(await listMarkets(em, rt.scripts), new Map(), read);
    expect(await guardianRound(rt, blind, { observe: at(0.13) })).toEqual([{ marketId: m.id, action: "skip", note: "no published question document" }]);
    // The same lookup when the provider did not answer: the question may be one the guardian must check, so an alert.
    const unanswered = new Set<string>();
    const silent = await withChainQuestions(await listMarkets(em, rt.scripts), new Map(), async () => undefined, { mintTx, unanswered });
    expect([...unanswered]).toEqual([m.questionHash]);
    expect(await guardianRound(rt, silent, { observe: at(0.13), unanswered })).toEqual([
      { marketId: m.id, action: "cannot check", level: "alert", note: "no published question document" },
    ]);
    // A question kept from an earlier round is enough on its own.
    expect((await withChainQuestions(await listMarkets(em, rt.scripts), new Map(), read, { found })).size).toBe(1);
    const r = await guardianRound(rt, await withChainQuestions(await listMarkets(em, rt.scripts), new Map(), read, { mintTx }), {
      veto: true,
      observe: at(0.13),
    });
    expect(pairs(r)).toEqual([["veto", "Yes"]]);
    expect((await getMarket(em, rt.scripts, m.id))!.datum.status).toMatchObject({ kind: "Disputed", proposed: "No" });
  }, 120_000);
});

describe("a disputed market's evidence, past Kraken's 12 h", () => {
  it("a veto without evidence: the guardian reads back to the proposal's; its own veto's evidence comes before a proposal's", async () => {
    const { em, rt } = await world();
    await govern(rt, em, { challengeWindow: 24 * 60 * MIN });
    const messages = recordMessages(rt);
    const bare = await market(rt, em, "0.1250");
    const lied = await market(rt, em, "0.1250");
    const questions = questionsByHash([bare.doc]);
    stubSources(em, 0.13);
    servedAsBlockfrost(em, messages);
    em.advanceTo({ time: bare.observeAt + 2 * MIN });
    const terms = { threshold: "0.1250", observeAt: bare.observeAt };
    const claims = (id: string, close: number) =>
      evidenceLines({ action: "propose", outcome: "No", marketId: id, questionHash: bare.questionHash, observation: { kraken: close, coinbase: close }, terms });
    // `bare` proposes No with evidence that gives Yes (both closes 0.13), and the guardian vetoes it by hand, with no message.
    await propose(rt, em, bare.id, "No", claims(bare.id, 0.13));
    await vetoBare(rt, em, bare.id);
    // `lied` proposes No stating both closes at 0.12; both were 0.13. The guardian's round vetoes it with its own evidence.
    await propose(rt, em, lied.id, "No", claims(lied.id, 0.12));
    expect(pairs(await guardianRound(rt, questions, { veto: true }))).toEqual([["veto", "Yes"]]);

    // 13 h on, Kraken no longer serves the minute. The last transaction of each is a veto.
    em.advanceTo({ time: bare.observeAt + 13 * 60 * MIN });
    const r = await guardianRound(rt, questions, { arbitrate: true });
    // `bare`: its veto carries nothing, so the proposal's Kraken close decides. `lied`: the guardian's own close (0.13), not
    // the proposal's (0.12, which beside Coinbase's 0.13 would give Void).
    expect(Object.fromEntries(r.map((e) => [e.marketId, [e.action, e.outcome]]))).toEqual({ [bare.id]: ["decide", "Yes"], [lied.id]: ["decide", "Yes"] });
    for (const e of r) expect(messages.get(e.txHash!)).toContain("kraken close as stated on chain (past its 12 h)");
    for (const m of [bare, lied]) expect((await getMarket(em, rt.scripts, m.id))!.datum.status).toEqual({ kind: "Decided", outcome: "Yes" });
  }, 120_000);

  it("an open dispute whose message states another Kraken close: the guardian, as arbiter, decides from the proposal's evidence and never reads it", async () => {
    const { em, rt } = await world();
    em.fund(rt.wallets.bob.address, { lovelace: 300_000_000n });
    // dispute-deploy, whose committee proposal also sets a 24 h challenge window.
    const dir = mkdtempSync(join(tmpdir(), "dispute-"));
    expect((await deployDispute(rt, { dir })).step).toBe("registered");
    const proposed = await deployDispute(rt, { dir, changes: { challengeWindow: 24 * 60 * MIN } });
    em.advanceTo({ time: proposed.nextApply! + 1_000 });
    expect((await deployDispute(rt, { dir })).step).toBe("applied");
    const d = requireDispute(rt, dir);
    const messages = recordMessages(rt);
    const m = await market(rt, em, "0.1250");
    const questions = questionsByHash([m.doc]);
    stubSources(em, 0.13);
    servedAsBlockfrost(em, messages);
    em.advanceTo({ time: m.observeAt + 2 * MIN });
    const terms = { threshold: "0.1250", observeAt: m.observeAt };
    const claim = (action: string, outcome: Outcome, kraken: number) =>
      evidenceLines({ action, outcome, marketId: m.id, questionHash: m.questionHash, observation: { kraken, coinbase: 0.13 }, terms });
    // The resolver proposes No with evidence that gives Yes (both closes 0.13).
    await propose(rt, em, m.id, "No", claim("propose", "No", 0.13));
    // bob disputes with the bond and a message claiming Kraken closed at 0.12: beside Coinbase's 0.13, that would give Void.
    const challenge = challengeParts(rt.ctx, d, { market: (await getMarket(em, rt.scripts, m.id))!, challenger: rt.wallets.bob.address, now: em.time, ttlMs: 60_000 });
    const dispute = await rt.send("bob", withMessage(challenge, claim("dispute", "Void", 0.12)));
    expect((await getMarket(em, rt.scripts, m.id))!.datum.status.kind).toBe("Disputed");

    // 13 h on, Kraken no longer serves the minute, and the dispute is open for 11 h more.
    em.advanceTo({ time: m.observeAt + 13 * 60 * MIN });
    const read: string[] = [];
    const messageOf = async (h: string) => (read.push(h), messages.get(h) ?? null);
    const r = await guardianRound(rt, questions, { arbitrate: true, dispute: d, messageOf });
    expect(pairs(r)).toEqual([["decide", "Yes"]]);
    expect(read).not.toContain(dispute.txHash);
    expect(messages.get(r[0]!.txHash!)).toEqual(expect.arrayContaining(["kraken 0.13 coinbase 0.13", "kraken close as stated on chain (past its 12 h)"]));
    expect((await getMarket(em, rt.scripts, m.id))!.datum.status).toEqual({ kind: "Decided", outcome: "Yes" });
  }, 120_000);
});

describe("the evidence a market states, read back through its history", () => {
  const t = Date.parse("2026-12-11T12:00:00Z");
  const id = "aa".repeat(32);
  const tx = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
  const lines = (kraken: number) =>
    evidenceLines({ action: "propose", outcome: "Yes", marketId: id, questionHash: "bb".repeat(32), observation: { kraken, coinbase: kraken }, terms: { threshold: "0.1250", observeAt: t } });
  const marketAt = (last: string, status: MarketUtxo["datum"]["status"]) => ({ utxo: { input: { txHash: last, outputIndex: 0 } }, datum: { marketId: id, status } }) as MarketUtxo;
  const disputed = { kind: "Disputed" as const, proposed: "No" as const, decideBy: t + 1 };
  const ours = (a: string) => a === "addr_guardian";
  /** A history: each transaction's step and message, and the steps read. */
  const history = (steps: Record<string, MarketStep & { lines?: string[] }>) => {
    const read: string[] = [];
    return {
      read,
      message: async (h: string) => steps[h]?.lines ?? null,
      step: async (h: string) => (read.push(h), steps[h]),
    };
  };
  const kraken = (e: Evidence | null) => e?.observation.kraken ?? null;

  it("skips a dispute's message (anyone can open one) and reads the proposal's; reads the guardian's own veto's before it", async () => {
    const proposal = { previous: tx(1), status: "Proposed" as const, payers: ["addr_resolver"], lines: lines(0.13) };
    const dispute = history({
      [tx(3)]: { previous: tx(2), status: "Disputed", payers: ["addr_stranger"], lines: lines(0.12) },
      [tx(2)]: proposal,
    });
    expect(kraken(await statedEvidence(marketAt(tx(3), disputed), dispute.message, dispute.step, ours))).toBe(0.13);
    const veto = history({
      [tx(3)]: { previous: tx(2), status: "Disputed", payers: ["addr_guardian"], lines: lines(0.131) },
      [tx(2)]: proposal,
    });
    expect(kraken(await statedEvidence(marketAt(tx(3), disputed), veto.message, veto.step, ours))).toBe(0.131);
    expect(veto.read).toEqual([tx(3)]);
  });

  it("reads back at most EVIDENCE_WALK transactions, stops at the proposal, and gives up when the provider cannot say", async () => {
    const steps: Record<string, MarketStep> = {};
    for (let n = 10; n < 20; n++) steps[tx(n)] = { previous: tx(n - 1), status: "Disputed", payers: ["addr_stranger"] };
    const long = history(steps);
    expect(await statedEvidence(marketAt(tx(19), disputed), long.message, long.step, ours)).toBeNull();
    expect(long.read).toHaveLength(EVIDENCE_WALK);
    // A proposal without evidence: what came before it does not speak for it.
    const bare = history({
      [tx(3)]: { previous: tx(2), status: "Disputed", payers: ["addr_guardian"] },
      [tx(2)]: { previous: tx(1), status: "Proposed", payers: ["addr_resolver"] },
      [tx(1)]: { previous: null, status: "Open", payers: ["addr_creator"], lines: lines(0.13) },
    });
    expect(await statedEvidence(marketAt(tx(3), disputed), bare.message, bare.step, ours)).toBeNull();
    expect(bare.read).toEqual([tx(3), tx(2)]);
    const silent = history({});
    expect(await statedEvidence(marketAt(tx(3), disputed), silent.message, async () => undefined, ours)).toBeNull();
  });

  it("a proposed market: the evidence of the transaction that last wrote it, with no history read", async () => {
    const h = history({ [tx(2)]: { previous: tx(1), status: "Proposed", payers: [], lines: lines(0.13) } });
    expect(kraken(await statedEvidence(marketAt(tx(2), { kind: "Proposed", outcome: "Yes", finalizeAfter: t + 1 }), h.message, h.step, ours))).toBe(0.13);
    expect(h.read).toEqual([]);
  });
});

describe("the guardian alerts only where it is expected to check", () => {
  it("an ADA/USD question it cannot check, or one the provider's silence left unknown: an alert; a question of another kind: info; a market it does not guard: not reported", async () => {
    const { em, rt } = await world();
    const ci: QuestionDoc = {
      title: "Did CI pass on Verdict commit 205f68a?",
      description: "Yes if the CI run on that commit succeeded.",
      sources: ["GitHub Actions"],
      voidRule: "Void if no run finished.",
    };
    const text = "Will the DAO say yes?";
    const ada = await market(rt, em, "0.1250");
    const ciMarket = await market(rt, em, "0.1250", { question: ci });
    const textMarket = await market(rt, em, "0.1250", { question: text });
    const unknown = await market(rt, em, "0.1250", { question: "A question published nowhere" });
    const silent = await market(rt, em, "0.1250", { question: "Another question published nowhere" });
    // Created once the committee names another guardian: not a market this guardian acts for.
    await govern(rt, em, { guardian: { kind: "key", hash: rt.wallets.alice.pkh } });
    const foreign = await market(rt, em, "0.1250");
    em.advanceTo({ time: foreign.observeAt + 2 * MIN });
    for (const m of [ada, ciMarket, textMarket, unknown, silent, foreign]) await propose(rt, em, m.id, "Yes");
    const questions = questionsByHash([ada.doc, foreign.doc, ci, text]);
    stubSources(em, 0.13, { krakenRefuses: true });

    // `silent`'s question lookup got no answer from the provider.
    const r = await guardianRound(rt, questions, { veto: true, unanswered: new Set([silent.questionHash]) });
    expect(Object.fromEntries(r.map((e) => [e.marketId, e]))).toEqual({
      [ada.id]: { marketId: ada.id, action: "cannot check", level: "alert", note: "a source did not answer (Kraken: EGeneral:Too many requests)" },
      [ciMarket.id]: { marketId: ciMarket.id, action: "skip", note: "not an ADA/USD threshold question" },
      [textMarket.id]: { marketId: textMarket.id, action: "skip", note: "not an ADA/USD threshold question" },
      [unknown.id]: { marketId: unknown.id, action: "skip", note: "no published question document" },
      [silent.id]: { marketId: silent.id, action: "cannot check", level: "alert", note: "no published question document" },
    });

    // Disputed, the CI market is not decided and raises no alert either.
    await vetoBare(rt, em, ciMarket.id);
    const d = await guardianRound(rt, questions, { arbitrate: true });
    expect(d.find((e) => e.marketId === ciMarket.id)).toEqual({ marketId: ciMarket.id, action: "skip", note: "not an ADA/USD threshold question" });
    expect((await getMarket(em, rt.scripts, ciMarket.id))!.datum.status.kind).toBe("Disputed");
  }, 120_000);
});

describe("the order of a guardian round", () => {
  it("takes markets by deadline, whatever order the provider lists them in: a proposal by the end of its challenge window, a disputed market by its decide_by", async () => {
    const { em, rt } = await world();
    const a = await market(rt, em, "0.1250");
    const b = await market(rt, em, "0.1250");
    const c = await market(rt, em, "0.1250");
    const questions = questionsByHash([a.doc]);
    em.advanceTo({ time: a.observeAt + 2 * MIN });
    // Proposed No in the order b, c, a, 20 s apart: their challenge windows end in that order.
    for (const m of [b, c, a]) {
      await propose(rt, em, m.id, "No");
      em.advanceTo({ time: em.time + 20_000 });
    }
    const ids = (r: KeeperEvent[]) => r.map((e) => e.marketId);
    const backwards = listedBackwards(rt);
    expect((await listMarkets(backwards.provider, rt.scripts)).map((m) => m.datum.marketId)).toEqual([a.id, c.id, b.id]);
    for (const view of [rt, backwards]) expect(ids(await guardianRound(view, questions, { observe: at(0.13) }))).toEqual([b.id, c.id, a.id]);

    // b is vetoed with a 30 s validity: disputed until a decide_by that falls between the ends of c's and a's windows.
    await vetoBare(rt, em, b.id, 30_000);
    const live = Object.fromEntries((await listMarkets(em, rt.scripts)).map((m) => [m.datum.marketId, deadlineOf(m.utxo)]));
    expect(live[c.id]! < live[b.id]! && live[b.id]! < live[a.id]!).toBe(true);
    expect((await listMarkets(backwards.provider, rt.scripts)).map((m) => m.datum.marketId)).toEqual([a.id, b.id, c.id]);
    const r = await guardianRound(backwards, questions, { observe: at(0.13), veto: true, arbitrate: true });
    expect(r.map((e) => [e.marketId, e.action])).toEqual([
      [c.id, "veto"],
      [b.id, "decide"],
      [a.id, "veto"],
    ]);
  }, 120_000);
});

describe("one market's failing step does not stop the round", () => {
  /** Make the next `n` sends fail, as a transaction the ledger refuses would. */
  function failNext(rt: VerdictRuntime, n: number) {
    const send = rt.send;
    let left = n;
    rt.send = async (...a) => {
      if (left-- > 0) throw new Error("Transaction refused: Value not conserved\nmore detail");
      return send(...a);
    };
  }

  it("the resolver reports the failed market as an alert and proposes the others in timeout order, earliest to latest", async () => {
    const { em, rt } = await world();
    const later = await market(rt, em, "0.1250", { resolutionMs: 20 * MIN });
    const sooner = await market(rt, em, "0.1250", { resolutionMs: 10 * MIN });
    const questions = questionsByHash([later.doc]);
    em.advanceTo({ time: later.observeAt + 2 * MIN });
    failNext(rt, 1);
    expect(await resolverRound(rt, questions, { observe: at(0.13) })).toEqual([
      { marketId: sooner.id, action: "failed", level: "alert", note: "propose: Transaction refused: Value not conserved" },
      expect.objectContaining({ marketId: later.id, action: "propose", outcome: "Yes" }),
    ]);
    expect((await getMarket(em, rt.scripts, later.id))!.datum.status.kind).toBe("Proposed");
    // The next round proposes the one that failed.
    expect(pairs(await resolverRound(rt, questions, { observe: at(0.13) }))).toEqual([["propose", "Yes"]]);
  }, 120_000);

  it("the guardian reports a failed veto as an alert and vetoes the others", async () => {
    const { em, rt } = await world();
    const a = await market(rt, em, "0.1250");
    const b = await market(rt, em, "0.1250");
    const questions = questionsByHash([a.doc]);
    em.advanceTo({ time: a.observeAt + 2 * MIN });
    expect(pairs(await resolverRound(rt, questions, { observe: at(0.13) }))).toEqual([
      ["propose", "Yes"],
      ["propose", "Yes"],
    ]);
    failNext(rt, 1);
    const r = await guardianRound(rt, questions, { veto: true, observe: at(0.12) });
    expect(r.map((e) => [e.action, e.level ?? null])).toEqual([
      ["failed", "alert"],
      ["veto", null],
    ]);
    expect(r[0]!.note).toBe("veto: Transaction refused: Value not conserved");
    const kinds = await Promise.all([a, b].map(async (m) => (await getMarket(em, rt.scripts, m.id))!.datum.status.kind));
    expect(kinds.sort()).toEqual(["Disputed", "Proposed"]);
  }, 120_000);
});
