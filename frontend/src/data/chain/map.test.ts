import { proposalDatumToData } from "@contracts-library/meshjs";
import { scriptAddress, serializeAddressObj, serializeData, type UTxO } from "@meshsdk/core";
import {
  decodeMarketDatum,
  decodeMarketSettingsDatum,
  decodePoolDatum,
  decodeProposalDatum,
  marketDatumToData,
  marketSettingsDatumToData,
  phaseOf as sdkPhaseOf,
  pollPhase as sdkPollPhase,
  pollWinner,
  type PollUtxo,
  poolDatumToData,
  type MarketConfig as SdkMarketConfig,
  type MarketDatum as SdkMarketDatum,
  type Status as SdkStatus,
  type VoteUtxo,
} from "verdict-off-chain";
import { describe, expect, it } from "vitest";
import { noWinnerReason, pollPhaseAt } from "../dao";
import { phaseOf } from "../phase";
import {
  castVotesOf,
  credentialOf,
  marketDatumOf,
  pollOf,
  poolDatumOf,
  protocolConfigOf,
  resolverOf,
  statusOf,
} from "./map";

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

// ------------------------------------------------------------------ DAO polls (L2)

type PollStatus = PollUtxo["datum"]["status"];

const THRESHOLDS = { create: 1n, cosign: 1n, accept: 1n, vote: 1n, execute: 150n };
const TIMINGS = { draftLength: 60_000, votingLength: 120_000, tallyLength: 120_000 };

/** A poll UTxO whose datum was encoded with the library's codec and decoded as a reader would. */
function pollUtxo(status: PollStatus): PollUtxo {
  const datum = { thresholds: THRESHOLDS, timingConfig: TIMINGS, startTime: T0, status, results: [h28("1"), h28("2"), h28("3")] };
  return {
    utxo: { input: { txHash: h32("f"), outputIndex: 3 }, output: { address: "addr_test1x", amount: [] } } as UTxO,
    id: h32("9"),
    datum: decodeProposalDatum(cbor(proposalDatumToData(datum))),
  };
}

const tally = (votes: bigint[]) => pollOf(pollUtxo({ kind: "Tally", votes }), T0);

describe("poll mapping (SDK -> UI)", () => {
  it("maps a poll's id, windows and thresholds from its on-chain CBOR", () => {
    const p = pollOf(pollUtxo({ kind: "Voting" }), T0 + 61_000);
    expect(p).toEqual({
      id: h32("9"),
      ref: { txHash: h32("f"), outputIndex: 3 },
      status: "Voting",
      phase: "Voting",
      times: { start: T0, draftEnd: T0 + 60_000, votingEnd: T0 + 180_000, tallyEnd: T0 + 300_000 },
      thresholds: THRESHOLDS,
      cosigningStake: null,
      tally: null,
      winner: null,
      uncounted: null,
      stakeVariantAddress: null,
    });
    expect(pollOf(pollUtxo({ kind: "Draft", cosigningStake: 5n }), T0).cosigningStake).toBe(5n);
  });

  it("marks a poll at the proposal script with a stake key attached", () => {
    const hash = h28("4");
    const proposal = { hash, address: serializeAddressObj(scriptAddress(hash), 0) };
    const at = (address: string): PollUtxo => {
      const p = pollUtxo({ kind: "Voting" });
      return { ...p, utxo: { ...p.utxo, output: { ...p.utxo.output, address } } };
    };
    const variant = serializeAddressObj(scriptAddress(hash, h28("5")), 0);
    expect(pollOf(at(variant), T0, null, proposal).stakeVariantAddress).toBe(variant);
    expect(pollOf(at(proposal.address), T0, null, proposal).stakeVariantAddress).toBeNull();
    expect(pollOf(at(variant), T0).stakeVariantAddress).toBeNull(); // without the DAO's script, nothing to compare
  });

  it("the poll phase, at read time and as the UI recomputes it, agrees with the SDK at every boundary", () => {
    const statuses: PollStatus[] = [{ kind: "Draft", cosigningStake: 1n }, { kind: "Voting" }, { kind: "Tally", votes: [0n, 0n, 0n] }];
    const edges = [T0 + 60_000, T0 + 180_000, T0 + 300_000];
    const times = [T0 - 1, T0, ...edges.flatMap((e) => [e - 1, e, e + 1])];
    for (const status of statuses) {
      const u = pollUtxo(status);
      for (const t of times) {
        const want = sdkPollPhase(u.datum, t);
        expect([status.kind, t, pollOf(u, t).phase]).toEqual([status.kind, t, want]);
        expect([status.kind, t, pollPhaseAt(pollOf(u, T0), t)]).toEqual([status.kind, t, want]);
      }
    }
    expect(pollPhaseAt(pollOf(pollUtxo({ kind: "Voting" }), T0), T0 + 180_000)).toBe("VotingClosed");
    expect(pollPhaseAt(tally([0n, 0n, 0n]), T0 + 300_000)).toBe("Ended");
  });

  it("maps the tally and its winner: a unique top option with at least `execute`", () => {
    expect(tally([0n, 200n, 100n])).toMatchObject({ tally: { yes: 0n, no: 200n, void: 100n }, winner: { outcome: "No", votes: 200n } });
    expect(tally([150n, 0n, 149n]).winner).toEqual({ outcome: "Yes", votes: 150n }); // exactly the threshold
    expect(tally([300n, 100n, 250n]).winner?.outcome).toBe("Yes"); // more than each other option, not a majority
    expect(tally([0n, 0n, 151n]).winner?.outcome).toBe("Void");
    // No winner: a tie, below the threshold, no votes.
    expect(tally([200n, 200n, 0n])).toMatchObject({ tally: { yes: 200n, no: 200n, void: 0n }, winner: null });
    expect(tally([149n, 0n, 0n]).winner).toBeNull();
    expect(tally([0n, 0n, 0n]).winner).toBeNull();
    expect(pollOf(pollUtxo({ kind: "Voting" }), T0).winner).toBeNull();
  });

  it("explains a missing winner exactly when the SDK finds none", () => {
    const vs = [0n, 1n, 100n, 149n, 150n, 151n, 300n];
    for (const y of vs) {
      for (const n of vs) {
        for (const v of [0n, 150n]) {
          const p = tally([y, n, v]);
          const sdk = pollWinner(pollUtxo({ kind: "Tally", votes: [y, n, v] }).datum);
          expect([y, n, v, noWinnerReason(p.tally!, 150n) === null]).toEqual([y, n, v, sdk !== null]);
          expect(p.winner?.outcome ?? null).toBe(sdk?.outcome ?? null);
        }
      }
    }
    expect(noWinnerReason({ yes: 0n, no: 0n, void: 0n }, 150n)).toBe("no votes");
    expect(noWinnerReason({ yes: 200n, no: 200n, void: 0n }, 150n)).toBe("tie");
    expect(noWinnerReason({ yes: 100n, no: 0n, void: 0n }, 150n)).toBe("below threshold");
  });

  it("sums uncounted ballots per option", () => {
    const vote = (votedOption: number, stake: bigint) =>
      ({ utxo: {} as UTxO, datum: { stakeOwner: { kind: "key", hash: h28("1") }, proposal: h32("9"), votedOption, stake } }) as VoteUtxo;
    expect(castVotesOf([vote(0, 100n), vote(1, 50n), vote(0, 30n), vote(2, 7n)])).toEqual({
      totals: { yes: 130n, no: 50n, void: 7n },
      votes: 4,
    });
    expect(castVotesOf([vote(3, 1n)])).toEqual({ totals: { yes: 0n, no: 0n, void: 0n }, votes: 0 }); // not an option here
    const p = pollOf(pollUtxo({ kind: "Voting" }), T0, castVotesOf([vote(1, 100n)]));
    expect(p.uncounted).toEqual({ totals: { yes: 0n, no: 100n, void: 0n }, votes: 1 });
  });
});
