import { describe, expect, it } from "vitest";
import { resolveDataMode } from "./data/mode";
import { faucetMax, hashRows, parseDeployment } from "./deployments";

const h28 = (c: string) => c.repeat(56);
const h32 = (c: string) => c.repeat(64);

const RECORD = {
  network: "preprod",
  networkId: 0,
  params: {
    admin: { keys: [h28("a")], threshold: 1 },
    guardian: { keys: [h28("b")], threshold: 1 },
    scSeed: { txHash: h32("5"), outputIndex: 0 },
    smSeed: { txHash: h32("5"), outputIndex: 1 },
    scApplyDelay: 0,
    smApplyDelay: 0,
    committeeNonce: "00",
    bounds: { floorChallenge: 1, floorClaim: 1, floorWindow: 1 },
    tusdMaxPerTx: "10000000000",
  },
  hashes: { outcome: h28("1"), pool: h28("2"), sm: h28("3"), testUsd: h28("4"), gNs: h28("6") },
  addresses: { outcome: "addr_test1o", pool: "addr_test1p", sm: "addr_test1s" },
  rewardAddresses: {},
  policyIds: {},
  settingsNfts: { sm: h28("3") + "73657474696e6773" },
  tusdUnit: h28("4") + "74555344",
  refs: { pool: { txHash: h32("9"), outputIndex: 1 } },
  txs: {},
};

describe("deployment record", () => {
  it("accepts a record with the fields the app reads", () => {
    expect(parseDeployment(RECORD, 0)).not.toBeNull();
  });

  it("rejects placeholders, other networks and incomplete records", () => {
    expect(parseDeployment({}, 0)).toBeNull();
    expect(parseDeployment(null, 0)).toBeNull();
    expect(parseDeployment(RECORD, 1)).toBeNull();
    expect(parseDeployment({ ...RECORD, hashes: { ...RECORD.hashes, pool: "" } }, 0)).toBeNull();
    expect(parseDeployment({ ...RECORD, tusdUnit: undefined }, 0)).toBeNull();
    expect(parseDeployment({ ...RECORD, refs: { pool: { txHash: "zz", outputIndex: 0 } } }, 0)).toBeNull();
  });

  it("lists hashes, settings NFTs, tUSD and reference scripts for display", () => {
    const rows = hashRows(parseDeployment(RECORD, 0));
    expect(rows.find((r) => r.key === "pool")?.group).toBe("Validators");
    expect(rows.find((r) => r.key === "gNs")?.group).toBe("Native scripts");
    expect(rows.find((r) => r.key === "ref.pool")?.value).toBe(`${h32("9")}#1`);
    expect(hashRows(null)).toEqual([]);
    expect(faucetMax(parseDeployment(RECORD, 0))).toBe(10_000_000_000n);
    expect(faucetMax(null)).toBe(1_000_000_000n);
  });
});

describe("data mode", () => {
  it("reads the chain when deployed unless VITE_DATA says otherwise", () => {
    expect(resolveDataMode(undefined, true)).toBe("chain");
    expect(resolveDataMode(undefined, false)).toBe("mock");
    expect(resolveDataMode("", true)).toBe("chain");
    expect(resolveDataMode("mock", true)).toBe("mock");
    expect(resolveDataMode("chain", false)).toBe("chain");
    expect(resolveDataMode(" Chain ", false)).toBe("chain");
  });
});
