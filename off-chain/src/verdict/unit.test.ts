// Pure unit tests: codecs round-trip, constructor indices, token names, the
// phase arithmetic, compose(), and script instantiation from the blueprint.

import { mConStr0, serializeData, type TxPart, validity } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  accountRedeemerToData,
  decodeAccountRedeemer,
  decodeConfigBounds,
  decodeMarketConfig,
  decodeMarketDatum,
  decodeMarketSettingsDatum,
  decodeOutcomeMint,
  decodeOutcomeSpend,
  decodePlutusAddress,
  decodePoolDatum,
  decodeTag,
  configBoundsToData,
  marketConfigToData,
  marketDatumToData,
  marketSettingsDatumToData,
  outcomeMintToData,
  outcomeSpendToData,
  plutusAddressFromBech32,
  plutusAddressToBech32,
  plutusAddressToData,
  poolDatumToData,
  tagToData,
} from "./codec.js";
import { type Action, compose } from "./parts.js";
import {
  canonical,
  effective,
  fee,
  isCanonicalPool,
  payoutOf,
  phaseOf,
  type PoolUtxo,
  sweepSplit,
} from "./readers.js";
import { blueprintHash, noName, verdictScripts, yesName } from "./scripts.js";
import type { MarketConfig, MarketDatum, Status } from "./types.js";

const h28 = (c: string) => c.repeat(56);
const h32 = (c: string) => c.repeat(64);
const cbor = (d: Parameters<typeof serializeData>[0]) => serializeData(d, "Mesh");

const MD: MarketDatum = {
  marketId: h32("a"),
  questionHash: h32("b"),
  collateral: { policy: h28("c"), name: "74555344" },
  unit: 2_000_000n,
  cutoff: 1_800_000_000_000,
  resolveAfter: 1_800_000_000_000,
  resolutionTimeout: 1_800_000_600_000,
  challengeWindow: 60_000,
  claimDeadline: 1_800_001_000_000,
  resolver: { kind: "perOutcome", yes: { kind: "key", hash: h28("1") }, no: { kind: "script", hash: h28("2") }, void: { kind: "key", hash: h28("3") } },
  guardian: { kind: "script", hash: h28("4") },
  mintFeeBps: 50,
  creatorShareBps: 3000,
  feeAddress: { payment: { kind: "key", hash: h28("5") }, stake: { kind: "script", hash: h28("6") } },
  creator: { payment: { kind: "key", hash: h28("7") }, stake: null },
  status: { kind: "Disputed", proposed: "No", decideBy: 1_800_000_700_000 },
};

const CFG: MarketConfig = {
  paused: true,
  feeAddress: { payment: { kind: "key", hash: h28("5") }, stake: null },
  guardian: { kind: "script", hash: h28("4") },
  allowedCollateral: [{ policy: h28("c"), name: "74555344" }, { policy: h28("d"), name: "" }],
  minUnit: 1_000_000n,
  creationFeeLovelace: 2_000_000n,
  mintFeeBps: 50,
  creatorShareBps: 3000,
  challengeWindow: 900_000,
  minTradingWindow: 300_000,
  minResolutionWindow: 300_000,
  minClaimWindow: 900_000,
};

describe("codec", () => {
  const statuses: Status[] = [
    { kind: "Open" },
    { kind: "Proposed", outcome: "Yes", finalizeAfter: 5 },
    { kind: "Disputed", proposed: "Void", decideBy: 6 },
    { kind: "Decided", outcome: "No" },
  ];

  it.each(statuses)("round-trips a MarketDatum with status %o", (status) => {
    const md = { ...MD, status };
    expect(decodeMarketDatum(cbor(marketDatumToData(md)))).toEqual(md);
  });

  it("round-trips PoolDatum, MarketConfig, bounds and the Settings datum", () => {
    const pd = canonical(MD);
    expect(decodePoolDatum(cbor(poolDatumToData(pd)))).toEqual(pd);
    expect(decodeMarketConfig(cbor(marketConfigToData(CFG)))).toEqual(CFG);
    const b = { floorChallenge: 1, floorClaim: 2, floorWindow: 3 };
    expect(decodeConfigBounds(cbor(configBoundsToData(b)))).toEqual(b);
    const sd = { current: CFG, next: { ...CFG, paused: false }, nextApply: 99 };
    expect(decodeMarketSettingsDatum(cbor(marketSettingsDatumToData(sd)))).toEqual(sd);
    const none = { current: CFG, next: null, nextApply: null };
    expect(decodeMarketSettingsDatum(cbor(marketSettingsDatumToData(none)))).toEqual(none);
  });

  it("round-trips tags and redeemers", () => {
    for (const t of [
      { kind: "CreationFee", marketId: h32("a") },
      { kind: "SweepTag", marketId: h32("a"), role: "Protocol" },
      { kind: "SweepTag", marketId: h32("a"), role: "Creator" },
    ] as const) {
      expect(decodeTag(cbor(tagToData(t)))).toEqual(t);
    }
    const cm = { kind: "CreateMarket", seed: { txHash: h32("e"), outputIndex: 3 }, outIx: 1 } as const;
    expect(decodeOutcomeMint(cbor(outcomeMintToData(cm)))).toEqual(cm);
    expect(decodeOutcomeMint(cbor(outcomeMintToData({ kind: "RetireBeacon" })))).toEqual({ kind: "RetireBeacon" });
    for (const r of [
      { kind: "ProposeResolution", outcome: "Void", outIx: 2 },
      { kind: "Veto", outIx: 0 },
      { kind: "Arbitrate", outcome: "Yes", outIx: 4 },
      { kind: "Retire" },
    ] as const) {
      expect(decodeOutcomeSpend(cbor(outcomeSpendToData(r)))).toEqual(r);
    }
    expect(decodeAccountRedeemer(cbor(accountRedeemerToData({ markets: [h32("a")] })))).toEqual({ markets: [h32("a")] });
  });

  it("uses the Aiken constructor indices", () => {
    // Outcome: Yes 0, No 1, VoidOutcome 2; Status: Open 0 .. Decided 3 (d87a = 121 + 1, etc.).
    expect(cbor(outcomeSpendToData({ kind: "Retire" }))).toBe("d87c80");
    expect(cbor(outcomeSpendToData({ kind: "Veto", outIx: 0 }))).toBe("d87a9f00ff");
    expect(cbor(tagToData({ kind: "SweepTag", marketId: "ab", role: "Creator" }))).toBe("d87a9f41abd87a80ff");
    // Address: Some(Inline(Script h)) stake.
    expect(cbor(plutusAddressToData(MD.feeAddress))).toBe(
      cbor(mConStr0([mConStr0([h28("5")]), mConStr0([mConStr0([{ alternative: 1, fields: [h28("6")] }])])])),
    );
  });

  it("converts addresses between bech32 and Plutus form", () => {
    for (const a of [MD.feeAddress, MD.creator]) {
      const b = plutusAddressToBech32(a, 0);
      expect(plutusAddressFromBech32(b)).toEqual(a);
      expect(decodePlutusAddress(cbor(plutusAddressToData(a)))).toEqual(a);
    }
  });

  it("rejects malformed data", () => {
    expect(() => decodeMarketDatum(cbor(mConStr0([1, 2])))).toThrow(/Malformed/);
    expect(() => decodeTag(cbor(mConStr0([])))).toThrow(/Malformed/);
  });
});

describe("token names", () => {
  it("prepend the side byte to the first 31 bytes of the market id", () => {
    const m = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    expect(yesName(m)).toBe("01" + m.slice(0, 62));
    expect(noName(m)).toBe("00" + m.slice(0, 62));
    expect(yesName(m)).toHaveLength(64);
  });
});

describe("phase arithmetic (mirrors phase.ak)", () => {
  it("effective: status first, then the lower bound", () => {
    expect(effective({ kind: "Open" }, 100, null)).toEqual({ kind: "Pending" });
    expect(effective({ kind: "Open" }, 100, 100)).toEqual({ kind: "Pending" });
    expect(effective({ kind: "Open" }, 100, 101)).toEqual({ kind: "TimedOut" });
    const p: Status = { kind: "Proposed", outcome: "No", finalizeAfter: 50 };
    expect(effective(p, 10, 49)).toEqual({ kind: "Pending" });
    expect(effective(p, 10, 50)).toEqual({ kind: "Final", outcome: "No" });
    const d: Status = { kind: "Disputed", proposed: "Yes", decideBy: 70 };
    expect(effective(d, 10, 70)).toEqual({ kind: "Final", outcome: "Void" });
    expect(effective({ kind: "Decided", outcome: "Yes" }, 10, null)).toEqual({ kind: "Final", outcome: "Yes" });
  });

  it("fee rounds up; payouts match the case table", () => {
    expect(fee(1n, 1_000_000n, 50)).toBe(5_000n);
    expect(fee(1n, 3n, 1)).toBe(1n);
    expect(fee(0n, 3n, 50)).toBe(0n);
    const u = 10n;
    expect(payoutOf({ kind: "Pending" }, u, 3n, 3n)).toBe(30n);
    expect(payoutOf({ kind: "Pending" }, u, 3n, 2n)).toBeNull();
    expect(payoutOf({ kind: "Final", outcome: "Yes" }, u, 3n, 2n)).toBe(30n);
    expect(payoutOf({ kind: "Final", outcome: "No" }, u, 3n, 2n)).toBe(20n);
    expect(payoutOf({ kind: "Final", outcome: "Void" }, u, 3n, 0n)).toBe(15n);
    expect(payoutOf({ kind: "TimedOut" }, u, 1n, 0n)).toBe(5n);
    expect(sweepSplit(101n, 3000)).toEqual({ protocol: 71n, creator: 30n });
  });

  it("phaseOf follows §C.1", () => {
    expect(phaseOf({ ...MD, status: { kind: "Open" } }, MD.cutoff)).toBe("Trading");
    expect(phaseOf({ ...MD, status: { kind: "Open" } }, MD.cutoff + 1)).toBe("Closed");
    expect(phaseOf({ ...MD, status: { kind: "Open" } }, MD.resolutionTimeout + 1)).toBe("TimedOut");
    expect(phaseOf(MD, 1_800_000_650_000)).toBe("Dispute");
    expect(phaseOf(MD, 1_800_000_700_000)).toBe("Final");
    expect(phaseOf(MD, MD.claimDeadline + 1)).toBe("Expired");
  });
});

describe("compose", () => {
  const a: Action = { parts: [validity({ from: 10, until: 500 })], window: { from: 20 } };
  const b: Action = { parts: [], window: { from: 5, until: 300 } };

  it("emits exactly one validity part with the latest from and earliest until", () => {
    const parts = compose(a, b);
    const v = parts.filter((p: TxPart) => p.kind === "validity");
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ from: 20, until: 300 });
    expect(compose({ parts: [], window: {} })).toHaveLength(0);
  });

  it("refuses to narrow a fixed upper bound or to build an empty window", () => {
    expect(() => compose({ parts: [], window: { until: 400, fixedUntil: true } }, b)).toThrow(/fixed upper bound/);
    expect(() => compose({ parts: [], window: { from: 400 } }, b)).toThrow(/empty validity window/);
  });
});

describe("scripts", () => {
  const params = {
    networkId: 0 as const,
    admin: { keys: [h28("1"), h28("2"), h28("3")], threshold: 2 },
    guardian: { keys: [h28("4"), h28("5"), h28("6")], threshold: 2 },
    scSeed: { txHash: h32("0"), outputIndex: 0 },
    scApplyDelay: 20_000,
    committeeNonce: "00",
    smSeed: { txHash: h32("0"), outputIndex: 1 },
    smApplyDelay: 20_000,
    bounds: { floorChallenge: 10_000, floorClaim: 30_000, floorWindow: 10_000 },
    tusdMaxPerTx: 1_000_000_000n,
  };

  it("instantiates every script in hash order, deterministically", () => {
    const s = verdictScripts(params);
    expect(verdictScripts(params).pool.hash).toBe(s.pool.hash);
    for (const h of [s.aNs.hash, s.gNs.hash, s.sc.hash, s.committee.hash, s.sm.hash, s.outcome.hash, s.pool.hash, s.testUsd.hash]) {
      expect(h).toMatch(/^[0-9a-f]{56}$/);
    }
    // The unparameterised reference_vault keeps the blueprint's hash.
    expect(s.referenceVault.hash).toBe(blueprintHash("reference_vault.reference_vault"));
    // A different S_M seed changes S_M, outcome and pool, not S_C or the committee.
    const t = verdictScripts({ ...params, smSeed: { txHash: h32("0"), outputIndex: 2 } });
    expect(t.committee.hash).toBe(s.committee.hash);
    expect(t.sm.hash).not.toBe(s.sm.hash);
    expect(t.pool.hash).not.toBe(s.pool.hash);
    expect(s.pool.address.startsWith("addr_test")).toBe(true);
    expect(s.pool.rewardAddress.startsWith("stake_test")).toBe(true);
  });

  it("isCanonicalPool requires the exact address, datum and value shape", () => {
    const s = verdictScripts(params);
    const md = { ...MD, collateral: { policy: s.testUsd.hash, name: "74555344" } };
    const mk = (over: Partial<PoolUtxo["utxo"]["output"]>, datum = canonical(md)): PoolUtxo => ({
      utxo: {
        input: { txHash: h32("9"), outputIndex: 0 },
        output: {
          address: s.pool.address,
          amount: [{ unit: "lovelace", quantity: "2000000" }, { unit: s.testUsd.unit, quantity: "5" }],
          ...over,
        },
      },
      datum,
      collateral: 5n,
      lovelace: 2_000_000n,
    });
    expect(isCanonicalPool(mk({}), md, s)).toBe(true);
    expect(isCanonicalPool(mk({}, { ...canonical(md), creatorShareBps: 1 }), md, s)).toBe(false);
    expect(isCanonicalPool(mk({ scriptRef: "00" }), md, s)).toBe(false);
    expect(isCanonicalPool(mk({ amount: [{ unit: "lovelace", quantity: "2000000" }, { unit: h28("9") + "00", quantity: "1" }] }), md, s)).toBe(false);
  });
});
