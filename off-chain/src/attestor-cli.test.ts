// The attestor commands of verdict-cli.ts on the TxEmulator, run exactly as
// from the shell: attest-deploy, market-create --attestor, attest-sign and
// attest-propose; then the attestor keeper round, with stubbed price sources
// that let the attestors disagree, fail to read them, or meet a market whose
// proposal fails; then the dealer seed, and attest-deploy resuming a record,
// also one whose registration the ledger refuses as already registered.
// `runtimeFromEnv` is an emulator runtime, and the record goes to a temporary
// directory, so nothing is written under deployments/.

import { ready } from "@cardano-sdk/crypto";
import { MeshWallet, minCoin, output, TxBuilder } from "@meshsdk/core";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { describe, expect, it, vi } from "vitest";

import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { blake2b } from "@noble/hashes/blake2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { fileURLToPath } from "node:url";

import {
  attest,
  attestorRound,
  DEALER_SEED_VERSION,
  DEFAULT_GROUP,
  type DealerGroup,
  dealerGroupOf,
  dealerLabel,
  dealGroup,
  deployAttestor,
  loadAttestorRecord,
  requireAttestor,
} from "./attestor-node.js";
import { type Connection, DEPLOYMENTS_DIR as dir, deployOn, roleWallets, runtimeFromEnv, runtimeOn, type VerdictRuntime } from "./deploy-node.js";
import { adaUsdQuestion, type Observation } from "./keepers/ada-usd.js";
import { questionsByHash } from "./keepers/watch.js";
import type { ChainProvider } from "./node.js";
import { runVerdictCommand } from "./verdict-cli.js";
import {
  attestorResolver,
  attestorScripts,
  createMarketParts,
  dealSharing,
  getMarket,
  listMarkets,
  marketDatumToData,
  marketTimeline,
  questionText,
  readConfig,
  TUSD_NAME,
} from "./verdict/index.js";

vi.mock("./deploy-node.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./deploy-node.js")>();
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  return { ...actual, DEPLOYMENTS_DIR: mkdtempSync(`${tmpdir()}/verdict-attestor-`), runtimeFromEnv: vi.fn(), recordQuestion: vi.fn() };
});

describe("attestor commands (emulator)", () => {
  it("deal and register the group, an attested market, sign, propose, and the keeper proposes what 3 of 5 agree on", async () => {
    await ready();
    expect(dir).toMatch(/verdict-attestor-/);
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
    const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
    for (const r of ["creator", "resolver"] as const) em.fund(wallets[r].address, { lovelace: 300_000_000n });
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
    const rt = await runtimeOn(conn, record);
    vi.mocked(runtimeFromEnv).mockResolvedValue(rt);

    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    const run = async (cmd: string, ...argv: string[]) => {
      out.length = 0;
      await runVerdictCommand(cmd, argv);
      return out.join("\n");
    };

    await expect(run("market-create", "Q?", "--attestor")).rejects.toThrow(/run attest-deploy before this/);
    expect(await run("attest-deploy")).toMatch(/group: 3 of 5, network tag "verdict-devnet"/);
    const path = join(dir, "devnet.attestor.json");
    expect(existsSync(path)).toBe(true);
    const rec = JSON.parse(readFileSync(path, "utf-8"));
    // A new deal names its network, t and n in its seed.
    expect(rec.dealerVersion).toBe(2);
    expect(rec.groupKey).toHaveLength(192);
    expect(rec.shareKeys).toHaveLength(5);
    expect(rec.txs.register).toMatch(/^[0-9a-f]{64}$/);
    // The record holds public values only.
    expect(JSON.stringify(rec)).not.toMatch(/share"|secret|seed/i);
    // A rerun is a no-op, and the same key deals the same group.
    expect(await run("attest-deploy")).toMatch(new RegExp(rec.groupKey));

    const create = (threshold: string) => run("market-create", "--ada-usd", threshold, "--attestor", "--trading", "2m", "--resolution", "30m");
    await expect(run("market-create", "Q?", "--attestor", "--dao")).rejects.toThrow(/one resolver/);
    expect(await create("0.3000")).toMatch(/Created attestor-resolved market/);
    const [m] = await listMarkets(em, rt.scripts);
    const id = m!.datum.marketId;
    expect(m!.datum.resolver).toEqual({ kind: "single", credential: { kind: "script", hash: rec.hash } });

    // Any 3 attestors make the same signature; 2 cannot.
    const signed = await run("attest-sign", id, "yes", "--signers", "1,3,5");
    expect(signed).toMatch(/partial 1: [0-9a-f]{96}/);
    expect(signed).toMatch(/partial 5: [0-9a-f]{96}/);
    const combined = /combined: {2}([0-9a-f]{96})/.exec(signed)![1];
    expect(await run("attest-sign", id, "yes", "--signers", "2,4,5")).toContain(combined);
    await expect(run("attest-sign", id, "yes", "--signers", "1,3")).rejects.toThrow(/needs 3 distinct attestors/);
    await expect(run("attest-sign", id, "yes", "--signers", "1,3,9")).rejects.toThrow(/no attestor 9/);

    // Before the cutoff, the refusal says when the group can propose.
    await expect(run("attest-propose", id, "yes", "--signers", "2,4,5")).rejects.toThrow(
      new RegExp(`^Too early to propose on ${id.slice(0, 16)}…\\. Trading is open until \\S+Z; the resolver can propose from \\S+Z until \\S+Z\\.$`),
    );
    em.advanceTo({ time: m!.datum.resolveAfter + 1000 });
    expect(await run("attest-propose", id, "yes", "--signers", "2,4,5")).toMatch(/Proposed yes .* with attestors 2,4,5/);
    expect((await getMarket(em, rt.scripts, id))!.datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });

    // The keeper: each attestor observes on its own. A market whose
    // attestors split 2-3 is proposed with the 3; a 2-2-1 split waits.
    expect(await create("0.3000")).toMatch(/Created attestor-resolved market/);
    const open = (await listMarkets(em, rt.scripts)).find((x) => x.datum.status.kind === "Open")!;
    const doc = adaUsdQuestion("0.3000", open.datum.cutoff);
    expect(createHash("sha256").update(questionText(doc)).digest("hex")).toBe(open.datum.questionHash);
    const questions = questionsByHash([doc]);
    const seen = (prices: number[]): (() => Promise<Observation>) => {
      let n = 0;
      return async () => {
        const p = prices[n++ % prices.length]!;
        return { kraken: p, coinbase: p };
      };
    };
    em.advanceTo({ time: open.datum.cutoff + 2 * 60_000 });
    const attestor = requireAttestor(rt);
    // 2 see No (below 0.30) and 2 see Yes: no 3 agree.
    const split = await attestorRound(rt, attestor, questions, { signers: [1, 2, 3, 4], observe: seen([0.25, 0.25, 0.35, 0.35]) });
    expect(split).toEqual([expect.objectContaining({ action: "wait", note: expect.stringMatching(/3 of 5 must agree \(No 2, Yes 2\)/) })]);
    const done = await attestorRound(rt, attestor, questions, { observe: seen([0.25, 0.25, 0.35, 0.35, 0.35]) });
    expect(done).toEqual([expect.objectContaining({ action: "propose", outcome: "Yes", note: "attestors 3,4,5" })]);
    expect((await getMarket(em, rt.scripts, open.datum.marketId))!.datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });
    // Nothing left to do.
    expect(await attestorRound(rt, attestor, questions, { observe: seen([0.35]) })).toEqual([]);
  }, 180_000);
});

async function world() {
  await ready();
  const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
  const provider = em as unknown as ChainProvider;
  const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
  const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
  em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
  for (const r of ["creator", "resolver"] as const) em.fund(wallets[r].address, { lovelace: 300_000_000n });
  const conn: Connection = { network: "devnet", provider, networkInput: "preprod", builder, wallets, now: async () => em.time, waitFor: async () => {} };
  const { record } = await deployOn(conn);
  const rt = await runtimeOn(conn, record);
  // A record of its own: the attestor group is dealt and registered on this emulator.
  const own = mkdtempSync(`${tmpdir()}/verdict-attestor-`);
  await deployAttestor(rt, { threshold: 3, size: 5 }, own);
  return { em, rt, attestor: requireAttestor(rt, own), dir: own };
}

/** An attested ADA/USD market at or above 0.1250 at its cutoff, holding `lovelace` when given. */
async function attestedMarket(rt: VerdictRuntime, em: TxEmulator, hash: string, opts: { lovelace?: bigint; resolutionMs?: number } = {}) {
  const settings = (await readConfig(em, rt.scripts))!;
  const tl = marketTimeline(settings.datum.current, em.time, { ttlMs: 60_000, tradingMs: 2 * 60_000 });
  const cutoff = Math.ceil(tl.cutoff / 60_000) * 60_000;
  const doc = adaUsdQuestion("0.1250", cutoff);
  const resolution = opts.resolutionMs ?? 30 * 60_000;
  const create = createMarketParts(rt.ctx, {
    seed: (await rt.wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!,
    settings,
    terms: {
      questionHash: createHash("sha256").update(questionText(doc)).digest("hex"),
      collateral: { policy: rt.scripts.testUsd.hash, name: TUSD_NAME },
      unit: 1_000_000n,
      ...tl,
      cutoff,
      resolveAfter: cutoff,
      resolutionTimeout: cutoff + resolution,
      claimDeadline: cutoff + resolution + 2 * settings.datum.current.challengeWindow + 60 * 60_000,
      resolver: attestorResolver(hash),
      creator: rt.wallets.creator.address,
    },
    now: em.time,
    ttlMs: 60_000,
    knownScriptResolvers: [hash],
    marketLovelace: opts.lovelace,
  });
  await rt.send("creator", create);
  return { id: create.marketId, doc, observeAt: cutoff, datum: create.datum };
}

describe("attestor keeper round (emulator)", () => {
  it("attestors whose sources did not answer abstain instead of voting Void", async () => {
    const { em, rt, attestor } = await world();
    const m = await attestedMarket(rt, em, attestor.hash);
    // Past the 10-minute grace period, when a missing close would count as none.
    em.advanceTo({ time: m.observeAt + 11 * 60_000 });
    let n = 0;
    const flaky = async (): Promise<Observation> =>
      n++ < 3 ? { kraken: null, coinbase: 0.13, errors: { kraken: "HTTP 429" } } : { kraken: 0.13, coinbase: 0.13 };
    expect(await attestorRound(rt, attestor, questionsByHash([m.doc]), { observe: flaky })).toEqual([
      { marketId: m.id, action: "wait", note: "3 of 5 must agree (Yes 2, 3 abstain: a source did not answer (Kraken: HTTP 429))" },
    ]);
    expect((await getMarket(em, rt.scripts, m.id))!.datum.status.kind).toBe("Open");
    // With the sources back, the group proposes what they show.
    const r = await attestorRound(rt, attestor, questionsByHash([m.doc]), { observe: async () => ({ kraken: 0.13, coinbase: 0.13 }) });
    expect(r.map((e) => [e.action, e.outcome])).toEqual([["propose", "Yes"]]);
  }, 180_000);

  it("a market whose proposal fails (one holding too little ada for its Proposed state) is reported, and the others are proposed", async () => {
    const { em, rt, attestor } = await world();
    // Lovelace just above the Open datum's minimum: the chain accepts the market, but the larger Proposed datum may need more.
    const probe = await attestedMarket(rt, em, attestor.hash, { lovelace: 5_000_000n });
    const min = minCoin(
      output({
        address: rt.scripts.outcome.address,
        value: { lovelace: 1n, [rt.scripts.outcome.hash + probe.id]: 1n },
        datum: { type: "inline", data: marketDatumToData(probe.datum) },
      }),
      { coinsPerUtxoSize: 4310 },
    );
    const poison = await attestedMarket(rt, em, attestor.hash, { lovelace: min + 20_000n });
    const honest = await attestedMarket(rt, em, attestor.hash);
    const questions = questionsByHash([probe.doc, poison.doc, honest.doc]);
    em.advanceTo({ time: honest.observeAt + 2 * 60_000 });
    const seen = async () => ({ kraken: 0.13, coinbase: 0.13 });
    const r = await attestorRound(rt, attestor, questions, { observe: seen });
    const of = (id: string) => r.find((e) => e.marketId === id);
    expect(of(honest.id)).toMatchObject({ action: "propose", outcome: "Yes" });
    expect(of(probe.id)).toMatchObject({ action: "propose", outcome: "Yes" });
    // Proposed, or (while the Proposed state needs more ada than the market holds) reported as an alert.
    const p = of(poison.id)!;
    if (p.action !== "propose") expect(p).toMatchObject({ action: "failed", level: "alert", note: expect.stringMatching(/^propose: /) });
    expect((await getMarket(em, rt.scripts, honest.id))!.datum.status.kind).toBe("Proposed");
  }, 180_000);

  it("takes markets in the order their resolution windows close, so a failing one does not hold back an earlier one", async () => {
    const { em, rt, attestor } = await world();
    const later = await attestedMarket(rt, em, attestor.hash, { resolutionMs: 40 * 60_000 });
    const sooner = await attestedMarket(rt, em, attestor.hash, { resolutionMs: 20 * 60_000 });
    em.advanceTo({ time: sooner.observeAt + 2 * 60_000 });
    const send = rt.send;
    let refuse = true;
    rt.send = async (...a) => {
      if (refuse) {
        refuse = false;
        throw new Error("Transaction refused: BabbageOutputTooSmallUTxO");
      }
      return send(...a);
    };
    const r = await attestorRound(rt, attestor, questionsByHash([later.doc]), { observe: async () => ({ kraken: 0.13, coinbase: 0.13 }) });
    expect(r.map((e) => [e.marketId, e.action, e.level ?? null])).toEqual([
      [sooner.id, "failed", "alert"],
      [later.id, "propose", null],
    ]);
    expect(r[0]!.note).toBe("propose: Transaction refused: BabbageOutputTooSmallUTxO");
  }, 180_000);
});

describe("dealer seed", () => {
  // A stand-in for the deployer wallet's signData: deterministic, and different for every payload.
  const signed: string[] = [];
  const stub = async (payloadHex: string) => {
    signed.push(Buffer.from(payloadHex, "hex").toString());
    return bytesToHex(blake2b(new Uint8Array([...hexToBytes(payloadHex), ...new TextEncoder().encode("stub signer")]), { dkLen: 64 }));
  };
  const key = async (g: DealerGroup) => (await dealGroup(stub, g)).groupKey;
  // What the code before seed versions dealt from this signer at 3 of 5.
  const V1_GROUP_KEY =
    "8d7802c50e351a4f454c85e1e4bc5db69ed4447a7da37d93f7b121e247e6ffece10e25fd5c1c7e1488fb344033b66c950030fb9d9f4056a13e51162a1a6b0508422a4972ef399fb53ce868deed0aa6290e73279648c2fbacd8c6d08daacffe84";

  it("a record without a seed version deals as before: the live preprod group keeps its shares", async () => {
    const shipped = loadAttestorRecord("preprod", fileURLToPath(new URL("../../deployments/", import.meta.url)));
    expect(shipped).not.toBeNull();
    expect(shipped!.dealerVersion).toBeUndefined();
    const g = dealerGroupOf(shipped!);
    expect(g).toEqual({ network: "preprod", threshold: 3, size: 5, version: 1 });
    expect(dealerLabel(g)).toBe("verdict attestor dealer v1");
    signed.length = 0;
    expect(await key(g)).toBe(V1_GROUP_KEY);
    expect(signed).toEqual(["verdict attestor dealer v1"]);
    // Version 1 ignores t, n and the network: the reason for version 2.
    expect(await key({ ...g, threshold: 2, size: 3 })).toBe(V1_GROUP_KEY);
    expect(await key({ ...g, network: "preview" })).toBe(V1_GROUP_KEY);
    expect(() => dealerGroupOf({ ...shipped!, dealerVersion: 3 as never })).toThrow(/Unknown dealer seed version 3/);
  });

  it("version 2 names the network, t and n, so each gives its own group key", async () => {
    expect(DEALER_SEED_VERSION).toBe(2);
    const g: DealerGroup = { network: "preprod", threshold: 3, size: 5, version: 2 };
    expect(dealerLabel(g)).toBe('verdict attestor dealer v2 {"network":"preprod","threshold":3,"size":5}');
    const keys = await Promise.all(
      [g, { ...g, network: "preview" }, { ...g, threshold: 2 }, { ...g, size: 4 }, { ...g, version: 1 as const }].map(key),
    );
    expect(new Set(keys).size).toBe(keys.length);
    expect(await key(g)).toBe(keys[0]);
  });

  it("the keeper deals a version 1 record with the version 1 label, and a version 2 record with its own", async () => {
    const { rt, attestor } = await world();
    const marketId = "ab".repeat(32);
    // world() dealt version 2; its partials combine into the group's signature.
    expect(attestor.dealer).toEqual({ network: "devnet", threshold: 3, size: 5, version: 2 });
    expect((await attest(rt, attestor, marketId, "Yes", [1, 2, 3])).signature).toHaveLength(96);
    // A record dealt by version 1 from the same deployer key, without a seed version, as the live preprod record is.
    const d = rt.wallets.deployer;
    const sign = async (p: string) => (await d.wallet.signData(p, d.address)).signature;
    const v1 = await dealGroup(sign, { ...attestor.dealer, version: 1 });
    expect(v1.groupKey).not.toBe(attestor.params.groupKey);
    const old = { ...attestor, params: { ...attestor.params, groupKey: v1.groupKey }, dealer: dealerGroupOf({ ...attestor.dealer, dealerVersion: undefined }) };
    expect(old.dealer.version).toBe(1);
    expect((await attest(rt, old, marketId, "Yes", [2, 4, 5])).signature).toHaveLength(96);
    // A version 2 dealing against the version 1 key is refused.
    await expect(attest(rt, { ...old, dealer: attestor.dealer }, marketId, "Yes", [1, 2, 3])).rejects.toThrow(/did not deal the recorded attestor group/);
  }, 180_000);

  it("a rerun of attest-deploy resumes an unregistered record with its own seed version, t and n", async () => {
    const { rt } = await world();
    const d = rt.wallets.deployer;
    const sign = async (p: string) => (await d.wallet.signData(p, d.address)).signature;
    // A record written before seed versions existed, whose registration was never recorded: no dealerVersion, no tx.
    const v1 = await dealGroup(sign, { network: rt.network, threshold: 3, size: 5, version: 1 });
    const networkTag = `verdict-${rt.network}`;
    const a = attestorScripts(rt.ctx, { groupKey: v1.groupKey, networkTag, threshold: 3, size: 5 });
    const old = { network: rt.network, networkTag, threshold: 3, size: 5, groupKey: v1.groupKey, shareKeys: v1.shareKeys, hash: a.hash, rewardAddress: a.rewardAddress, txs: {} };
    const own = mkdtempSync(`${tmpdir()}/verdict-attestor-`);
    writeFileSync(join(own, `${rt.network}.attestor.json`), `${JSON.stringify(old, null, 2)}\n`);

    // Asked for another group size, it still registers the recorded group, dealt by version 1.
    const log: string[] = [];
    const rec = await deployAttestor(rt, { threshold: 2, size: 3 }, own, (m) => log.push(m));
    expect(rec.txs.register).toMatch(/^[0-9a-f]{64}$/);
    expect(loadAttestorRecord(rt.network, own)).toEqual({ ...old, txs: { register: rec.txs.register } });
    expect(log[0]).toBe("Resuming the recorded attestor group (seed version 1, 3 of 5).");
    expect(requireAttestor(rt, own).dealer.version).toBe(1);
    // A record dealt by another key is refused before anything is sent.
    const other = mkdtempSync(`${tmpdir()}/verdict-attestor-`);
    const foreign = dealSharing(new TextEncoder().encode("another dealer"), 3, 5);
    const b = attestorScripts(rt.ctx, { groupKey: foreign.groupKey, networkTag, threshold: 3, size: 5 });
    const theirs = { ...old, groupKey: foreign.groupKey, shareKeys: foreign.shareKeys, hash: b.hash, rewardAddress: b.rewardAddress };
    writeFileSync(join(other, `${rt.network}.attestor.json`), JSON.stringify(theirs));
    await expect(deployAttestor(rt, DEFAULT_GROUP, other)).rejects.toThrow(/did not deal the recorded attestor group/);
    expect(loadAttestorRecord(rt.network, other)!.txs).toEqual({});
    // So is one left from another deployment, with a pointer to starting over.
    const stray = mkdtempSync(`${tmpdir()}/verdict-attestor-`);
    writeFileSync(join(stray, `${rt.network}.attestor.json`), JSON.stringify({ ...old, hash: "00".repeat(28) }));
    await expect(deployAttestor(rt, DEFAULT_GROUP, stray)).rejects.toThrow(
      /does not match this deployment's outcome policy, and it records no registration: remove .*devnet\.attestor\.json to deal a new group$/,
    );
  }, 180_000);

  it("a resumed registration the ledger refuses as already registered says the earlier one landed, and where to record it", async () => {
    const { rt, attestor, dir } = await world();
    // world() registered the group; a copy of its record that never saved the registration.
    const unrecorded = { ...loadAttestorRecord(rt.network, dir)!, txs: {} };
    const resume = () => {
      const own = mkdtempSync(`${tmpdir()}/verdict-attestor-`);
      writeFileSync(join(own, `${rt.network}.attestor.json`), JSON.stringify(unrecorded));
      return own;
    };
    const explained = (own: string) =>
      `The ledger refused the registration: the group's credential (script ${attestor.hash}) is already registered, ` +
      `so an earlier registration landed without being recorded. Check the stake address ${attestor.rewardAddress}, ` +
      `then put that registration's transaction hash in ${join(own, `${rt.network}.attestor.json`)} as txs.register.`;

    // The refusal as a submit API words it under Conway, stubbed.
    const send = rt.send;
    const refuse = (msg: string) => {
      rt.send = async () => {
        throw new Error(`the ledger refused the transaction\n  provider: ${msg}`);
      };
    };
    try {
      refuse(`ConwayCertsFailure (CertFailure (DelegFailure (StakeKeyRegisteredDELEG (ScriptHashObj (ScriptHash "${attestor.hash}")))))`);
      const stubbed = resume();
      const e = await deployAttestor(rt, DEFAULT_GROUP, stubbed).catch((x: unknown) => x as Error);
      expect((e as Error).message).toBe(explained(stubbed));
      expect(((e as Error).cause as Error).message).toMatch(/StakeKeyRegisteredDELEG/);
      expect(loadAttestorRecord(rt.network, stubbed)!.txs).toEqual({});
      // Any other refusal is left as it is.
      refuse("Value not conserved");
      await expect(deployAttestor(rt, DEFAULT_GROUP, resume())).rejects.toThrow(/^the ledger refused the transaction\n {2}provider: Value not conserved$/);
    } finally {
      rt.send = send;
    }
    // The emulator's own refusal reads the same.
    const real = resume();
    await expect(deployAttestor(rt, DEFAULT_GROUP, real)).rejects.toThrow(explained(real));
  }, 180_000);
});
