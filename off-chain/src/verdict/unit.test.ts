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
  decodeOrderDatum,
  decodeOrderRedeemer,
  decodeOutcomeMint,
  decodeOutcomeSpend,
  decodePlutusAddress,
  decodePoolDatum,
  decodeTag,
  configBoundsToData,
  marketConfigToData,
  marketDatumToData,
  marketSettingsDatumToData,
  orderDatumToData,
  orderRedeemerToData,
  outcomeMintToData,
  outcomeSpendToData,
  plutusAddressFromBech32,
  plutusAddressToBech32,
  plutusAddressToData,
  poolDatumToData,
  tagToData,
} from "./codec.js";
import { daoSettingsToData, proposalDatumToData, stakePositionDatumToData, voteDatumToData } from "@contracts-library/meshjs";
import { decodeDaoSettings, decodeProposalDatum, decodeStakePositionDatum, decodeVoteDatum } from "./codec.js";
import { loadRecord } from "../deploy-node.js";
import { refsFromRecord, scriptsFromRecord } from "./deploy.js";
import { dealSharing, networkTagHex } from "./attest.js";
import { type Action, compose, placeOrderParts, refusedOrderOwners, sweepParts, type VerdictContext } from "./parts.js";
import { type DaoScripts, pollCannotPropose, type PollUtxo } from "./dao.js";
import {
  asOrder,
  bestBidAsk,
  canonical,
  effective,
  fee,
  isCanonicalPool,
  payoutOf,
  type MarketUtxo,
  phaseOf,
  type PoolUtxo,
  retiredPoolGroups,
  sweepSplit,
} from "./readers.js";
import {
  attestorResolver,
  blsAttestorScript,
  blueprintHash,
  daoEffects,
  daoResolver,
  disputeScript,
  EFFECT_VERSIONS,
  noName,
  orderScript,
  resolveEffectScript,
  TUSD_NAME,
  verdictScripts,
  whenVerdictScript,
  yesName,
} from "./scripts.js";
import type { MarketConfig, MarketDatum, OrderDatum, PlutusAddress, PoolDatum, Status } from "./types.js";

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

  it("refuses an address whose None or Inline stake carries extra fields, as the chain does", () => {
    const pay = mConStr0([h28("5")]);
    expect(decodePlutusAddress(cbor(mConStr0([pay, { alternative: 1, fields: [] }])))).toEqual({
      payment: { kind: "key", hash: h28("5") },
      stake: null,
    });
    expect(() => decodePlutusAddress(cbor(mConStr0([pay, { alternative: 1, fields: [7n] }])))).toThrow(/stake/);
    const inline = (fields: unknown[]) => mConStr0([pay, mConStr0([{ alternative: 0, fields } as never])]);
    expect(decodePlutusAddress(cbor(inline([mConStr0([h28("6")])]))).stake).toEqual({ kind: "key", hash: h28("6") });
    expect(() => decodePlutusAddress(cbor(inline([mConStr0([h28("6")]), 7n])))).toThrow(/stake/);
  });

  it("round-trips OrderDatum and OrderRedeemer with the Aiken constructor indices", () => {
    const d: OrderDatum = {
      owner: { kind: "key", hash: h28("1") },
      offer: { policy: h28("2"), name: "01" + h32("a").slice(0, 62) },
      ask: { policy: h28("c"), name: "74555344" },
      priceNum: 620_000n,
      priceDen: 1n,
      minFill: 2n,
      validUntil: null,
      prevInput: null,
    };
    expect(decodeOrderDatum(cbor(orderDatumToData(d)))).toEqual(d);
    const chained: OrderDatum = {
      ...d,
      owner: { kind: "script", hash: h28("3") },
      validUntil: 1_800_000_000_000,
      prevInput: { txHash: h32("e"), outputIndex: 7 },
    };
    expect(decodeOrderDatum(cbor(orderDatumToData(chained)))).toEqual(chained);
    // Option: Some = Constr0, None = Constr1; OutputReference = Constr0[id, ix].
    expect(cbor(orderDatumToData(chained))).toBe(
      cbor(
        mConStr0([
          { alternative: 1, fields: [h28("3")] },
          mConStr0([h28("2"), d.offer.name]),
          mConStr0([h28("c"), "74555344"]),
          620_000,
          1,
          2,
          mConStr0([1_800_000_000_000]),
          mConStr0([mConStr0([h32("e"), 7])]),
        ]),
      ),
    );
    // Fill { out_ix } = Constr0[out_ix]; Cancel = Constr1[].
    expect(cbor(orderRedeemerToData({ kind: "Fill", outIx: 2 }))).toBe("d8799f02ff");
    expect(cbor(orderRedeemerToData({ kind: "Cancel" }))).toBe("d87a80");
    expect(decodeOrderRedeemer(cbor(orderRedeemerToData({ kind: "Fill", outIx: 3 })))).toEqual({ kind: "Fill", outIx: 3 });
    expect(decodeOrderRedeemer("d87a80")).toEqual({ kind: "Cancel" });
    expect(() => decodeOrderDatum(cbor(mConStr0([1, 2])))).toThrow(/Malformed/);
  });

  it("rejects malformed data", () => {
    expect(() => decodeMarketDatum(cbor(mConStr0([1, 2])))).toThrow(/Malformed/);
    expect(() => decodeTag(cbor(mConStr0([])))).toThrow(/Malformed/);
  });
});

describe("DAO data (the library encodes, these decode)", () => {
  const key = { kind: "key" as const, hash: "ab".repeat(28) };
  const script = { kind: "script" as const, hash: "cd".repeat(28) };
  const thresholds = { create: 1n, cosign: 2n, accept: 3n, vote: 4n, execute: 150n };
  const timings = { draftLength: 120_000, votingLength: 360_000, tallyLength: 360_000 };

  it("round-trips every datum a client reads, through @contracts-library/meshjs's own encoders", () => {
    for (const status of [{ kind: "Draft" as const, cosigningStake: 7n }, { kind: "Voting" as const }, { kind: "Tally" as const, votes: [200n, 0n, 100n] }]) {
      const d = { thresholds, timingConfig: timings, startTime: 1_797_000_000_000, status, results: ["11".repeat(28), "22".repeat(28), "33".repeat(28)] };
      expect(decodeProposalDatum(cbor(proposalDatumToData(d)))).toEqual(d);
    }
    const vote = { stakeOwner: key, proposal: "ef".repeat(32), votedOption: 2, stake: 150n };
    expect(decodeVoteDatum(cbor(voteDatumToData(vote)))).toEqual(vote);
    for (const delegatee of [null, script]) {
      const pos = { owner: key, delegatee, locks: [{ proposalId: "ef".repeat(32), unlockTime: 1_797_000_100_000, stake: 5n }] };
      expect(decodeStakePositionDatum(cbor(stakePositionDatumToData(pos)))).toEqual(pos);
    }
    const settings = { thresholds, timings, stakeValidator: "44".repeat(28), proposalValidator: "55".repeat(28), voteValidator: "66".repeat(28) };
    expect(decodeDaoSettings(cbor(daoSettingsToData(settings)))).toEqual(settings);
  });
});

describe("token names", () => {
  it("prepend the side byte to the leading 31 bytes of the market id", () => {
    const m = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    expect(yesName(m)).toBe("01" + m.slice(0, 62));
    expect(noName(m)).toBe("00" + m.slice(0, 62));
    expect(yesName(m)).toHaveLength(64);
  });
});

describe("phase arithmetic (mirrors phase.ak)", () => {
  it("effective: status before the lower bound", () => {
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

  it("phaseOf follows the effective-resolution table (spec §4)", () => {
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

  it("instantiates order(nonce) without touching any other hash", () => {
    const s = verdictScripts(params);
    expect(s.order.nonce).toBe("00");
    expect(s.order.hash).toBe(orderScript("00").hash);
    expect(s.order.address.startsWith("addr_test")).toBe(true);
    const t = verdictScripts({ ...params, orderNonce: "01" });
    expect(t.order.hash).not.toBe(s.order.hash);
    for (const k of ["aNs", "gNs", "sc", "committee", "sm", "outcome", "pool", "testUsd", "referenceVault"] as const) {
      expect(t[k].hash).toBe(s[k].hash);
    }
    expect(() => orderScript("0")).toThrow(/hex bytes/);
  });

  it("instantiates one resolve_effect per market and side, bound to the DAO and the outcome policy", () => {
    const s = verdictScripts(params);
    const proposal = h28("7");
    const m = h32("a");
    const fx = daoEffects(proposal, s.outcome.hash, m);
    const hashes = [fx.Yes.hash, fx.No.hash, fx.Void.hash];
    expect(new Set(hashes).size).toBe(3);
    for (const h of hashes) expect(h).toMatch(/^[0-9a-f]{56}$/);
    expect(fx.Yes.rewardAddress.startsWith("stake_test")).toBe(true);
    // Deterministic, and every parameter matters.
    expect(resolveEffectScript(proposal, s.outcome.hash, m, "Yes").hash).toBe(fx.Yes.hash);
    expect(daoEffects(proposal, s.outcome.hash, h32("b")).Yes.hash).not.toBe(fx.Yes.hash);
    expect(daoEffects(h28("8"), s.outcome.hash, m).Yes.hash).not.toBe(fx.Yes.hash);
    expect(daoEffects(proposal, s.pool.hash, m).Yes.hash).not.toBe(fx.Yes.hash);
    expect(daoResolver(proposal, s.outcome.hash, m)).toEqual({
      kind: "perOutcome",
      yes: { kind: "script", hash: fx.Yes.hash },
      no: { kind: "script", hash: fx.No.hash },
      void: { kind: "script", hash: fx.Void.hash },
    });
  });

  it("scriptsFromRecord reproduces every hash and address of deployments/preprod.json", () => {
    const rec = loadRecord("preprod");
    expect(rec).not.toBeNull();
    const s = scriptsFromRecord(rec!) as unknown as Record<string, { hash: string; address?: string }>;
    expect(Object.keys(rec!.hashes).length).toBeGreaterThanOrEqual(9);
    for (const [name, hash] of Object.entries(rec!.hashes)) expect({ name, hash: s[name]?.hash }).toEqual({ name, hash });
    for (const [name, address] of Object.entries(rec!.addresses)) expect({ name, address: s[name]?.address }).toEqual({ name, address });
    expect(rec!.tusdUnit).toBe((s.testUsd as unknown as { unit: string }).unit);
    // The order script is the record's nonce instance (the default for a record written before the venue).
    expect(s.order!.hash).toBe(orderScript(rec!.params.orderNonce ?? "00").hash);
  });

  it("refsFromRecord reads every reference script at once, and keeps only outputs that hold a script", async () => {
    const rec = loadRecord("preprod")!;
    const names = Object.keys(rec.refs);
    expect(names.length).toBe(6);
    let inFlight = 0;
    let most = 0;
    const fetcher = {
      async fetchUTxOs(txHash: string, outputIndex?: number) {
        inFlight++;
        most = Math.max(most, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        const name = names.find((n) => rec.refs[n as keyof typeof rec.refs]?.txHash === txHash)!;
        const output = { address: "", amount: [], ...(name === "order" ? {} : { scriptRef: "82" }) };
        return [{ input: { txHash, outputIndex: outputIndex ?? 0 }, output }];
      },
    } as unknown as Parameters<typeof refsFromRecord>[0];
    const refs = await refsFromRecord(fetcher, rec);
    // One after another, a browser waited on six reads in a row before its opening transaction.
    expect(most).toBe(6);
    expect(Object.keys(refs).sort()).toEqual(names.filter((n) => n !== "order").sort());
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

describe("sweep guard (review R-2)", () => {
  const s = verdictScripts({
    networkId: 0,
    admin: { keys: [h28("1"), h28("2"), h28("3")], threshold: 2 },
    guardian: { keys: [h28("4"), h28("5"), h28("6")], threshold: 2 },
    scSeed: { txHash: h32("0"), outputIndex: 0 },
    scApplyDelay: 20_000,
    committeeNonce: "00",
    smSeed: { txHash: h32("0"), outputIndex: 1 },
    smApplyDelay: 20_000,
    bounds: { floorChallenge: 10_000, floorClaim: 30_000, floorWindow: 10_000 },
    tusdMaxPerTx: 1_000_000_000n,
  });
  const ctx: VerdictContext = { scripts: s, clock: { slotAt: (t) => Math.floor(t / 1000), timeAt: (slot) => slot * 1000 } };
  const md: MarketDatum = { ...MD, collateral: { policy: s.testUsd.hash, name: TUSD_NAME } };
  const real = canonical(md);
  const now = md.claimDeadline + 60_000;
  const pool = (datum: PoolDatum, collateral: bigint, ix: number, extra: { unit: string; quantity: string }[] = []): PoolUtxo => ({
    utxo: {
      input: { txHash: h32("9"), outputIndex: ix },
      output: {
        address: s.pool.address,
        amount: [{ unit: "lovelace", quantity: "2000000" }, { unit: s.testUsd.unit, quantity: collateral.toString() }, ...extra],
        plutusData: Number.isInteger(datum.creatorShareBps) ? cbor(poolDatumToData(datum)) : undefined,
      },
    },
    datum,
    collateral,
    lovelace: 2_000_000n,
  });

  it("sweepParts refuses a snapshot whose split would make the sweeper top up the payout", () => {
    for (const bps of [-1_000_000, -1, 5_001, 1_000_000, 0.5]) {
      expect(() => sweepParts(ctx, { pools: [pool({ ...real, creatorShareBps: bps }, 100n, 0)], now })).toThrow(/Refusing to sweep/);
    }
    expect(() => sweepParts(ctx, { pools: [pool(real, 100n, 0), pool({ ...real, creatorShareBps: 0 }, 5n, 1)], now })).toThrow(
      /different snapshots/,
    );
    const ok = sweepParts(ctx, { pools: [pool(real, 100n, 0), pool(real, 1n, 1)], now });
    expect({ protocol: ok.protocol, creator: ok.creator }).toEqual({ protocol: 71n, creator: 30n });
    const edge = sweepParts(ctx, { pools: [pool({ ...real, creatorShareBps: 5_000 }, 101n, 0)], now });
    expect({ protocol: edge.protocol, creator: edge.creator }).toEqual({ protocol: 51n, creator: 50n });
  });

  it("retiredPoolGroups ignores planted look-alikes and picks the largest sane group that pays us", () => {
    const attacker: PlutusAddress = { payment: { kind: "key", hash: h28("e") }, stake: null };
    const groups = retiredPoolGroups(
      [
        pool({ ...real, creatorShareBps: -1_000_000 }, 10_000n, 0), // would drain the sweeper
        pool({ ...real, feeAddress: attacker, creatorShareBps: 0 }, 900n, 1), // pays someone else
        pool({ ...real, claimDeadline: 0 }, 50n, 2), // sane and ours, smaller
        pool(real, 40n, 3),
        pool(real, 30n, 4),
        pool(real, 1n, 5, [{ unit: h28("9") + "00", quantity: "1" }]), // junk token
        { ...pool(real, 1n, 6), utxo: { ...pool(real, 1n, 6).utxo, output: { ...pool(real, 1n, 6).utxo.output, scriptRef: "00" } } },
      ],
      md.feeAddress,
    );
    expect(groups.map((g) => g.map((p) => p.utxo.input.outputIndex))).toEqual([[3, 4], [2]]);
    expect(retiredPoolGroups([pool(real, 40n, 0)], attacker)).toEqual([]);
  });
});

describe("venue (pure)", () => {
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
  const s = verdictScripts(params);
  const clock = { slotAt: (t: number) => Math.floor(t / 1000), timeAt: (slot: number) => slot * 1000 };
  const ctx: VerdictContext = { scripts: s, clock };
  const md: MarketDatum = { ...MD, status: { kind: "Open" }, collateral: { policy: s.testUsd.hash, name: TUSD_NAME } };
  const m = md.marketId;
  const yes = { policy: s.pool.hash, name: yesName(m) };
  const no = { policy: s.pool.hash, name: noName(m) };
  const tusd = md.collateral;
  const owner = { kind: "key" as const, hash: h28("9") };
  const now = md.cutoff - 600_000;
  const base = { owner, offer: yes, amount: 10n, ask: tusd, price: { num: 620_000n, den: 1n }, market: md, now };

  it("placeOrderParts validates its inputs", () => {
    const ok = placeOrderParts(ctx, base);
    expect(ok.datum).toMatchObject({ minFill: 1n, prevInput: null, validUntil: md.cutoff });
    expect(ok.lovelace).toBeGreaterThan(1_000_000n);
    // valid_until is capped at the cutoff, and kept when earlier.
    expect(placeOrderParts(ctx, { ...base, validUntil: md.cutoff + 1 }).datum.validUntil).toBe(md.cutoff);
    expect(placeOrderParts(ctx, { ...base, validUntil: now + 1000 }).datum.validUntil).toBe(now + 1000);
    expect(() => placeOrderParts(ctx, { ...base, now: md.cutoff })).toThrow(/has passed/);
    expect(() => placeOrderParts(ctx, { ...base, market: undefined })).toThrow(/needs its market/);
    expect(() => placeOrderParts(ctx, { ...base, offer: { policy: s.pool.hash, name: yesName(h32("b")) } })).toThrow(/not a position token/);
    expect(() => placeOrderParts(ctx, { ...base, ask: { policy: "", name: "" } })).toThrow(/native/);
    expect(() => placeOrderParts(ctx, { ...base, ask: yes })).toThrow(/differ/);
    expect(() => placeOrderParts(ctx, { ...base, price: { num: 0n, den: 1n } })).toThrow(/positive/);
    expect(() => placeOrderParts(ctx, { ...base, price: { num: 1n, den: 0n } })).toThrow(/positive/);
    expect(() => placeOrderParts(ctx, { ...base, minFill: 0n })).toThrow(/min_fill/);
    expect(() => placeOrderParts(ctx, { ...base, minFill: 11n })).toThrow(/min_fill/);
    expect(() => placeOrderParts(ctx, { ...base, owner: { kind: "script", hash: s.pool.hash } })).toThrow(/pool script/);
    // Any two native assets trade without a market: no expiry is imposed.
    const other = placeOrderParts(ctx, { ...base, offer: { policy: h28("d"), name: "aa" }, market: undefined });
    expect(other.datum.validUntil).toBeNull();
  });

  describe("script owners", () => {
    const script = (hash: string) => ({ kind: "script" as const, hash });
    const off = { ...base, offer: { policy: h28("d"), name: "aa" }, market: undefined };
    const group = blsAttestorScript(s.outcome.hash, dealSharing(new TextEncoder().encode("order owner test"), 2, 3).groupKey, networkTagHex("verdict-test"));

    it("refuses the deployment's own scripts even when allowed: the pool anyone satisfies, the rest never cancel", () => {
      for (const [hash, why] of [
        [s.pool.hash, /pool script may not own an order: anyone can satisfy it \(K17\)/],
        [s.order.hash, /order script .* could never cancel/],
        [s.outcome.hash, /outcome script .* could never cancel/],
        [s.sm.hash, /S_M .* could never cancel/],
        [s.sc.hash, /S_C .* could never cancel/],
        [s.testUsd.hash, /test_usd .* could never cancel/],
        [s.referenceVault.hash, /reference_vault .* always fails/],
      ] as const) {
        expect(() => placeOrderParts(ctx, { ...off, owner: script(hash), allowScriptOwner: true })).toThrow(why);
      }
    });

    it("refuses an attestor group that resolves the market: any attestation it signs satisfies it", () => {
      const attested = { ...md, resolver: attestorResolver(group.hash) };
      expect(() => placeOrderParts(ctx, { ...base, market: attested, owner: script(group.hash), allowScriptOwner: true })).toThrow(/resolves this market/);
    });

    it("refuses each resolve_effect of a DAO-resolved market, in both builds: whoever ends the poll satisfies it", () => {
      for (const version of EFFECT_VERSIONS) {
        const fx = daoEffects(h28("e"), s.outcome.hash, m, 0, version);
        const dao = { ...md, resolver: daoResolver(h28("e"), s.outcome.hash, m, version) };
        for (const side of ["Yes", "No", "Void"] as const) {
          expect(() => placeOrderParts(ctx, { ...base, market: dao, owner: script(fx[side].hash), allowScriptOwner: true })).toThrow(/resolves this market/);
        }
      }
    });

    it("refuses an open-dispute guardian of the market: anyone who posts a bond satisfies it", () => {
      const d = disputeScript(s.outcome.hash, script(s.gNs.hash), 50_000_000n);
      const disputed = { ...md, guardian: script(d.hash) };
      expect(() => placeOrderParts(ctx, { ...base, market: disputed, owner: script(d.hash), allowScriptOwner: true })).toThrow(/guards this market/);
    });

    it("refuses the market's resolver and guardian scripts whatever the case a hand-built datum spells their hashes in", () => {
      const d = disputeScript(s.outcome.hash, script(s.gNs.hash), 50_000_000n);
      const shouted = { ...md, resolver: attestorResolver(group.hash.toUpperCase()), guardian: script(d.hash.toUpperCase()) };
      for (const owner of [script(group.hash), script(group.hash.toUpperCase())]) {
        expect(() => placeOrderParts(ctx, { ...base, market: shouted, owner, allowScriptOwner: true })).toThrow(/resolves this market/);
      }
      expect(() => placeOrderParts(ctx, { ...base, market: shouted, owner: script(d.hash), allowScriptOwner: true })).toThrow(`Script ${d.hash} guards this market`);
      const refused = refusedOrderOwners(ctx, { market: shouted });
      expect([...refused.keys()].every((k) => k === k.toLowerCase())).toBe(true);
      // G_ns in capitals is still the deployment's multisig: placed with allowScriptOwner, as in lowercase.
      const guarded = { ...md, guardian: script(s.gNs.hash.toUpperCase()) };
      expect(refusedOrderOwners(ctx, { market: guarded }).has(s.gNs.hash)).toBe(false);
      expect(placeOrderParts(ctx, { ...base, market: guarded, owner: script(s.gNs.hash), allowScriptOwner: true }).datum.owner).toEqual(script(s.gNs.hash));
    });

    it("refuses the open scripts a caller names: a when_verdict grant, or a group on a market it does not resolve", () => {
      const grant = whenVerdictScript(s.outcome.hash, m, "Yes", owner);
      for (const hash of [grant.hash, group.hash]) {
        expect(() => placeOrderParts(ctx, { ...base, owner: script(hash), allowScriptOwner: true, openScripts: [hash.toUpperCase()] })).toThrow(/anyone can satisfy it/);
      }
      // The fixture market's No resolver and its guardian are scripts; its keys are not listed.
      const refused = refusedOrderOwners(ctx, { market: md, openScripts: [grant.hash] });
      expect(refused.get(grant.hash)).toMatch(/anyone can satisfy it/);
      expect(refused.get(h28("2"))).toMatch(/resolves this market/);
      expect(refused.get(h28("4"))).toMatch(/guards this market/);
      expect(refused.has(h28("1"))).toBe(false);
    });

    it("places any other script owner only with allowScriptOwner; the committee and native multisigs need it too", () => {
      for (const hash of [h28("8"), s.committee.hash, s.aNs.hash, s.gNs.hash]) {
        expect(() => placeOrderParts(ctx, { ...base, owner: script(hash) })).toThrow(/allowScriptOwner/);
        expect(placeOrderParts(ctx, { ...base, owner: script(hash), allowScriptOwner: true }).datum.owner).toEqual(script(hash));
      }
      // G_ns guarding the market still signs for itself: it is not refused as a role.
      const guarded = { ...md, guardian: script(s.gNs.hash), resolver: { kind: "single" as const, credential: script(s.committee.hash) } };
      for (const hash of [s.gNs.hash, s.committee.hash]) {
        expect(placeOrderParts(ctx, { ...base, market: guarded, owner: script(hash), allowScriptOwner: true }).datum.owner).toEqual(script(hash));
      }
    });
  });

  const utxoOf = (d: OrderDatum, assets: { unit: string; quantity: string }[], ix = 0) => ({
    input: { txHash: h32("f"), outputIndex: ix },
    output: {
      address: s.order.address,
      amount: [{ unit: "lovelace", quantity: "2000000" }, ...assets],
      plutusData: cbor(orderDatumToData(d)),
    },
  });
  const ask = (price: bigint, qty: bigint, offer = yes, ix = 0) =>
    utxoOf(
      { owner, offer, ask: tusd, priceNum: price, priceDen: 1n, minFill: 1n, validUntil: null, prevInput: null },
      [{ unit: offer.policy + offer.name, quantity: String(qty) }],
      ix,
    );
  const bid = (price: bigint, qty: bigint, token = no, ix = 0, collateral = tusd) =>
    utxoOf(
      { owner, offer: collateral, ask: token, priceNum: 1n, priceDen: price, minFill: 1n, validUntil: null, prevInput: null },
      [{ unit: collateral.policy + collateral.name, quantity: String(price * qty) }],
      ix,
    );

  it("asOrder keeps exact, well-formed orders and classifies them; look-alikes are out of the book", () => {
    const a = asOrder(ask(620_000n, 10n), s)!;
    expect(a.book).toMatchObject({ side: "Yes", kind: "ask", price: { num: 620_000n, den: 1n }, size: 10n });
    const b = asOrder(bid(380_000n, 4n), s)!;
    expect(b.book).toMatchObject({ side: "No", kind: "bid", price: { num: 380_000n, den: 1n }, size: 4n });
    // A look-alike policy on either side: well formed, but in no book.
    expect(asOrder(ask(100_000n, 10n, { policy: h28("e"), name: yesName(m) }), s)!.book).toBeNull();
    expect(asOrder(bid(380_000n, 4n, no, 0, { policy: h28("e"), name: TUSD_NAME }), s)!.book).toBeNull();
    // Not well formed: a third asset, no offered asset left, another address, a bad datum.
    const third = ask(620_000n, 10n);
    third.output.amount.push({ unit: h28("e") + "00", quantity: "1" });
    expect(asOrder(third, s)).toBeNull();
    expect(asOrder(ask(620_000n, 0n), s)).toBeNull();
    expect(asOrder({ ...ask(620_000n, 10n), output: { ...ask(620_000n, 10n).output, address: s.pool.address } }, s)).toBeNull();
    expect(asOrder({ ...ask(620_000n, 10n), output: { ...ask(620_000n, 10n).output, plutusData: cbor(mConStr0([])) } }, s)).toBeNull();
    // One carrying a reference script: address reads give only its hash, so a fill would underpay the fee.
    expect(asOrder({ ...ask(620_000n, 10n), output: { ...ask(620_000n, 10n).output, scriptRef: h28("f") } }, s)).toBeNull();
  });

  it("bestBidAsk ranks each side of one market", () => {
    const orders = [
      asOrder(ask(640_000n, 5n, yes, 0), s)!,
      asOrder(ask(620_000n, 5n, yes, 1), s)!,
      asOrder(bid(380_000n, 4n, no, 2), s)!,
      asOrder(bid(390_000n, 2n, no, 3), s)!,
      asOrder(ask(100_000n, 5n, { policy: h28("e"), name: yesName(m) }, 4), s)!,
      asOrder(ask(500_000n, 5n, { policy: s.pool.hash, name: yesName(h32("b")) }, 5), s)!,
    ];
    const b = bestBidAsk(orders, m);
    expect(b.yes.ask?.price).toEqual({ num: 620_000n, den: 1n });
    expect(b.yes.asks.map((l) => l.order.utxo.input.outputIndex)).toEqual([1, 0]);
    expect(b.yes.bid).toBeNull();
    expect(b.no.bid?.price).toEqual({ num: 390_000n, den: 1n });
    expect(b.no.bids.map((l) => l.size)).toEqual([2n, 4n]);
    expect(b.no.ask).toBeNull();
  });
});

describe("which polls can propose a DAO-resolved market (RE4)", () => {
  // pollCannotPropose reads only these hashes: the effects are built from them.
  const ctx = { scripts: { outcome: { hash: h28("8") } } } as unknown as VerdictContext;
  const dao = { proposal: { hash: h28("e") } } as unknown as DaoScripts;
  const event = MD.resolveAfter;
  const marketOf = (version: "current" | "v1") =>
    ({ datum: { ...MD, status: { kind: "Open" }, resolver: daoResolver(h28("e"), h28("8"), MD.marketId, version) } }) as unknown as MarketUtxo;
  const timingConfig = { draftLength: 120_000, votingLength: 360_000, tallyLength: 360_000 };
  const pollWithDraftEnd = (draftEnd: number) =>
    ({ id: h32("1"), datum: { startTime: draftEnd - timingConfig.draftLength, timingConfig, status: { kind: "Voting" } } }) as unknown as PollUtxo;

  it("a poll whose draft ends at resolve_after can propose, and one whose draft ends a millisecond sooner cannot", () => {
    const m = marketOf("current");
    expect(pollCannotPropose(ctx, dao, m, pollWithDraftEnd(event))).toBeNull();
    expect(pollCannotPropose(ctx, dao, m, pollWithDraftEnd(event + 1))).toBeNull();
    expect(pollCannotPropose(ctx, dao, m, pollWithDraftEnd(event - 1))).toBe(
      `its draft ends at ${new Date(event - 1).toISOString()}, before the market's resolve_after (${new Date(event).toISOString()}), ` +
        "so the market's effects refuse it (RE4)",
    );
  });

  it("a market of the original build keeps every poll, even one held before the event", () => {
    const early = pollWithDraftEnd(event - 3_600_000);
    expect(pollCannotPropose(ctx, dao, marketOf("current"), early)).toMatch(/\(RE4\)$/);
    expect(pollCannotPropose(ctx, dao, marketOf("v1"), early)).toBeNull();
  });
});
