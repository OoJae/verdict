// The hosted keeper's parts that need no chain: the registry, the caps and
// what a transaction costs, the balance check, the lock that keeps two passes
// on one machine apart, the refusal of MNEMONIC and of the deployment's own
// words, the sealed role slots, the identity record, the share of a pass that
// markets the operator did not record get, the log and summary.

import { createHash } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { ready } from "@cardano-sdk/crypto";
import { MeshWallet, type UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { recordQuestion, roleWallets, type VerdictRuntime } from "../deploy-node.js";
import {
  accountKeys,
  addKeeperMarket,
  checkKeeperAccounts,
  deploymentWords,
  identityFromRecord,
  identityFromWords,
  KEEPER_SLOT,
  keeperWallets,
  keeperWordsFromEnv,
  loadKeeperRecord,
  ONLY_MNEMONIC,
  recordedKeys,
  recordedMarkets,
  recordOf,
} from "../keeper-node.js";
import { safeErrorText } from "../node.js";
import { type DeploymentRecord, hostedResolver, hostedResolverCredential, type MarketUtxo, questionText, registration } from "../verdict/index.js";
import { adaUsdQuestion, type Observation } from "./ada-usd.js";
import {
  acquireLock,
  classify,
  type Caps,
  DEFAULT_CAPS,
  eventLine,
  explorerTx,
  fmtAda,
  Guard,
  type KeeperJob,
  MARK,
  PASS_LABEL,
  runPass,
  SPENT_INPUT,
  summaryMarkdown,
} from "./hosted.js";
import { KEEPER_JOBS, LATE_MS, selectJobs } from "./jobs.js";

const ADA = 1_000_000n;
const KEEPER = "ab".repeat(28);
const ADDR = "addr_test1keeper";

function utxo(ref: string, lovelace: bigint, address = ADDR): UTxO {
  const [txHash, ix] = ref.split("#");
  return { input: { txHash: txHash!, outputIndex: Number(ix) }, output: { address, amount: [{ unit: "lovelace", quantity: String(lovelace) }] } };
}

/** A built transaction as the guard reads it (Mesh 2's flat UTxOs). */
function built(o: { inputs?: [string, bigint, string?][]; outputs?: [string, bigint][]; signers?: string[]; txHash?: string; fee?: bigint }) {
  const flat = (ref: string, lovelace: bigint, address = ADDR) => {
    const [txHash, ix] = ref.split("#");
    return { txHash: txHash!, outputIndex: Number(ix), address, value: { lovelace } };
  };
  const txHash = o.txHash ?? "f".repeat(64);
  return {
    txHash,
    fee: o.fee ?? 200_000n,
    inputs: (o.inputs ?? []).map(([r, l, a]) => flat(r, l, a)),
    outputs: (o.outputs ?? []).map(([a, l], i) => flat(`${txHash}#${i}`, l, a)),
    signers: { keyHashes: o.signers ?? [KEEPER], keys: [], byronAddresses: [], nativeScripts: [] },
  } as never;
}

function guard(utxos: UTxO[], caps: Caps = DEFAULT_CAPS, dryRun = false, more: Partial<ConstructorParameters<typeof Guard>[0]> = {}) {
  let list = utxos;
  const g = new Guard({ caps, dryRun, address: ADDR, keyHash: KEEPER, fetch: async () => list, ...more });
  return { g, set: (next: UTxO[]) => (list = next) };
}

describe("the job registry", () => {
  it("names each job once, says what it may do, and runs the nearest deadlines earliest", () => {
    const names = KEEPER_JOBS.map((j) => j.name);
    expect(names).toEqual(["dispute-stand", "register", "propose", "dao-advance", "bond-settle", "sweep"]);
    expect(new Set(names).size).toBe(names.length);
    for (const j of KEEPER_JOBS) {
      expect(j.may.length).toBeGreaterThan(20);
      expect(typeof j.applies).toBe("function");
      expect(typeof j.run).toBe("function");
    }
    // The register job comes before the proposals that need its registration.
    expect(names.indexOf("register")).toBeLessThan(names.indexOf("propose"));
  });

  it("selects jobs by name, in registry order, and refuses a name it does not know", () => {
    expect(selectJobs("sweep,propose").map((j) => j.name)).toEqual(["propose", "sweep"]);
    expect(selectJobs(undefined)).toBe(KEEPER_JOBS);
    expect(() => selectJobs("sweep,collect")).toThrow(/^Unknown job collect; the jobs are dispute-stand, register/);
    expect(() => selectJobs(",")).toThrow(/Unknown jobs \(none named\)/);
  });

  it("takes one more entry without any other change", async () => {
    const extra: KeeperJob = { name: "extra", may: "do one more permissionless step", applies: () => null, run: async () => [{ action: "did it" }] };
    const { g } = guard([utxo("a".repeat(64) + "#0", 50n * ADA)]);
    const r = await runPass({ rt: {} as VerdictRuntime, guard: g, jobs: [extra], keeper: null, keeperSource: null, dryRun: false, ttlMs: 60_000, network: "preprod", provider: "test" });
    expect(r.jobs.map((j) => [j.name, j.events.map((e) => e.action)])).toEqual([["extra", ["did it"]]]);
  });
});

describe("the guard", () => {
  const start = [utxo("a".repeat(64) + "#0", 30n * ADA), utxo("b".repeat(64) + "#1", 20n * ADA)];

  it("counts what leaves the keeper's address: the fee, a deposit, anything paid away; a tip back lowers it", async () => {
    const { g } = guard(start);
    expect(await g.start()).toBe(50n * ADA);
    // 30 in, 29.8 back as change: 0.2 spent.
    expect(g.admit(built({ inputs: [["a".repeat(64) + "#0", 30n * ADA]], outputs: [[ADDR, 29_800_000n]] }))).toBe(200_000n);
    // A 2 tADA deposit and the fee leave too.
    expect(g.admit(built({ inputs: [["a".repeat(64) + "#0", 30n * ADA]], outputs: [[ADDR, 27_800_000n]] }))).toBe(2_200_000n);
    // A bond's tip comes back: inputs from elsewhere are not the keeper's.
    const tip = built({ inputs: [["a".repeat(64) + "#0", 30n * ADA], ["c".repeat(64) + "#0", 50n * ADA, "addr_test1bond"]], outputs: [[ADDR, 31_700_000n]] });
    expect(g.admit(tip)).toBe(-1_700_000n);
  });

  it("refuses a transaction that needs a key other than the keeper's", async () => {
    const { g } = guard(start);
    await g.start();
    expect(() => g.admit(built({ signers: [KEEPER, "cd".repeat(28)] }))).toThrow(`${MARK.refused} ${"f".repeat(64)} needs a signature the keeper does not hold (${"cd".repeat(28)})`);
    expect(g.stopped).toBeNull();
  });

  it("stops at the cap on transactions", async () => {
    const { g } = guard(start, { ...DEFAULT_CAPS, maxTx: 2 });
    await g.start();
    for (let i = 0; i < 2; i++) {
      g.open();
      const b = built({ txHash: String(i).repeat(64), inputs: [[`${"ab"[i]!.repeat(64)}#${i}`, 20n * ADA]], outputs: [[ADDR, 19_800_000n]] });
      g.record(b, g.admit(b));
    }
    expect(() => g.open()).toThrow(`${MARK.cap} the pass has submitted its 2 transaction(s)`);
    expect(g.stopped?.kind).toBe("cap");
    expect(g.txs.map((t) => t.cost)).toEqual([200_000n, 200_000n]);
  });

  it("stops before a transaction that would take it over the lovelace cap", async () => {
    const { g } = guard(start, { ...DEFAULT_CAPS, maxLovelace: 2n * ADA });
    await g.start();
    const fee = built({ inputs: [["a".repeat(64) + "#0", 30n * ADA]], outputs: [[ADDR, 29_800_000n]] });
    g.record(fee, g.admit(fee));
    const deposit = built({ txHash: "1".repeat(64), inputs: [["b".repeat(64) + "#1", 20n * ADA]], outputs: [[ADDR, 17_800_000n]] });
    expect(() => g.admit(deposit)).toThrow(`${MARK.cap} the next transaction would take the pass to 2.4 tADA spent, over its cap of 2 tADA`);
    expect(g.spent).toBe(200_000n);
    expect(() => g.open()).toThrow(MARK.cap);
  });

  it("pays from what it knows: never a UTxO it spent, and its own change before the provider lists it", async () => {
    const { g, set } = guard(start);
    await g.start();
    const b = built({ txHash: "1".repeat(64), inputs: [["a".repeat(64) + "#0", 30n * ADA]], outputs: [[ADDR, 29_800_000n]] });
    g.record(b, g.admit(b));
    // The provider still lists the spent UTxO and not the change yet.
    const p = await g.payer();
    expect(p.utxos.map((u) => ("txHash" in u ? `${u.txHash}#${u.outputIndex}` : `${u.input.txHash}#${u.input.outputIndex}`)).sort()).toEqual(
      ["b".repeat(64) + "#1", "1".repeat(64) + "#0"].sort(),
    );
    // Then it lists both as they are.
    set([start[1]!, utxo("1".repeat(64) + "#0", 29_800_000n)]);
    expect((await g.payer()).utxos).toHaveLength(2);
  });

  it("stops the pass when a UTxO it listed at the start is spent by someone else: another pass holds the key", async () => {
    const { g, set } = guard(start);
    await g.start();
    set([start[0]!, utxo("9".repeat(64) + "#0", 19_800_000n)]);
    await expect(g.payer()).rejects.toThrow(`${MARK.conflict} the keeper's UTxO ${"b".repeat(64)}#1 was spent by a transaction this pass did not make`);
    expect(g.stopped?.kind).toBe("conflict");
    expect(() => g.open()).toThrow(MARK.conflict);
  });

  it("counts a transaction whose outcome is unknown, never reuses its inputs, and stops", async () => {
    const { g } = guard(start);
    await g.start();
    const b = built({ txHash: "2".repeat(64), inputs: [["a".repeat(64) + "#0", 30n * ADA]], outputs: [[ADDR, 29_800_000n]] });
    g.reserve(b, g.admit(b), "no answer");
    expect(g.txs).toEqual([{ txHash: "2".repeat(64), cost: 200_000n, fee: 200_000n, outcome: "unknown" }]);
    expect(g.stopped?.reason).toMatch(/may still land \(no answer\)/);
  });

  it("also stops when its own change, once listed, is spent by someone else", async () => {
    const { g, set } = guard(start);
    await g.start();
    const b = built({ txHash: "1".repeat(64), inputs: [["a".repeat(64) + "#0", 30n * ADA]], outputs: [[ADDR, 29_800_000n]] });
    g.record(b, g.admit(b));
    const change = utxo("1".repeat(64) + "#0", 29_800_000n);
    set([start[1]!, change]);
    await g.payer();
    // Another pass spends the change this one made.
    set([start[1]!]);
    await expect(g.payer()).rejects.toThrow(`${MARK.conflict} the keeper's UTxO ${"1".repeat(64)}#0 was spent by a transaction this pass did not make`);
  });

  it("starts no transaction after its deadline, and tells of each transaction as it is counted", async () => {
    let now = 1_000;
    const told: string[] = [];
    const { g } = guard(start, DEFAULT_CAPS, false, { deadline: 2_000, clock: () => now, onTx: (t) => told.push(`${t.txHash.slice(0, 4)} ${t.cost}`) });
    await g.start();
    g.open();
    const b = built({ txHash: "3".repeat(64), inputs: [["a".repeat(64) + "#0", 30n * ADA]], outputs: [[ADDR, 29_800_000n]] });
    g.record(b, g.admit(b));
    expect(told).toEqual(["3333 200000"]);
    now = 2_000;
    expect(() => g.open()).toThrow(`${MARK.deadline} the pass reached its deadline`);
    expect(g.stopped?.kind).toBe("deadline");
    expect(classify({ action: "failed", note: `${MARK.deadline} x` })).toMatchObject({ action: "not submitted (the pass reached its deadline)", level: "skip" });
  });

  it("writes its pass's id into every transaction, so two passes never build the same one", () => {
    const one = guard(start).g;
    const two = guard(start).g;
    expect(one.passId).toMatch(/^[0-9a-f]{16}$/);
    expect(one.passId).not.toBe(two.passId);
    expect(one.tag()).toMatchObject({ kind: "metadata", metadataLabel: String(PASS_LABEL) });
    expect(JSON.stringify(one.tag())).toContain(one.passId);
  });
});

describe("a pass", () => {
  const job = (name: string, run: KeeperJob["run"], applies: KeeperJob["applies"] = () => null): KeeperJob => ({ name, may: `the ${name} job`, applies, run });

  it("does nothing and fails when the keeper's balance is under its minimum", async () => {
    const { g } = guard([utxo("a".repeat(64) + "#0", 5n * ADA)]);
    let ran = false;
    const lines: string[] = [];
    const r = await runPass({
      rt: {} as VerdictRuntime,
      guard: g,
      jobs: [job("any", async () => ((ran = true), []))],
      keeper: null,
      keeperSource: null,
      dryRun: false,
      ttlMs: 60_000,
      network: "preprod",
      provider: "test",
      log: (l) => lines.push(l),
    });
    expect(ran).toBe(false);
    expect(r.status).toBe("failed");
    expect(r.balance).toBe(5n * ADA);
    expect(r.stopped).toMatch(/^the keeper holds 5 tADA, under its minimum of 20 tADA/);
    expect(lines.some((l) => l.includes("ALERT low balance"))).toBe(true);
    expect(summaryMarkdown(r)).toContain("Status: **failed**");
  });

  it("in a dry run warns of the low balance and goes on, without failing (the live pass is the one that fails)", async () => {
    const { g } = guard([utxo("a".repeat(64) + "#0", 5n * ADA)], DEFAULT_CAPS, true);
    const lines: string[] = [];
    const r = await runPass({ rt: {} as VerdictRuntime, guard: g, jobs: [job("any", async () => [{ action: "would act" }])], keeper: null, keeperSource: null, dryRun: true, ttlMs: 60_000, network: "preprod", provider: "test", log: (l) => lines.push(l) });
    expect(r.jobs.map((j) => j.name)).toEqual(["balance", "any"]);
    expect(r.jobs[0]!.events[0]).toMatchObject({ action: "low balance", level: "warn" });
    expect(r.status).toBe("ok");
    expect(lines.some((l) => l.includes("WARN low balance") && l.includes("a live pass would do nothing and fail"))).toBe(true);
    expect(summaryMarkdown(r)).toContain("**warning**: low balance");
  });

  it("reports a job that does not apply, a failing job as an alert, and skips the rest once the guard stops", async () => {
    const { g } = guard([utxo("a".repeat(64) + "#0", 50n * ADA)]);
    const r = await runPass({
      rt: {} as VerdictRuntime,
      guard: g,
      jobs: [
        job("absent", async () => [], () => "no record on preprod"),
        job("broken", async () => {
          throw new Error("provider said no\nsecond line");
        }),
        job("capped", async () => {
          g.stop("cap", "the pass has submitted its 1 transaction(s)");
          return [{ target: "m".repeat(64), action: "failed", note: `${MARK.cap} the pass has submitted its 1 transaction(s)` }];
        }),
        job("later", async () => [{ action: "never" }]),
      ],
      keeper: null,
      keeperSource: null,
      dryRun: false,
      ttlMs: 60_000,
      network: "preprod",
      provider: "test",
    });
    const by = Object.fromEntries(r.jobs.map((j) => [j.name, j]));
    expect(by.absent!.skipped).toBe("no record on preprod");
    expect(by.broken!.events).toEqual([{ action: "failed", note: "provider said no", level: "alert" }]);
    expect(by.capped!.events[0]).toMatchObject({ action: "not submitted (cap reached)", level: "skip" });
    expect(by.later!.skipped).toBe("not run: the pass has submitted its 1 transaction(s)");
    expect(r.status).toBe("failed");
    expect(r.stopped).toBe("the pass has submitted its 1 transaction(s)");
  });

  it("never shows a provider URL, its key or the keeper's mnemonic in the log or the summary", async () => {
    const words = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong";
    const before = process.env.KEEPER_MNEMONIC;
    process.env.KEEPER_MNEMONIC = words;
    try {
      const lines: string[] = [];
      const { g } = guard([utxo("a".repeat(64) + "#0", 50n * ADA)]);
      const r = await runPass({
        rt: {} as VerdictRuntime,
        guard: g,
        jobs: [
          job("leaky", async () => {
            throw new Error(`GET https://dmtr_example123.cardano-preprod.blockfrost.demeter.run/api/v0/tip failed (${words})`);
          }),
          job("noted", async () => [{ action: "would act", note: "dmtr_example456 refused" }]),
        ],
        keeper: null,
        keeperSource: null,
        dryRun: true,
        ttlMs: 60_000,
        network: "preprod",
        provider: "test",
        log: (m) => lines.push(m),
      });
      const shown = `${lines.join("\n")}\n${summaryMarkdown(r)}`;
      expect(shown).not.toMatch(/dmtr_|demeter\.run|zoo wrong/);
      expect(shown).toMatch(/<url> failed \(<secret>\)/);
    } finally {
      if (before === undefined) delete process.env.KEEPER_MNEMONIC;
      else process.env.KEEPER_MNEMONIC = before;
    }
  });
});

describe("the lock", () => {
  const lockPath = () => join(mkdtempSync(join(tmpdir(), "keeper-lock-")), "pass.lock");
  const age = (path: string, ms: number) => utimesSync(path, (Date.now() - ms) / 1000, (Date.now() - ms) / 1000);

  it("lets one live pass in at a time on one machine", () => {
    const path = lockPath();
    const release = acquireLock(path);
    expect(release).not.toBeNull();
    expect(acquireLock(path)).toBeNull();
    release!();
    const again = acquireLock(path);
    expect(again).not.toBeNull();
    again!();
  });

  it("never takes over a lock another pass has created and not yet written", () => {
    const path = lockPath();
    closeSync(openSync(path, "wx", 0o600));
    expect(acquireLock(path)).toBeNull();
  });

  it("never takes over the lock of a live pass on this host, however old", () => {
    const path = lockPath();
    writeFileSync(path, JSON.stringify({ pid: process.pid, host: hostname(), startedAt: Date.now() - 31 * 60_000 }));
    age(path, 31 * 60_000);
    expect(acquireLock(path)).toBeNull();
    age(path, 5 * 3_600_000);
    expect(acquireLock(path)).toBeNull();
  });

  it("takes over a lock its process on this host left behind, once", () => {
    const path = lockPath();
    // A process id no live process has.
    writeFileSync(path, JSON.stringify({ pid: 2 ** 22 + 12345, host: hostname(), startedAt: Date.now() }));
    const mine = acquireLock(path);
    expect(mine).not.toBeNull();
    expect(acquireLock(path)).toBeNull();
    mine!();
  });

  it("takes over a lock of a host it cannot check only once the file is 30 minutes old", () => {
    const path = lockPath();
    writeFileSync(path, JSON.stringify({ pid: 1, host: "another-host", startedAt: 0 }));
    age(path, 29 * 60_000);
    expect(acquireLock(path)).toBeNull();
    age(path, 31 * 60_000);
    const mine = acquireLock(path);
    expect(mine).not.toBeNull();
    expect(acquireLock(path)).toBeNull();
    mine!();
  });
});

describe("the keeper's key", () => {
  const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
  const OTHER = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong";

  it("refuses to start with only MNEMONIC set, and refuses MNEMONIC as its own", () => {
    expect(() => keeperWordsFromEnv({ MNEMONIC: PHRASE })).toThrow(ONLY_MNEMONIC);
    expect(() => keeperWordsFromEnv({ MNEMONIC: PHRASE, KEEPER_MNEMONIC: ` ${PHRASE.replace(/ /g, "  ")} ` })).toThrow(/^KEEPER_MNEMONIC is MNEMONIC/);
    expect(keeperWordsFromEnv({})).toBeNull();
    expect(keeperWordsFromEnv({ MNEMONIC: PHRASE, KEEPER_MNEMONIC: OTHER })).toEqual(OTHER.split(" "));
    expect(() => keeperWordsFromEnv({ KEEPER_MNEMONIC: "one two three" })).toThrow(/has 3 words/);
  });

  it("reads KEEPER_MNEMONIC_FILE when KEEPER_MNEMONIC is not set, and scrubs the words it read", () => {
    const words = "letter advice cage absurd amount doctor acoustic avoid letter advice cage above";
    const read = (p: string) => (p === "/keys/keeper.mnemonic" ? `${words}\n` : "");
    expect(keeperWordsFromEnv({ KEEPER_MNEMONIC_FILE: "/keys/keeper.mnemonic" }, read)).toEqual(words.split(" "));
    expect(() => keeperWordsFromEnv({ KEEPER_MNEMONIC_FILE: "/keys/keeper.mnemonic", MNEMONIC: words }, read)).toThrow(/^KEEPER_MNEMONIC is MNEMONIC/);
    // Not in the environment, yet never printed.
    expect(safeErrorText(new Error(`failed near ${words}`), {})).toBe("failed near <secret>");
  });

  it("refuses the deployment's own mnemonic on a host where MNEMONIC is not set, from the records alone", async () => {
    await ready();
    const deployment = MeshWallet.brew() as string[];
    const w = await roleWallets(deployment, 0);
    const dir = mkdtempSync(join(tmpdir(), "keeper-keys-"));
    // The deployment record as deploy writes it: admin and guardian keys (accounts 2-7). Its fee address may be a
    // script (a treasury, say): the check does not depend on it, nor on any chain read.
    const record = { params: { admin: { keys: [w.a1.pkh, w.a2.pkh, w.a3.pkh] }, guardian: { keys: [w.g1.pkh, w.g2.pkh, w.g3.pkh] } } } as unknown as DeploymentRecord;
    expect(keeperWordsFromEnv({ KEEPER_MNEMONIC: deployment.join(" ") })).toEqual(deployment);
    const accounts = await accountKeys(deployment);
    expect(accounts.map((a) => a.account)).toEqual([...Array(16).keys()]);
    expect(accounts[0]!.keyHash).toBe(w.deployer.pkh);
    expect(() => checkKeeperAccounts(accounts, recordedKeys(record, "preprod", dir))).toThrow(deploymentWords(2, "S_C admin key 1"));
    expect(deploymentWords(2, "S_C admin key 1")).toMatch(/^KEEPER_MNEMONIC is the deployment's own mnemonic: its account 2 is S_C admin key 1 of this deployment\. .*Treat these words as exposed/);
    // A mnemonic of the keeper's own passes.
    expect(() => checkKeeperAccounts([{ account: 0, keyHash: "ab".repeat(28) }], recordedKeys(record, "preprod", dir))).not.toThrow();
  }, 60_000);

  it("knows the DAO's mint key, a key arbiter, grant lockers and holders as protected, and refuses a key that is one", () => {
    const dir = mkdtempSync(join(tmpdir(), "keeper-keys-"));
    const k = (c: string) => c.repeat(56);
    writeFileSync(join(dir, "preprod.dao.json"), JSON.stringify({ network: "preprod", govKeyHash: k("d") }));
    writeFileSync(join(dir, "preprod.dispute.json"), JSON.stringify({ network: "preprod", arbiter: { kind: "key", hash: k("e") } }));
    writeFileSync(
      join(dir, "preprod.when-verdict.json"),
      JSON.stringify({ network: "preprod", grants: [{ locker: { kind: "key", hash: k("d") }, then: { kind: "key", hash: k("f") } }] }),
    );
    const record = { params: { admin: { keys: [k("a")] }, guardian: { keys: [k("b")] } } } as unknown as DeploymentRecord;
    const keys = recordedKeys(record, "preprod", dir);
    expect(Object.fromEntries(keys)).toEqual({
      [k("a")]: "S_C admin key 1",
      [k("b")]: "guardian key 1",
      [k("d")]: "the DAO's stake-token mint key (the deployer's key), a grant's locker",
      [k("e")]: "the open-dispute arbiter",
      [k("f")]: "a grant's holder",
    });
    expect(() => checkKeeperAccounts([{ account: 0, keyHash: k("d") }], keys)).toThrow(
      "The keeper's key is the DAO's stake-token mint key (the deployer's key), a grant's locker of this deployment.",
    );
  });

  it("holds one key: every role slot but its own is sealed, the deployer's too", async () => {
    await ready();
    const w = await keeperWallets(MeshWallet.brew() as string[]);
    expect(KEEPER_SLOT).not.toBe("deployer");
    expect(w[KEEPER_SLOT].pkh).toMatch(/^[0-9a-f]{56}$/);
    for (const role of ["deployer", "g1", "g2", "c1", "a1", "resolver", "creator", "bob"] as const) {
      expect(w[role].pkh).toBe("");
      expect(() => w[role].wallet).toThrow(`The hosted keeper holds no ${role} key: it signs only as itself (account 0 of KEEPER_MNEMONIC)`);
    }
  });

  it("records the markets the operator opens for it", () => {
    const dir = mkdtempSync(join(tmpdir(), "keeper-rec-"));
    const id = "1".repeat(64);
    addKeeperMarket("preprod", id, dir);
    addKeeperMarket("preprod", id, dir);
    addKeeperMarket("preprod", "2".repeat(64), dir);
    const rec = loadKeeperRecord("preprod", dir);
    expect(rec).toMatchObject({ keyHash: null, markets: [id, "2".repeat(64)] });
    expect(recordedMarkets(rec)).toEqual(new Set([id, "2".repeat(64)]));
    expect(recordedMarkets({ ...rec!, markets: ["not a market id"] })).toEqual(new Set());
  });

  it("records its public identity, and a record is checked against itself", async () => {
    await ready();
    const id = await identityFromWords(OTHER.split(" "));
    expect(id.resolver).toEqual(hostedResolver(id.keyHash));
    const rec = recordOf("preprod", id);
    expect(identityFromRecord(rec)).toEqual(id);
    expect(identityFromRecord({ network: "preprod", keyHash: null, address: null, resolver: null })).toBeNull();
    expect(identityFromRecord(null)).toBeNull();
    const other = await identityFromWords(PHRASE.split(" "));
    expect(() => identityFromRecord({ ...rec, address: other.address })).toThrow(/does not pay from the recorded key hash/);
    expect(() => identityFromRecord({ ...rec, resolver: { ...rec.resolver!, hash: other.resolver.hash } })).toThrow(/not the one the recorded key hash derives/);
  });
});

describe("the hosted resolver credential", () => {
  it("is a script of one signature, distinct per key", () => {
    const a = hostedResolver(KEEPER);
    expect(a.script).toEqual({ type: "sig", keyHash: KEEPER });
    expect(a.hash).toMatch(/^[0-9a-f]{56}$/);
    expect(a.hash).not.toBe(KEEPER);
    expect(a.rewardAddress).toMatch(/^stake_test1/);
    expect(hostedResolver("cd".repeat(28)).hash).not.toBe(a.hash);
    expect(() => hostedResolver("abc")).toThrow(/Not a key hash/);
  });
});

describe("whether the hosted resolver is registered", () => {
  const fetcher = (get: () => Promise<unknown>, info: () => Promise<unknown>) => ({ get, fetchAccountInfo: info }) as never;
  const said = (status: number) => async () => {
    throw JSON.stringify({ data: "no", status });
  };
  const fail = (e: unknown) => async () => {
    throw e;
  };

  it("is unknown, not 'no', when the provider does not answer", async () => {
    expect(await registration(fetcher(said(429), said(429)), "stake_test1x")).toBe("unknown");
    expect(await registration(fetcher(said(404), said(503)), "stake_test1x")).toBe("unknown");
    expect(await registration(fetcher(said(404), fail(JSON.stringify({ code: "ECONNABORTED", message: "Request failed: ECONNABORTED" }))), "stake_test1x")).toBe("unknown");
    expect(await registration(fetcher(said(404), fail(Object.assign(new Error("Request failed with status code 500"), { response: { status: 500 } }))), "stake_test1x")).toBe("unknown");
  });

  it("is no for a credential the chain has never seen (Blockfrost's 404, Koios's empty answer), yes when active", async () => {
    expect(await registration(fetcher(said(404), said(404)), "stake_test1x")).toBe("unregistered");
    expect(await registration(fetcher(said(404), fail("{}")), "stake_test1x")).toBe("unregistered");
    expect(await registration(fetcher(said(404), async () => ({ active: true })), "stake_test1x")).toBe("registered");
    expect(await registration(fetcher(async () => ({ active: false }), said(429)), "stake_test1x")).toBe("unregistered");
  });

  it("makes the register job wait a pass, with no alert, when the provider does not answer", async () => {
    const h = hostedResolver(KEEPER);
    const m = market({ id: "1".repeat(64), resolver: h.hash, resolveAfter: 0, timeout: 10 * MIN, cutoff: 0 });
    const rt = { now: async () => MIN, provider: fetcher(said(429), said(429)) } as unknown as VerdictRuntime;
    const { g } = guard([utxo("a".repeat(64) + "#0", 50n * ADA)]);
    const r = await runPass({ rt, guard: g, jobs: KEEPER_JOBS.filter((j) => j.name === "register" || j.name === "propose"), keeper: { keyHash: KEEPER, address: ADDR, resolver: h }, keeperSource: "KEEPER_MNEMONIC", dryRun: false, ttlMs: MIN, network: "preprod", provider: "test", ...withMarkets([m]) });
    expect(r.jobs.map((j) => [j.name, j.skipped ?? j.events.map((e) => `${e.level}: ${e.action}`)])).toEqual([
      ["register", ["skip: not checked"]],
      ["propose", "the provider did not say whether the hosted resolver's reward address is registered; asked again next pass"],
    ]);
    expect(r.status).toBe("ok");
  });
});

const MIN = 60_000;

/** A market datum as the jobs read it. */
function market(o: { id: string; resolver: string; resolveAfter: number; timeout: number; cutoff: number; questionHash?: string; claimDeadline?: number }): MarketUtxo {
  return {
    utxo: { input: { txHash: o.id, outputIndex: 0 }, output: { address: "addr_test1market", amount: [] } },
    datum: {
      marketId: o.id,
      questionHash: o.questionHash ?? "0".repeat(64),
      cutoff: o.cutoff,
      resolveAfter: o.resolveAfter,
      resolutionTimeout: o.timeout,
      claimDeadline: o.claimDeadline ?? o.timeout + 60 * MIN,
      status: { kind: "Open" },
      resolver: { kind: "single", credential: hostedResolverCredential({ hash: o.resolver } as never) },
    },
  } as unknown as MarketUtxo;
}

/** runPass options whose markets() serves `ms` (the jobs read the markets through the context). */
function withMarkets(ms: MarketUtxo[]) {
  return { listMarkets: async () => ms };
}

describe("strangers' markets", () => {
  const h = hostedResolver(KEEPER);
  /** A dry run of the propose job alone over `ms`, at `now`, with the questions published in a fresh deployments dir. */
  async function proposeDry(
    ms: MarketUtxo[],
    now: number,
    o: { recorded?: string[]; observe?: (at: number) => Promise<Observation>; docs?: ReturnType<typeof adaUsdQuestion>[]; live?: boolean } = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), "keeper-share-"));
    mkdirSync(dir, { recursive: true });
    for (const d of o.docs ?? []) recordQuestion("preprod", d, dir);
    // A provider that says the hosted resolver is registered (a live pass asks).
    const provider = { get: async () => ({ active: true }) };
    const rt = { now: async () => now, provider, scripts: { outcome: { hash: "0".repeat(56) } } } as unknown as VerdictRuntime;
    const { g } = guard([utxo("a".repeat(64) + "#0", 50n * ADA)], DEFAULT_CAPS, !o.live);
    return runPass({
      rt,
      guard: g,
      jobs: KEEPER_JOBS.filter((j) => j.name === "propose"),
      keeper: { keyHash: KEEPER, address: ADDR, resolver: h },
      keeperSource: "KEEPER_MNEMONIC",
      dryRun: !o.live,
      ttlMs: MIN,
      network: "preprod",
      provider: "test",
      dir,
      recorded: o.recorded,
      observe: o.observe ?? (async () => ({ kraken: 0.5, coinbase: 0.5 })),
      ...withMarkets(ms),
    });
  }
  const sha = (d: ReturnType<typeof adaUsdQuestion>) => createHash("sha256").update(questionText(d)).digest("hex");

  it("wait behind the operator's recorded markets, and get at most --others per pass", async () => {
    const t0 = 1_800_000_000_000 - (1_800_000_000_000 % MIN);
    const doc = adaUsdQuestion("0.40", t0);
    const q = sha(doc);
    // Three strangers' markets time out before the operator's.
    const spam = [1, 2, 3].map((i) => market({ id: String(i).repeat(64), resolver: h.hash, cutoff: t0, resolveAfter: t0, timeout: t0 + i * MIN * 10, questionHash: q }));
    const ours = market({ id: "9".repeat(64), resolver: h.hash, cutoff: t0, resolveAfter: t0, timeout: t0 + 60 * MIN, questionHash: q });
    const r = await proposeDry([...spam, ours], t0 + 2 * MIN, { recorded: [ours.datum.marketId], docs: [doc] });
    const events = r.jobs[0]!.events.map((e) => [e.target?.slice(0, 4) ?? "-", e.action]);
    expect(events).toEqual([
      ["-", "not looked at"],
      ["9999", "would propose Yes"],
      ["1111", "would propose Yes"],
      ["2222", "would propose Yes"],
    ]);
    expect(r.jobs[0]!.events[0]!.note).toBe("1 more market(s) that the operator did not record wait for a later pass (at most 2 per pass)");
  });

  it("skip a market whose question is observed before its trading cutoff", async () => {
    const t0 = 1_800_000_000_000 - (1_800_000_000_000 % MIN);
    const doc = adaUsdQuestion("0.40", t0 - 2 * MIN);
    const trap = market({ id: "7".repeat(64), resolver: h.hash, cutoff: t0, resolveAfter: t0, timeout: t0 + 30 * MIN, questionHash: sha(doc) });
    const r = await proposeDry([trap], t0 + 2 * MIN, { docs: [doc] });
    expect(r.jobs[0]!.events).toEqual([
      { target: trap.datum.marketId, action: "skip", note: "its question is observed before trading closes, so its answer is public while it trades", level: "skip" },
    ]);
  });

  it("raise an alert when a recorded market's sources stay silent too long, or it times out unproposed; a stranger's waits quietly", async () => {
    const t0 = 1_800_000_000_000 - (1_800_000_000_000 % MIN);
    const doc = adaUsdQuestion("0.40", t0);
    const q = sha(doc);
    const silent = async (): Promise<Observation> => ({ kraken: null, coinbase: null, errors: { kraken: "HTTP 403", coinbase: "HTTP 403" } });
    const ours = market({ id: "9".repeat(64), resolver: h.hash, cutoff: t0, resolveAfter: t0, timeout: t0 + 3 * 60 * MIN, questionHash: q });
    const theirs = market({ id: "8".repeat(64), resolver: h.hash, cutoff: t0, resolveAfter: t0, timeout: t0 + 3 * 60 * MIN, questionHash: q });
    const pass = (now: number, live = true) => proposeDry([ours, theirs], now, { recorded: [ours.datum.marketId], observe: silent, docs: [doc], live });
    const at = async (now: number, live = true) => (await pass(now, live)).jobs[0]!.events.map((e) => [e.target!.slice(0, 4), e.action, e.level]);
    // Early: a wait, no alert.
    expect(await at(t0 + 2 * MIN)).toEqual([["9999", "wait", "skip"], ["8888", "wait", "skip"]]);
    // Past the observation time by LATE_MS: the recorded market's wait is an alert, and the live pass fails.
    expect(await at(t0 + LATE_MS + MIN)).toEqual([["9999", "wait", "alert"], ["8888", "wait", "skip"]]);
    expect((await pass(t0 + LATE_MS + MIN)).status).toBe("failed");
    // A dry run (CI's) only warns of what the chain's state says.
    expect(await at(t0 + LATE_MS + MIN, false)).toEqual([["9999", "wait", "warn"], ["8888", "wait", "skip"]]);
    expect((await pass(t0 + LATE_MS + MIN, false)).status).toBe("ok");
    // Timed out with no proposal: an alert for the recorded market, for an hour.
    expect(await at(t0 + 3 * 60 * MIN + 5 * MIN)).toEqual([["9999", "timed out with no proposal", "alert"]]);
    expect(await at(t0 + 3 * 60 * MIN + 61 * MIN)).toEqual([]);
  });

  it("are bounded by --others, which 0 turns off", async () => {
    const { capsOf } = await import("../keeper-cli.js");
    expect(capsOf({}).maxOthers).toBe(2);
    expect(capsOf({ others: "0" }).maxOthers).toBe(0);
    expect(() => capsOf({ others: "-1" })).toThrow("--others takes a whole number, 0 or more (got -1)");
    expect(() => capsOf({ "max-tx": "0" })).toThrow("--max-tx takes a whole number, 1 or more (got 0)");
  });
});

describe("the log and the summary", () => {
  it("prints one line per action, with the transaction and its explorer link", () => {
    const at = new Date("2026-12-12T10:00:00Z");
    const tx = "9".repeat(64);
    expect(eventLine("propose", { target: "1".repeat(64), action: "propose Yes", txHash: tx }, "preprod", at)).toBe(
      `2026-12-12T10:00:00Z  propose       1111111111111111…  propose Yes  tx ${tx}  https://preprod.cardanoscan.io/transaction/${tx}`,
    );
    expect(explorerTx("devnet", tx)).toBeNull();
    expect(classify({ action: "failed", note: `${MARK.conflict} another pass` })).toMatchObject({ action: "not submitted (another pass is at work)", level: "skip" });
    expect(fmtAda(2_500_000n)).toBe("2.5 tADA");
    // A refusal for an input another transaction took, as the node, Ogmios, Yaci and the emulator word it.
    for (const said of ["BadInputsUTxO", "unknownUtxoReference", "All inputs are spent", "UtxoNotAvailable: Missing inputs"]) expect(SPENT_INPUT.test(said)).toBe(true);
    expect(SPENT_INPUT.test("ValueNotConservedUTxO")).toBe(false);
    expect(fmtAda(-1_700_000n)).toBe("-1.7 tADA");
  });

  it("writes the pass as Markdown with links to each transaction", async () => {
    const { g } = guard([utxo("a".repeat(64) + "#0", 50n * ADA)]);
    const tx = "7".repeat(64);
    const r = await runPass({
      rt: {} as VerdictRuntime,
      guard: g,
      jobs: [{ name: "sweep", may: "sweep after the claim deadline", applies: () => null, run: async () => [{ target: "e".repeat(64), action: "swept", txHash: tx }] }],
      keeper: { keyHash: KEEPER, address: ADDR, resolver: hostedResolver(KEEPER) },
      keeperSource: "KEEPER_MNEMONIC",
      dryRun: false,
      ttlMs: 60_000,
      network: "preprod",
      provider: "Koios preprod (keyless)",
    });
    const md = summaryMarkdown(r);
    expect(md).toContain("Status: done. Mode: live. Provider: Koios preprod (keyless).");
    expect(md).toContain(`Keeper: \`${ADDR}\` (key hash \`${KEEPER}\`, from KEEPER_MNEMONIC).`);
    expect(md).toContain(`| sweep | \`eeeeeeeeeeeeeeee…\` | swept | [\`777777777777…\`](https://preprod.cardanoscan.io/transaction/${tx}) |`);
    expect(md).toContain("| sweep | sweep after the claim deadline | 1 item(s) |");
  });
});
