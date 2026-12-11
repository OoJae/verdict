// ChainClient readers over an in-memory provider: UTxOs carry datums encoded
// by the SDK's codecs, as the chain would serve them.

import { serializeData, type UTxO } from "@meshsdk/core";
import {
  blueprintCode,
  canonical,
  type DeploymentRecord,
  marketDatumToData,
  marketSettingsDatumToData,
  noName,
  poolDatumToData,
  type MarketConfig,
  type MarketDatum,
  verdictScripts,
  yesName,
} from "verdict-off-chain";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { VerdictError } from "../client";
import { ChainClient, type ChainProvider } from "./ChainClient";
import { questionIndex, sha256Hex } from "./questions";
import { scriptsFor } from "./scripts";

const h28 = (c: string) => c.repeat(56);
const h32 = (c: string) => c.repeat(64);
const cbor = (d: Parameters<typeof serializeData>[0]) => serializeData(d, "Mesh");

const OUTCOME = h28("1");
const POOL = h28("2");
const SM = h28("3");
const TUSD = h28("4") + "74555344";
const ADDR = { outcome: "addr_test1_outcome", pool: "addr_test1_pool", sm: "addr_test1_sm" };
const ME = "addr_test1_me";
const QUESTION = "Will ADA close above 1 USD on Dec 31?";

const RECORD: DeploymentRecord = {
  network: "preprod",
  networkId: 0,
  params: {
    admin: { keys: [h28("a")], threshold: 1 },
    guardian: { keys: [h28("b"), h28("c"), h28("d")], threshold: 2 },
    scSeed: { txHash: h32("5"), outputIndex: 0 },
    smSeed: { txHash: h32("5"), outputIndex: 1 },
    scApplyDelay: 300_000,
    smApplyDelay: 300_000,
    committeeNonce: "00",
    bounds: { floorChallenge: 300_000, floorClaim: 900_000, floorWindow: 300_000 },
    tusdMaxPerTx: "10000000000",
  },
  hashes: { outcome: OUTCOME, pool: POOL, sm: SM, testUsd: h28("4"), gNs: h28("6") },
  addresses: ADDR,
  rewardAddresses: {},
  policyIds: { outcome: OUTCOME, pool: POOL, testUsd: h28("4"), sc: h28("7"), sm: SM },
  settingsNfts: { sc: h28("7") + "73657474696e6773", sm: SM + "73657474696e6773" },
  tusdUnit: TUSD,
  refs: {},
  txs: {},
};

const CONFIG: MarketConfig = {
  paused: false,
  feeAddress: { payment: { kind: "key", hash: h28("8") }, stake: null },
  guardian: { kind: "script", hash: h28("6") },
  allowedCollateral: [{ policy: h28("4"), name: "74555344" }],
  minUnit: 1_000_000n,
  creationFeeLovelace: 2_000_000n,
  mintFeeBps: 50,
  creatorShareBps: 3000,
  challengeWindow: 900_000,
  minTradingWindow: 300_000,
  minResolutionWindow: 300_000,
  minClaimWindow: 900_000,
};

async function marketDatum(id: string): Promise<MarketDatum> {
  return {
    marketId: id,
    questionHash: await sha256Hex(QUESTION),
    collateral: { policy: h28("4"), name: "74555344" },
    unit: 1_000_000n,
    cutoff: 1_800_000_000_000,
    resolveAfter: 1_800_000_000_000,
    resolutionTimeout: 1_800_000_600_000,
    challengeWindow: 900_000,
    claimDeadline: 1_800_002_000_000,
    resolver: { kind: "single", credential: { kind: "key", hash: h28("9") } },
    guardian: { kind: "script", hash: h28("6") },
    mintFeeBps: 50,
    creatorShareBps: 3000,
    feeAddress: CONFIG.feeAddress,
    creator: { payment: { kind: "key", hash: h28("e") }, stake: null },
    status: { kind: "Open" },
  };
}

let ix = 0;
function utxo(address: string, amount: Record<string, bigint>, datum?: string): UTxO {
  return {
    input: { txHash: h32("d"), outputIndex: ix++ },
    output: {
      address,
      amount: Object.entries(amount).map(([unit, q]) => ({ unit, quantity: q.toString() })),
      ...(datum ? { plutusData: datum } : {}),
    },
  };
}

async function world() {
  const idA = h32("a");
  const idB = h32("b");
  const mdA = await marketDatum(idA);
  const mdB = { ...(await marketDatum(idB)), questionHash: h32("0"), cutoff: 1_700_000_000_000 };
  const poolA = cbor(poolDatumToData(canonical(mdA)));
  const utxos: UTxO[] = [
    // Markets: authentic (one beacon named after the id) and one look-alike without a beacon.
    utxo(ADDR.outcome, { lovelace: 3_000_000n, [OUTCOME + idA]: 1n }, cbor(marketDatumToData(mdA))),
    utxo(ADDR.outcome, { lovelace: 3_000_000n, [OUTCOME + idB]: 1n }, cbor(marketDatumToData(mdB))),
    utxo(ADDR.outcome, { lovelace: 3_000_000n }, cbor(marketDatumToData({ ...mdA, marketId: h32("c") }))),
    // Pools of A: two canonical, one carrying an extra token (not canonical).
    utxo(ADDR.pool, { lovelace: 2_000_000n, [TUSD]: 7_000_000n }, poolA),
    utxo(ADDR.pool, { lovelace: 2_000_000n, [TUSD]: 3_000_000n }, poolA),
    utxo(ADDR.pool, { lovelace: 2_000_000n, [TUSD]: 9_000_000n, [h28("f") + "00"]: 1n }, poolA),
    // S_M settings.
    utxo(
      ADDR.sm,
      { lovelace: 5_000_000n, [RECORD.settingsNfts.sm]: 1n },
      cbor(marketSettingsDatumToData({ current: CONFIG, next: null, nextApply: null })),
    ),
    // The holder.
    utxo(ME, { lovelace: 20_000_000n, [TUSD]: 4_000_000n, [POOL + yesName(idA)]: 5n, [POOL + noName(idA)]: 2n }),
    utxo(ME, { lovelace: 1_000_000n, [POOL + noName(idB)]: 1n }),
  ];
  const provider = {
    async fetchAddressUTxOs(address: string, asset?: string) {
      return utxos.filter(
        (u) => u.output.address === address && (asset === undefined || u.output.amount.some((a) => a.unit === asset)),
      );
    },
    async get(url: string) {
      if (url.startsWith(`assets/policy/${POOL}`)) {
        return [
          { asset: POOL + yesName(idA), quantity: "12" },
          { asset: POOL + noName(idA), quantity: "10" },
        ];
      }
      throw new Error(`unexpected GET ${url}`);
    },
    async submitTx(): Promise<string> {
      throw new Error("not in this test");
    },
  } as unknown as ChainProvider;
  const client = new ChainClient({
    provider,
    network: "preprod",
    deployment: RECORD,
    questions: () => questionIndex([QUESTION]),
  });
  return { client, idA, idB };
}

const hasBlueprint = (() => {
  try {
    return blueprintCode("pool.pool").length > 0;
  } catch {
    return false;
  }
})();

beforeAll(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
});

describe("ChainClient readers", () => {
  it.skipIf(!hasBlueprint)("rebuilds the scripts from the blueprint when it compiles to the record's hashes", () => {
    const s = verdictScripts({
      ...RECORD.params,
      networkId: 0,
      tusdMaxPerTx: BigInt(RECORD.params.tusdMaxPerTx),
    });
    const rec: DeploymentRecord = {
      ...RECORD,
      hashes: { outcome: s.outcome.hash, pool: s.pool.hash, sm: s.sm.hash, testUsd: s.testUsd.hash },
      addresses: { outcome: s.outcome.address, pool: s.pool.address, sm: s.sm.address },
      settingsNfts: { sc: s.sc.nftUnit, sm: s.sm.nftUnit },
      tusdUnit: s.testUsd.unit,
    };
    const r = scriptsFor(rec);
    expect(r.source).toBe("blueprint");
    expect(r.scripts.pool.script.code.length).toBeGreaterThan(0);
  });

  it("uses the record's hashes when the bundled blueprint does not compile to them", () => {
    const r = scriptsFor(RECORD);
    expect(r.source).toBe("record");
    expect(r.scripts.pool.hash).toBe(POOL);
    expect(r.scripts.outcome.address).toBe(ADDR.outcome);
    expect(r.scripts.sm.nftUnit).toBe(RECORD.settingsNfts.sm);
    expect(r.scripts.testUsd.unit).toBe(TUSD);
  });

  it("lists authentic markets with their canonical pools, supply, question and labels", async () => {
    const { client, idA, idB } = await world();
    const ms = await client.listMarkets();
    expect(ms.map((m) => m.datum.marketId)).toEqual([idA, idB]); // latest cutoff first; look-alike dropped
    const a = ms[0]!;
    expect(a.pools.map((p) => p.collateral)).toEqual([7_000_000n, 3_000_000n]);
    expect(a.pools[0]!.datum.creator).toMatch(/^addr_test1v/);
    expect(a.supply).toEqual({ yes: 12n, no: 10n });
    expect(a.question?.title).toBe(QUESTION);
    expect(a.questionVerified).toBe(true);
    expect(a.labels.guardian).toBe("2-of-3 guardian multisig");
    expect(a.beaconRef).not.toBeNull();
    const b = ms[1]!;
    expect(b.question).toBeNull();
    expect(b.questionVerified).toBe(false);
    expect(b.pools).toEqual([]);
    expect(b.supply).toEqual({ yes: 0n, no: 0n });
  });

  it("gets one market, and null for an unknown or malformed id", async () => {
    const { client, idA } = await world();
    expect((await client.getMarket(idA))?.pools).toHaveLength(2);
    expect(await client.getMarket(h32("9"))).toBeNull();
    expect(await client.getMarket("not-an-id")).toBeNull();
  });

  it("reads positions and balances of an address", async () => {
    const { client, idA, idB } = await world();
    expect(await client.positionsOf(ME)).toEqual([
      { marketId: idA, yes: 5n, no: 2n },
      { marketId: idB, yes: 0n, no: 1n },
    ]);
    expect(await client.balancesOf(ME)).toEqual({ lovelace: 21_000_000n, collateral: 4_000_000n });
  });

  it("reads the governed configuration", async () => {
    const { client } = await world();
    const cfg = await client.readConfig();
    expect(cfg.current.paused).toBe(false);
    expect(cfg.current.guardian).toEqual({ type: "Script", hash: h28("6") });
    expect(cfg.next).toBeNull();
  });

  it("explains that nothing is deployed instead of reading", async () => {
    const c = new ChainClient({ provider: {} as ChainProvider, network: "preprod", deployment: null });
    await expect(c.listMarkets()).rejects.toBeInstanceOf(VerdictError);
    await expect(c.readConfig()).rejects.toThrow(/not deployed on preprod/);
  });

  it("refuses actions without a wallet", async () => {
    const { client, idA } = await world();
    await expect(client.mint({ address: ME, wallet: null }, { marketId: idA, sets: 1n })).rejects.toThrow(
      /Connect a wallet/,
    );
  });
});
