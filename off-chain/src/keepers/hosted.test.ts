// The hosted keeper's parts that need no chain: the registry, the caps and
// what a transaction costs, the balance check, the lock that keeps two passes
// on one machine apart, the refusal of MNEMONIC, the sealed role slots, the
// identity record, and the log and summary.

import { mkdtempSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { ready } from "@cardano-sdk/crypto";
import { MeshWallet, type UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import type { VerdictRuntime } from "../deploy-node.js";
import {
  identityFromRecord,
  identityFromWords,
  KEEPER_SLOT,
  keeperWallets,
  keeperWordsFromEnv,
  ONLY_MNEMONIC,
  recordOf,
} from "../keeper-node.js";
import { hostedResolver } from "../verdict/index.js";
import {
  acquireLock,
  classify,
  DEFAULT_CAPS,
  eventLine,
  explorerTx,
  fmtAda,
  Guard,
  type KeeperJob,
  MARK,
  runPass,
  summaryMarkdown,
} from "./hosted.js";
import { KEEPER_JOBS, selectJobs } from "./jobs.js";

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

function guard(utxos: UTxO[], caps = DEFAULT_CAPS, dryRun = false) {
  let list = utxos;
  const g = new Guard({ caps, dryRun, address: ADDR, keyHash: KEEPER, fetch: async () => list });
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

  it("in a dry run reports the low balance as an alert and goes on", async () => {
    const { g } = guard([utxo("a".repeat(64) + "#0", 5n * ADA)], DEFAULT_CAPS, true);
    const r = await runPass({ rt: {} as VerdictRuntime, guard: g, jobs: [job("any", async () => [{ action: "would act" }])], keeper: null, keeperSource: null, dryRun: true, ttlMs: 60_000, network: "preprod", provider: "test" });
    expect(r.jobs.map((j) => j.name)).toEqual(["balance", "any"]);
    expect(r.status).toBe("failed");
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
  it("lets one live pass in at a time on one machine, and takes over a stale lock", () => {
    const path = join(mkdtempSync(join(tmpdir(), "keeper-lock-")), "pass.lock");
    const release = acquireLock(path);
    expect(release).not.toBeNull();
    expect(acquireLock(path)).toBeNull();
    release!();
    const again = acquireLock(path);
    expect(again).not.toBeNull();
    // An hour later the lock counts as stale and is taken over.
    expect(acquireLock(path, { now: () => Date.now() + 3_600_000 })).not.toBeNull();
    again!();
  });

  it("takes over a lock its process on this host left behind", () => {
    const path = join(mkdtempSync(join(tmpdir(), "keeper-lock-")), "pass.lock");
    // A process id no live process has.
    writeFileSync(path, JSON.stringify({ pid: 2 ** 22 + 12345, host: hostname(), startedAt: Date.now() }));
    expect(acquireLock(path)).not.toBeNull();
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

  it("reads KEEPER_MNEMONIC_FILE when KEEPER_MNEMONIC is not set", () => {
    const read = (p: string) => (p === "/keys/keeper.mnemonic" ? `${OTHER}\n` : "");
    expect(keeperWordsFromEnv({ KEEPER_MNEMONIC_FILE: "/keys/keeper.mnemonic" }, read)).toEqual(OTHER.split(" "));
    expect(() => keeperWordsFromEnv({ KEEPER_MNEMONIC_FILE: "/keys/keeper.mnemonic", MNEMONIC: OTHER }, read)).toThrow(/^KEEPER_MNEMONIC is MNEMONIC/);
  });

  it("holds one key: every role slot but its own is sealed", async () => {
    await ready();
    const w = await keeperWallets(MeshWallet.brew() as string[]);
    expect(w[KEEPER_SLOT].pkh).toMatch(/^[0-9a-f]{56}$/);
    for (const role of ["g1", "g2", "c1", "a1", "resolver", "creator"] as const) {
      expect(w[role].pkh).toBe("");
      expect(() => w[role].wallet).toThrow(`The hosted keeper holds no ${role} key: it signs only as itself (account 0 of KEEPER_MNEMONIC)`);
    }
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
