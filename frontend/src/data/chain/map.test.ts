import { serializeData } from "@meshsdk/core";
import {
  decodeMarketDatum,
  decodeMarketSettingsDatum,
  decodePoolDatum,
  marketDatumToData,
  marketSettingsDatumToData,
  phaseOf as sdkPhaseOf,
  poolDatumToData,
  type MarketConfig as SdkMarketConfig,
  type MarketDatum as SdkMarketDatum,
  type Status as SdkStatus,
} from "verdict-off-chain";
import { describe, expect, it } from "vitest";
import { phaseOf } from "../phase";
import { credentialOf, marketDatumOf, poolDatumOf, protocolConfigOf, resolverOf, statusOf } from "./map";

const h28 = (c: string) => c.repeat(56);
const h32 = (c: string) => c.repeat(64);
const cbor = (d: Parameters<typeof serializeData>[0]) => serializeData(d, "Mesh");

const T0 = 1_800_000_000_000;

const MD: SdkMarketDatum = {
  marketId: h32("a"),
  questionHash: h32("b"),
  collateral: { policy: h28("c"), name: "74555344" },
  unit: 2_000_000n,
  cutoff: T0,
  resolveAfter: T0,
  resolutionTimeout: T0 + 600_000,
  challengeWindow: 60_000,
  claimDeadline: T0 + 1_000_000,
  resolver: {
    kind: "perOutcome",
    yes: { kind: "key", hash: h28("1") },
    no: { kind: "script", hash: h28("2") },
    void: { kind: "key", hash: h28("3") },
  },
  guardian: { kind: "script", hash: h28("4") },
  mintFeeBps: 50,
  creatorShareBps: 3000,
  feeAddress: { payment: { kind: "key", hash: h28("5") }, stake: { kind: "script", hash: h28("6") } },
  creator: { payment: { kind: "key", hash: h28("7") }, stake: null },
  status: { kind: "Open" },
};

const CFG: SdkMarketConfig = {
  paused: true,
  feeAddress: { payment: { kind: "key", hash: h28("5") }, stake: null },
  guardian: { kind: "script", hash: h28("4") },
  allowedCollateral: [{ policy: h28("c"), name: "74555344" }],
  minUnit: 1_000_000n,
  creationFeeLovelace: 2_000_000n,
  mintFeeBps: 50,
  creatorShareBps: 3000,
  challengeWindow: 900_000,
  minTradingWindow: 300_000,
  minResolutionWindow: 300_000,
  minClaimWindow: 900_000,
};

/** Encode with the SDK, decode from CBOR as a reader would, then map to the UI type. */
const roundTrip = (md: SdkMarketDatum) => marketDatumOf(decodeMarketDatum(cbor(marketDatumToData(md))), 0);

const STATUSES: SdkStatus[] = [
  { kind: "Open" },
  { kind: "Proposed", outcome: "Yes", finalizeAfter: T0 + 700_000 },
  { kind: "Disputed", proposed: "No", decideBy: T0 + 800_000 },
  { kind: "Decided", outcome: "Void" },
];

describe("datum mapping (SDK -> UI)", () => {
  it("maps every MarketDatum field from its on-chain CBOR", () => {
    const d = roundTrip(MD);
    expect(d.marketId).toBe(MD.marketId);
    expect(d.questionHash).toBe(MD.questionHash);
    expect(d.collateral).toEqual(MD.collateral);
    expect(d.unit).toBe(2_000_000n);
    expect([d.cutoff, d.resolveAfter, d.resolutionTimeout, d.claimDeadline]).toEqual([
      MD.cutoff,
      MD.resolveAfter,
      MD.resolutionTimeout,
      MD.claimDeadline,
    ]);
    expect(d.challengeWindow).toBe(60_000);
    expect(d.mintFeeBps).toBe(50);
    expect(d.creatorShareBps).toBe(3000);
    expect(d.guardian).toEqual({ type: "Script", hash: h28("4") });
    expect(d.resolver).toEqual({
      type: "PerOutcome",
      yes: { type: "VerificationKey", hash: h28("1") },
      no: { type: "Script", hash: h28("2") },
      void: { type: "VerificationKey", hash: h28("3") },
    });
    expect(d.status).toEqual({ type: "Open" });
  });

  it("writes datum addresses as testnet bech32 with their stake part", () => {
    const d = roundTrip(MD);
    expect(d.creator).toMatch(/^addr_test1v/); // key payment, no stake: enterprise address
    expect(d.feeAddress).toMatch(/^addr_test1/);
    expect(d.feeAddress.length).toBeGreaterThan(d.creator.length); // base address carries the stake script
    expect(marketDatumOf(MD, 1).creator).toMatch(/^addr1v/);
  });

  it("maps a single resolver and every status", () => {
    expect(resolverOf({ kind: "single", credential: { kind: "key", hash: h28("9") } })).toEqual({
      type: "Single",
      credential: { type: "VerificationKey", hash: h28("9") },
    });
    expect(STATUSES.map((s) => roundTrip({ ...MD, status: s }).status)).toEqual([
      { type: "Open" },
      { type: "Proposed", outcome: "Yes", finalizeAfter: T0 + 700_000 },
      { type: "Disputed", proposed: "No", decideBy: T0 + 800_000 },
      { type: "Decided", outcome: "Void" },
    ]);
    expect(statusOf({ kind: "Decided", outcome: "No" })).toEqual({ type: "Decided", outcome: "No" });
    expect(credentialOf({ kind: "script", hash: h28("e") })).toEqual({ type: "Script", hash: h28("e") });
  });

  it("the UI phase of a mapped datum agrees with the SDK phase at every boundary", () => {
    const times = [
      MD.cutoff - 1,
      MD.cutoff,
      MD.cutoff + 1,
      MD.resolutionTimeout,
      MD.resolutionTimeout + 1,
      T0 + 700_000 - 1,
      T0 + 700_000,
      T0 + 800_000 - 1,
      T0 + 800_000,
      MD.claimDeadline,
      MD.claimDeadline + 1,
    ];
    for (const status of STATUSES) {
      const sdk = { ...MD, status };
      const ui = roundTrip(sdk);
      for (const t of times) expect([status.kind, t, phaseOf(ui, t).phase]).toEqual([status.kind, t, sdkPhaseOf(sdk, t)]);
    }
  });

  it("maps a PoolDatum from CBOR", () => {
    const pd = {
      marketId: MD.marketId,
      collateral: MD.collateral,
      claimDeadline: MD.claimDeadline,
      feeAddress: MD.feeAddress,
      creator: MD.creator,
      creatorShareBps: MD.creatorShareBps,
    };
    const ui = poolDatumOf(decodePoolDatum(cbor(poolDatumToData(pd))), 0);
    const md = roundTrip(MD);
    expect(ui).toEqual({
      marketId: md.marketId,
      collateral: md.collateral,
      claimDeadline: md.claimDeadline,
      feeAddress: md.feeAddress,
      creator: md.creator,
      creatorShareBps: md.creatorShareBps,
    });
  });

  it("maps the S_M settings datum with and without a queued change", () => {
    const utxo = { input: { txHash: h32("f"), outputIndex: 2 } };
    const none = decodeMarketSettingsDatum(cbor(marketSettingsDatumToData({ current: CFG, next: null, nextApply: null })));
    const a = protocolConfigOf({ utxo, datum: none }, 0);
    expect(a.next).toBeNull();
    expect(a.nextApply).toBeNull();
    expect(a.settingsRef).toEqual({ txHash: h32("f"), outputIndex: 2 });
    expect(a.current).toMatchObject({
      paused: true,
      guardian: { type: "Script", hash: h28("4") },
      allowedCollateral: [{ policy: h28("c"), name: "74555344" }],
      minUnit: 1_000_000n,
      creationFeeLovelace: 2_000_000n,
      challengeWindow: 900_000,
    });
    expect(a.current.feeAddress).toMatch(/^addr_test1v/);

    const next = { ...CFG, paused: false, mintFeeBps: 75 };
    const queued = decodeMarketSettingsDatum(cbor(marketSettingsDatumToData({ current: CFG, next, nextApply: T0 })));
    const b = protocolConfigOf({ utxo, datum: queued }, 0);
    expect(b.next).toMatchObject({ paused: false, mintFeeBps: 75 });
    expect(b.nextApply).toBe(T0);
  });
});
