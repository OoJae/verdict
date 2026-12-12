// The node-side deploy path (role wallets from one mnemonic, MeshWallet payer
// and signers, record round trip) on the TxEmulator, plus the network guard and
// the provider precedence. No network access.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ready } from "@cardano-sdk/crypto";
import { MeshWallet, TxBuilder } from "@meshsdk/core";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { describe, expect, it } from "vitest";

import {
  checkTarget,
  type Connection,
  deployOn,
  loadRecord,
  roleWallets,
  runtimeOn,
  saveRecord,
} from "./deploy-node.js";
import type { ChainProvider } from "./node.js";
import { describeProvider, providerFromEnv } from "./node.js";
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
    // The first submit after `lose` is set is lost on the way: no answer, nothing sent.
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
