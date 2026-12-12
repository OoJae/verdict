// The node-side deploy path (role wallets from one mnemonic, MeshWallet payer
// and signers, record round trip) on the TxEmulator, plus the network guard,
// the provider precedence, the choice of network from the env files, and what
// a failed request says. No network access.

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ready } from "@cardano-sdk/crypto";
import { type IFetcher, MeshWallet, ProviderError, TxBuilder, type UTxO } from "@meshsdk/core";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { describe, expect, it, vi } from "vitest";

import {
  checkTarget,
  connectFromEnv,
  type Connection,
  defaultNetwork,
  deployOn,
  loadRecord,
  roleWallets,
  runtimeOn,
  saveRecord,
} from "./deploy-node.js";
import type { ChainProvider } from "./node.js";
import { createProvider, describeProvider, loadEnv, providerFromEnv, safeErrorText, walletFetcher } from "./node.js";
import {
  createMarketParts,
  type DeploymentRecord,
  faucetParts,
  getMarket,
  listMarkets,
  marketTimeline,
  mintSetParts,
  positionsOf,
  quantityOf,
  readConfig,
} from "./verdict/index.js";

// createProvider as it is, unless a test answers for it.
vi.mock("./node.js", async (orig) => {
  const actual = await orig<typeof import("./node.js")>();
  return { ...actual, createProvider: vi.fn(actual.createProvider) };
});

const CONFIG_VARS = ["CARDANO_NETWORK", "INDEXER_URL", "YACI_ADMIN_URL", "MNEMONIC", "DEMETER_URL", "KOIOS_TOKEN", "BLOCKFROST_PROJECT_ID"];

/**
 * Run `fn` from <root>/off-chain of a fresh layout (`root` is <root>/.env,
 * `local` is <root>/off-chain/.env.local) with none of the configuration
 * variables set, so no real env file or variable is read.
 */
async function inLayout<T>(files: { root?: string; local?: string }, fn: () => T | Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "verdict-env-"));
  mkdirSync(join(root, "off-chain"));
  if (files.root !== undefined) writeFileSync(join(root, ".env"), files.root);
  if (files.local !== undefined) writeFileSync(join(root, "off-chain", ".env.local"), files.local);
  const saved = new Map(CONFIG_VARS.map((k) => [k, process.env[k]]));
  for (const k of CONFIG_VARS) delete process.env[k];
  const cwd = process.cwd();
  process.chdir(join(root, "off-chain"));
  try {
    return await fn();
  } finally {
    process.chdir(cwd);
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("network guard", () => {
  it("refuses a public network while a devnet indexer is set", () => {
    expect(() => checkTarget("preprod", "http://localhost:8080/api/v1")).toThrow(/Refusing/);
    expect(() => checkTarget("preview", "http://x")).toThrow(/Refusing/);
    expect(() => checkTarget("devnet", "http://localhost:8080/api/v1")).not.toThrow();
    expect(() => checkTarget("preprod", "")).not.toThrow();
    expect(() => checkTarget("devnet", "")).toThrow(/No local devnet/);
    expect(() => checkTarget("mainnet", "")).toThrow(/Unknown network/);
  });
});

describe("provider precedence", () => {
  it("INDEXER_URL, then DEMETER_URL, then KOIOS_TOKEN, then BLOCKFROST_PROJECT_ID, then keyless Koios", () => {
    const all = {
      INDEXER_URL: "http://localhost:8080/api/v1",
      DEMETER_URL: "https://key.cardano-preprod.blockfrost-m1.dmtr.host/api/v0/",
      KOIOS_TOKEN: "tok",
      BLOCKFROST_PROJECT_ID: "preprodXYZ",
    };
    expect(providerFromEnv(all, "preprod").kind).toBe("yaci");
    const demeter = providerFromEnv({ ...all, INDEXER_URL: " " }, "preprod");
    expect(demeter).toEqual({ kind: "demeter", url: "https://key.cardano-preprod.blockfrost-m1.dmtr.host/api/v0" });
    expect(describeProvider(demeter)).not.toContain("key.");
    expect(providerFromEnv({ ...all, INDEXER_URL: "", DEMETER_URL: "" }, "preprod")).toEqual({
      kind: "koios",
      network: "preprod",
      token: "tok",
    });
    expect(providerFromEnv({ BLOCKFROST_PROJECT_ID: "p" }, "preprod")).toEqual({ kind: "blockfrost", projectId: "p" });
    expect(providerFromEnv({}, "preview")).toEqual({ kind: "koios", network: "preview" });
  });
});

describe("network selection", () => {
  // As connectFromEnv does: the default network, then the rest of the configuration.
  const chosen = () => {
    const network = defaultNetwork();
    const env = loadEnv();
    return [network, env.ok ? env.env.network : env.missing];
  };
  const NO_DEVNET = "CARDANO_NETWORK=preview\nINDEXER_URL=\n";

  it("CARDANO_NETWORK in ../.env sets the default network, .env.local overrides it, and loadEnv agrees", async () => {
    await inLayout({ root: NO_DEVNET, local: "MNEMONIC=test words only\n" }, () => expect(chosen()).toEqual(["preview", "preview"]));
    await inLayout({ root: NO_DEVNET, local: "CARDANO_NETWORK=preprod\nMNEMONIC=test words only\n" }, () =>
      expect(chosen()).toEqual(["preprod", "preprod"]),
    );
    // Set nowhere: one default for both.
    await inLayout({ local: "MNEMONIC=test words only\n" }, () => expect(chosen()).toEqual(["preprod", "preprod"]));
  });

  it("refuses to guess when a devnet is up and CARDANO_NETWORK names another network outside ../.env", async () => {
    const devnet = "CARDANO_NETWORK=preprod\nINDEXER_URL=http://localhost:8080/api/v1\n";
    await inLayout({ root: devnet }, () => expect(defaultNetwork()).toBe("devnet"));
    await inLayout({ root: devnet, local: "CARDANO_NETWORK=preview\n" }, () =>
      expect(() => defaultNetwork()).toThrow(/Which network\?.*CARDANO_NETWORK is preview.*--network devnet/),
    );
  });

  it("the read-only commands connect without MNEMONIC; the others still need it", async () => {
    // A provider that answers as preprod (magic 1) and nothing else.
    const offline = {
      get: async (u: string) => (u === "genesis" ? { network_magic: 1 } : Promise.reject(new Error("offline"))),
      fetchAddressUTxOs: async () => [],
    } as unknown as ChainProvider;
    const actual = await vi.importActual<typeof import("./node.js")>("./node.js");
    vi.mocked(createProvider).mockReturnValue(offline);
    try {
      await inLayout({ root: "CARDANO_NETWORK=preprod\nINDEXER_URL=\n" }, async () => {
        await expect(connectFromEnv(undefined, () => {})).rejects.toThrow(/Missing required configuration: MNEMONIC/);
        const logs: string[] = [];
        const conn = await connectFromEnv(undefined, (m) => void logs.push(m), { readOnly: true });
        expect(conn.network).toBe("preprod");
        expect(logs.join("\n")).toMatch(/no MNEMONIC: reading only/);
      });
    } finally {
      vi.mocked(createProvider).mockImplementation(actual.createProvider);
    }
  });
});

describe("secrets in errors", () => {
  const KEY = "dmtr_blockfrost1fakekeyfakekeyfakekey";
  const HOST = `${KEY}.cardano-preprod.blockfrost-m1.dmtr.host`;

  it("a failed request on a Demeter URL names neither its host nor its key, in the strict read or in Mesh's own", async () => {
    const p = createProvider({ kind: "demeter", url: `https://${HOST}/api/v0` });
    // No network: the HTTP client fails as it does when DNS does, naming the host.
    const ax = (p as unknown as { _axiosInstance: { defaults: { adapter: unknown } } })._axiosInstance;
    ax.defaults.adapter = async (config: { baseURL?: string }) => {
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${new URL(config.baseURL!).host}`), {
        code: "ENOTFOUND",
        isAxiosError: true,
        config,
        // No `request`: Mesh then words the error from its message, host and all
        // (with one, it reaches for XMLHttpRequest, which Node lacks, and the
        // test would pass whatever the redaction did).
      });
    };
    const read = await p.fetchAddressUTxOs("addr_test1wz0000").catch((e: unknown) => e);
    const mesh = await p.fetchUTxOs("cd".repeat(32)).catch((e: unknown) => e);
    expect(String(read)).toMatch(/ENOTFOUND/);
    expect(String(mesh)).toMatch(/ENOTFOUND/);
    for (const e of [read, mesh]) {
      expect(`${String(e)} ${JSON.stringify(e)} ${(e as Error).stack ?? ""}`).not.toMatch(/fakekey/i);
    }
  });

  it("error text to print or save names no URL, host or configured secret, and says Koios's daily limit plainly", () => {
    const vars = { DEMETER_URL: `https://${HOST}/api/v0`, BLOCKFROST_PROJECT_ID: "preprodPROJECTIDPROJECTID", KOIOS_TOKEN: "koios.token.secret" };
    const raw = new Error(
      `getaddrinfo ENOTFOUND ${HOST}; GET https://${HOST}/api/v0/addresses failed; project_id preprodPROJECTIDPROJECTID; Bearer koios.token.secret; at ${KEY}`,
    );
    const text = safeErrorText(raw, vars);
    expect(text).not.toMatch(/fakekey|PROJECTID|token\.secret/i);
    expect(text).toContain("ENOTFOUND <host>");
    expect(safeErrorText(JSON.stringify({ data: "Exceeded Tier Limit, count was 5437", status: 429 }), {})).toMatch(
      /^Koios has reached its daily limit .* Set KOIOS_TOKEN, BLOCKFROST_PROJECT_ID or DEMETER_URL/,
    );
    expect(safeErrorText(new Error("Script evaluation failed: trace mint"), vars)).toBe("Script evaluation failed: trace mint");
  });
});

describe("wallet reads", () => {
  it("a wallet reads past a UTxO whose reference script is marked by hash; the bare provider would not", async () => {
    await ready();
    const words = MeshWallet.brew() as string[];
    const wallet = async (fetcher: IFetcher) => {
      const w = new MeshWallet({ networkId: 0, fetcher, key: { type: "mnemonic", words } });
      await w.init();
      return w;
    };
    const address = await (await wallet(undefined as never)).getChangeAddress();
    const at = (ix: number, scriptRef?: string): UTxO => ({
      input: { txHash: "cd".repeat(32), outputIndex: ix },
      output: { address, amount: [{ unit: "lovelace", quantity: "5000000" }], ...(scriptRef && { scriptRef, scriptHash: scriptRef }) },
    });
    // What an address read gives for a UTxO with a reference script: its hash as a marker.
    const provider = { fetchAddressUTxOs: async () => [at(0), at(1, "ab".repeat(28))], fetchProtocolParameters: async () => "pp" } as unknown as ChainProvider;
    await expect((await wallet(provider)).getUtxos()).rejects.toThrow();
    expect((await (await wallet(walletFetcher(provider))).getUtxos()).map((u) => u.input.outputIndex)).toEqual([0]);
    expect(await (walletFetcher(provider) as unknown as { fetchProtocolParameters(): Promise<string> }).fetchProtocolParameters()).toBe("pp");
  });

  it("a wallet reads its UTxOs afresh each time: no cache keeps an input the last transaction spent", async () => {
    await ready();
    const words = MeshWallet.brew() as string[];
    const probe = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
    await probe.init();
    const address = await probe.getChangeAddress();
    const at = (txHash: string): UTxO => ({
      input: { txHash, outputIndex: 0 },
      output: { address, amount: [{ unit: "lovelace", quantity: "5000000" }] },
    });
    let current = [at("aa".repeat(32))];
    let reads = 0;
    const provider = { fetchAddressUTxOs: async () => (reads++, current) } as unknown as ChainProvider;
    const w = new MeshWallet({ networkId: 0, fetcher: walletFetcher(provider), key: { type: "mnemonic", words } });
    await w.init();
    expect((await w.getUtxos()).map((u) => u.input.txHash)).toEqual(["aa".repeat(32)]);
    // A transaction spends it; the next read, a moment later, must not answer from a cache.
    current = [at("bb".repeat(32))];
    expect((await w.getUtxos()).map((u) => u.input.txHash)).toEqual(["bb".repeat(32)]);
    expect(reads).toBe(2);
  });
});

describe("deploy with role wallets (emulator)", () => {
  it("deploys, resumes as a no-op, and runs a market through the runtime", async () => {
    await ready();
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
    const words = MeshWallet.brew() as string[];
    const wallets = await roleWallets(words, 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
    em.fund(wallets.creator.address, { lovelace: 500_000_000n });
    em.fund(wallets.alice.address, { lovelace: 500_000_000n });

    const conn: Connection = {
      network: "devnet",
      provider,
      networkInput: "preprod",
      builder,
      wallets,
      now: async () => em.time,
      waitFor: async () => {},
    };
    const dir = mkdtempSync(join(tmpdir(), "verdict-deploy-"));
    const { record } = await deployOn(conn, { save: (r) => saveRecord(r, dir) });
    expect(loadRecord("devnet", dir)).toEqual(record);
    expect(Object.keys(record.refs).sort()).toEqual(["committee", "order", "outcome", "pool", "sm", "testUsd"]);
    expect(record.txs.faucet).toBeDefined();
    expect(record.params.orderNonce).toBe("00");
    expect(record.hashes.order).toMatch(/^[0-9a-f]{56}$/);

    // Resuming with the record submits nothing new.
    const again = await deployOn(conn, { prev: record });
    expect(again.record.txs).toEqual(record.txs);

    // A vault deploy moves every reference script into reference_vault, and
    // nothing else; run again, it submits nothing.
    const vaultSteps: string[] = [];
    const logStep = (m: string) => vaultSteps.push(m.slice(0, m.lastIndexOf(": ")));
    const frozen = await deployOn({ ...conn, log: logStep }, { prev: record, vault: true });
    expect(vaultSteps.sort()).toEqual(["committee", "order", "outcome", "pool", "sm", "testUsd"].map((n) => `refs:${n}`));
    for (const ref of Object.values(frozen.record.refs)) {
      const [u] = em.utxos({ address: record.addresses.referenceVault }).filter(
        (x) => x.input.txHash === ref!.txHash && x.input.outputIndex === ref!.outputIndex,
      );
      expect(u?.output.scriptRef).toBeTruthy();
    }
    expect({ ...frozen.record, refs: {}, txs: {} }).toEqual({ ...record, refs: {}, txs: {} });
    vaultSteps.length = 0;
    await deployOn({ ...conn, log: logStep }, { prev: frozen.record, vault: true });
    expect(vaultSteps).toEqual([]);

    // A record written before the venue (no order nonce, hash, address, ref or
    // step) resumes by publishing the order reference script alone, and every
    // other field stays as it was.
    const old = structuredClone(record) as DeploymentRecord;
    delete old.params.orderNonce;
    delete old.hashes.order;
    delete old.addresses.order;
    delete old.refs.order;
    delete old.txs["refs:order"];
    const steps: string[] = [];
    const resumed = await deployOn({ ...conn, log: (m) => steps.push(m.slice(0, m.lastIndexOf(": "))) }, { prev: old });
    expect(steps).toEqual(["refs:order"]);
    const r = resumed.record;
    expect(r).toEqual({
      ...old,
      params: { ...old.params, orderNonce: "00" },
      hashes: { ...old.hashes, order: record.hashes.order },
      addresses: { ...old.addresses, order: record.addresses.order },
      refs: { ...old.refs, order: r.refs.order },
      txs: { ...old.txs, "refs:order": r.txs["refs:order"] },
    });
    expect(r.refs.order?.txHash).toBe(r.txs["refs:order"]);

    const rt = await runtimeOn(conn, record);
    const settings = await readConfig(em, rt.scripts);
    expect(settings?.datum.current.guardian).toEqual({ kind: "script", hash: rt.scripts.gNs.hash });

    // Faucet, create, mint: payer and resolver signatures from MeshWallets.
    await rt.send("alice", faucetParts(rt.ctx, { amount: 100_000_000n }));
    const now = em.time;
    const seed = (await wallets.creator.wallet.getUtxos()).find((u) => u.output.amount.length === 1)!;
    const create = createMarketParts(rt.ctx, {
      seed,
      settings: settings!,
      terms: {
        questionHash: "ab".repeat(32),
        collateral: { policy: rt.scripts.testUsd.hash, name: "74555344" },
        unit: 2_000_000n,
        ...marketTimeline(settings!.datum.current, now, { ttlMs: 60_000 }),
        resolver: { kind: "single", credential: { kind: "key", hash: wallets.resolver.pkh } },
        creator: wallets.creator.address,
      },
      now,
      ttlMs: 60_000,
    });
    await rt.send("creator", create, ["resolver"]);
    expect((await listMarkets(em, rt.scripts)).map((m) => m.datum.marketId)).toEqual([create.marketId]);

    const market = (await getMarket(em, rt.scripts, create.marketId))!;
    await rt.send(
      "alice",
      mintSetParts(rt.ctx, { market, settings: settings!.utxo, pools: [], k: 3n, now: em.time, ttlMs: 60_000 }),
    );
    const held = positionsOf(em.utxos({ address: wallets.alice.address }), rt.scripts, create.marketId);
    expect(held).toMatchObject({ yes: 3n, no: 3n });
  }, 60_000);
});

describe("a submit whose outcome is unknown (emulator)", () => {
  it("waits for that transaction's hash and resends the same bytes instead of failing", async () => {
    await ready();
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    // The next submit after `lose` is set is lost on the way: no answer, nothing sent.
    let lose = false;
    const sent: string[] = [];
    const submitter = {
      submitTx: async (tx: string) => {
        if (lose) {
          lose = false;
          throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        }
        const hash = await em.submitTx(tx);
        sent.push(hash);
        return hash;
      },
    };
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em, submitter });
    const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
    em.fund(wallets.alice.address, { lovelace: 500_000_000n });
    const logs: string[] = [];
    const resends: string[] = [];
    const conn: Connection = {
      network: "devnet",
      provider,
      networkInput: "preprod",
      builder,
      wallets,
      now: async () => em.time,
      waitFor: async (txHash, resubmit) => {
        if ((await em.fetchUTxOs(txHash)).length > 0) return;
        resends.push(txHash);
        await resubmit?.();
        if ((await em.fetchUTxOs(txHash)).length === 0) throw new Error(`tx ${txHash} was not confirmed in time`);
      },
      log: (m) => void logs.push(m),
    };
    const { record } = await deployOn(conn);
    const rt = await runtimeOn(conn, record);

    lose = true;
    const built = await rt.send("alice", faucetParts(rt.ctx, { amount: 5_000_000n }));
    expect(resends).toEqual([built.txHash]);
    expect(sent.at(-1)).toBe(built.txHash);
    expect(logs.at(-1)).toContain(built.txHash);
    const tusd = em.utxos({ address: wallets.alice.address }).reduce((s, u) => s + quantityOf(u, rt.scripts.testUsd.unit), 0n);
    expect(tusd).toBe(5_000_000n);
  }, 60_000);
});

describe("a submit the provider refused fails at once; one whose outcome is unknown is waited for (stubbed submitters)", () => {
  /** A failed request as Mesh's providers throw it: its status and the provider's answer, as JSON. */
  const answered = (status: number, data: unknown) => JSON.stringify({ data, status });
  /** A request that got no answer, as Mesh's providers throw it once the error is redacted. */
  const unanswered = (code: string, message: string) => JSON.stringify({ code, message });

  /**
   * Verdict on a fresh emulator; each `runtime` submits through `submitTx` instead of the emulator,
   * as a wallet when `wallet` is set (Mesh counts every failure of a wallet as possibly delivered).
   */
  async function deployed() {
    await ready();
    const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
    const provider = em as unknown as ChainProvider;
    const wallets = await roleWallets(MeshWallet.brew() as string[], 0, em, provider);
    em.fund(wallets.deployer.address, { lovelace: 2_000_000_000n });
    em.fund(wallets.alice.address, { lovelace: 500_000_000n });
    const base = { network: "devnet" as const, provider, networkInput: "preprod" as const, wallets, now: async () => em.time };
    const { record } = await deployOn({ ...base, builder: new TxBuilder({ network: "preprod", provider: em, evaluator: em }), waitFor: async () => {} });
    const runtime = async (submitTx: (tx: string, n: number) => Promise<string>, wallet = false) => {
      let n = 0;
      const calls = () => n;
      const submitter = { submitTx: (tx: string) => submitTx(tx, n++), ...(wallet ? { getChangeAddress: async () => wallets.alice.address } : {}) };
      const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em, submitter });
      const waits: string[] = [];
      const resendErrors: string[] = [];
      const logs: string[] = [];
      const conn: Connection = {
        ...base,
        builder,
        // As waitForTx does: resend the same bytes while the transaction is not visible, and keep a resend's error for a timeout.
        waitFor: async (txHash, resubmit) => {
          waits.push(txHash);
          for (let i = 0; i < 2; i++) {
            await resubmit?.().catch((e: unknown) => void resendErrors.push(e instanceof Error ? e.message : String(e)));
            if ((await em.fetchUTxOs(txHash)).length > 0) return;
          }
          throw new Error(`tx ${txHash} was not confirmed in time`);
        },
        log: (m) => void logs.push(m),
      };
      return { rt: await runtimeOn(conn, record), calls, waits, resendErrors, logs };
    };
    const tusd = () => em.utxos({ address: wallets.alice.address }).reduce((s, u) => s + quantityOf(u, record.tusdUnit), 0n);
    return { em, runtime, tusd };
  }

  it("a ledger or script rejection (400), a wrong or missing key, a rate limit or a body too large, also when named with no status: an error at once, nothing waited for", async () => {
    const { runtime, tusd } = await deployed();
    const cases: [string, unknown, RegExp][] = [
      ["a ledger rejection", answered(400, { status_code: 400, error: "Bad Request", message: "ShelleyTxValidationError ... (ValueNotConservedUTxO ...)" }), /ValueNotConservedUTxO/],
      ["a script failure", answered(400, { status_code: 400, error: "Bad Request", message: "... ScriptFailures (PlutusFailure ...)" }), /ScriptFailures/],
      ["a wrong key", answered(403, { status_code: 403, error: "Forbidden", message: "Invalid project token." }), /refused [0-9a-f]{64} \(HTTP 403\); it was not submitted[\s\S]*Invalid project token/],
      ["no key", answered(401, "Unauthorized"), /\(HTTP 401\); it was not submitted/],
      ["a rate limit", answered(429, { status_code: 429, error: "Project Over Limit", message: "Usage is over limit." }), /\(HTTP 429\); it was not submitted/],
      ["a body too large", answered(413, "Payload Too Large"), /\(HTTP 413\); it was not submitted/],
      // Mesh reads a reason but no status from these: a provider's own error of a kind, and a gRPC code (UTxO RPC).
      ["a wrong key, named with no status", new ProviderError("Invalid project token.", { kind: "unauthorized" }), /^The provider refused [0-9a-f]{64}; it was not submitted\.\n {2}provider: Invalid project token\.$/],
      ["a rate limit, named with no status", Object.assign(new Error("[resource_exhausted] quota exceeded"), { name: "ConnectError", code: 8 }), /^The provider refused [0-9a-f]{64}; it was not submitted\.\n {2}provider: \[resource_exhausted\] quota exceeded$/],
    ];
    const before = await tusd();
    for (const [what, error, says] of cases) {
      const { rt, calls, waits, logs } = await runtime(async () => {
        throw error;
      });
      await expect(rt.send("alice", faucetParts(rt.ctx, { amount: 1_000_000n })), what).rejects.toThrow(says);
      expect([what, calls(), waits, logs]).toEqual([what, 1, [], []]);
    }
    expect(await tusd()).toBe(before);
  }, 60_000);

  it("no answer, a timeout, a 425, a server error, an error that says nothing or a refusal Mesh says proves nothing: the hash is waited for and the same bytes resent", async () => {
    const { em, runtime, tusd } = await deployed();
    const cases: [string, unknown, boolean?][] = [
      ["no answer", unanswered("ECONNRESET", "socket hang up")],
      ["a timeout", unanswered("ECONNABORTED", "timeout of 30000ms exceeded")],
      ["a request timeout (408)", answered(408, "Request Timeout")],
      ["too early (425)", answered(425, "Too Early")],
      ["a server error", answered(500, { status_code: 500, error: "Internal Server Error" })],
      ["a gateway that did not answer", answered(502, "Bad Gateway")],
      ["an error that says nothing", new Error("boom")],
      // A wallet's ledger refusal is SUBMIT_FAILED with the reason "refused", which Mesh says
      // proves nothing: the wallet may have sent the transaction on.
      ["a wallet's ledger refusal, with no status", new ProviderError("ValueNotConservedUTxO", { kind: "rejected" }), true],
      ["a wallet's ledger refusal, with HTTP 400", answered(400, { status_code: 400, error: "Bad Request", message: "ValueNotConservedUTxO" }), true],
    ];
    for (const [what, error, wallet] of cases) {
      const sent: string[] = [];
      const { rt, waits, resendErrors, logs } = await runtime(async (tx, n) => {
        if (n === 0) throw error;
        const hash = await em.submitTx(tx);
        sent.push(hash);
        return hash;
      }, wallet);
      const before = await tusd();
      const built = await rt.send("alice", faucetParts(rt.ctx, { amount: 1_000_000n }));
      expect([what, waits, sent, resendErrors]).toEqual([what, [built.txHash], [built.txHash], []]);
      expect(logs.at(-1)).toContain(`submit of ${built.txHash} has an unknown outcome`);
      expect(await tusd()).toBe(before + 1_000_000n);
    }
  }, 60_000);

  it("a submit that landed but whose answer was lost: the resend Yaci refuses as already included does not turn into a failure", async () => {
    const { em, runtime, tusd } = await deployed();
    const { rt, calls, waits, resendErrors } = await runtime(async (tx, n) => {
      if (n === 0) {
        await em.submitTx(tx);
        throw unanswered("ECONNRESET", "socket hang up");
      }
      throw answered(400, "All inputs are spent. Transaction has probably already been included");
    });
    const before = await tusd();
    const built = await rt.send("alice", faucetParts(rt.ctx, { amount: 1_000_000n }));
    expect(calls()).toBe(2);
    expect(waits).toEqual([built.txHash]);
    expect(resendErrors).toEqual([]);
    expect(await tusd()).toBe(before + 1_000_000n);
  }, 60_000);
});
