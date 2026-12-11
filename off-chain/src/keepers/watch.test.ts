// The resolver and guardian keepers on the TxEmulator, with stubbed price
// sources: the resolver proposes what it observes; the guardian agrees with
// a matching proposal, vetoes a wrong one and decides the disputed market.

import { ready } from "@cardano-sdk/crypto";
import { MeshWallet, TxBuilder } from "@meshsdk/core";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { describe, expect, it } from "vitest";

import { createHash } from "node:crypto";

import { type Connection, deployOn, roleWallets, runtimeOn, type VerdictRuntime } from "../deploy-node.js";
import type { ChainProvider } from "../node.js";
import {
  createMarketParts,
  getMarket,
  marketTimeline,
  type QuestionDoc,
  questionText,
  readConfig,
  TUSD_NAME,
} from "../verdict/index.js";
import { adaUsdQuestion, type Observation } from "./ada-usd.js";
import { adaUsdTerms, guardianRound, questionsByHash, resolverRound } from "./watch.js";

const at = (p: number): (() => Promise<Observation>) => async () => ({ kraken: p, coinbase: p });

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

/** A market asking "ADA/USD at or above `threshold` at its cutoff?". */
async function market(rt: VerdictRuntime, em: TxEmulator, threshold: string): Promise<{ id: string; doc: QuestionDoc }> {
  const settings = (await readConfig(em, rt.scripts))!;
  const now = em.time;
  const tl = marketTimeline(settings.datum.current, now, { ttlMs: 60_000, tradingMs: 2 * 60_000 });
  const cutoff = Math.ceil(tl.cutoff / 60_000) * 60_000;
  const doc = adaUsdQuestion(threshold, cutoff);
  const seed = (await rt.wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
  const create = createMarketParts(rt.ctx, {
    seed,
    settings,
    terms: {
      questionHash: createHash("sha256").update(questionText(doc)).digest("hex"),
      collateral: { policy: rt.scripts.testUsd.hash, name: TUSD_NAME },
      unit: 1_000_000n,
      ...tl,
      cutoff,
      resolveAfter: cutoff,
      resolutionTimeout: cutoff + 10 * 60_000,
      claimDeadline: cutoff + 60 * 60_000,
      resolver: { kind: "single", credential: { kind: "key", hash: rt.wallets.resolver.pkh } },
      creator: rt.wallets.creator.address,
    },
    now,
    ttlMs: 60_000,
  });
  await rt.send("creator", create, ["resolver"]);
  return { id: create.marketId, doc };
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
