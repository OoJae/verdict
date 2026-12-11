// Attestor-resolved markets (L3). The threshold scheme on its own, then the
// whole path on the Mesh TxEmulator: register the group's bls_attestor
// credential, create a market it resolves, combine 3 of 5 partial signatures
// into the group's attestation, propose with it, and redeem once final. The
// must-reject cases show that only the group's signature of this outcome, on
// this market, can propose.

import { bytesToHex } from "@noble/hashes/utils.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  assertGroupKey,
  attestationMessage,
  combinePartials,
  dealSharing,
  partialSign,
  publicKeyOf,
  verifyAttestation,
} from "./attest.js";
import {
  attestationFor,
  attestedProposeParts,
  attestorScripts,
  type AttestorScripts,
  attestorWithdrawal,
  createAttestedMarketParts,
  isAttestedMarket,
  registerAttestorParts,
} from "./attestor.js";
import { writeAttackReport } from "./attacks.testkit.js";
import { setupWorld, type World } from "./emulator.testkit.js";
import { marketTimeline, proposeResolutionParts, redeemParts } from "./parts.js";
import { phaseOf } from "./readers.js";
import { blsAttestorScript } from "./scripts.js";
import { faucet, market, mintSets, pools, positions, questionHash, TTL, tusdOf, UNIT, walletUtxos } from "./scenario.testkit.js";
import type { Outcome } from "./types.js";

const sharing = dealSharing(new TextEncoder().encode("verdict attestor test seed"), 3, 5);
const GROUP = { groupKey: sharing.groupKey, networkTag: "verdict-test", threshold: 3, size: 5 };

/** Attestors `ids` (1-based) each sign `msg`; their partials combine. */
function attest(ids: number[], msg: Uint8Array): string {
  return combinePartials(ids.map((index) => ({ index, signature: partialSign(sharing.shares[index - 1]!, msg) })));
}

describe("threshold attestations", () => {
  const msg = attestationMessage("verdict-test", "aa".repeat(28), "bb".repeat(32), "Yes");

  it("any 3 of 5 partial signatures combine into the group's signature; 2 do not", () => {
    const a = attest([1, 3, 5], msg);
    expect(verifyAttestation(sharing.groupKey, msg, a)).toBe(true);
    expect(attest([2, 4, 5], msg)).toBe(a); // BLS signatures are unique
    expect(attest([5, 1, 2, 3], msg)).toBe(a);
    expect(verifyAttestation(sharing.groupKey, msg, attest([1, 3], msg))).toBe(false);
  });

  it("each partial checks against its attestor's share key, not the group's", () => {
    const p = partialSign(sharing.shares[1]!, msg);
    expect(verifyAttestation(sharing.shareKeys[1]!, msg, p)).toBe(true);
    expect(verifyAttestation(sharing.shareKeys[0]!, msg, p)).toBe(false);
    expect(verifyAttestation(sharing.groupKey, msg, p)).toBe(false);
  });

  it("an attestation names its network, deployment, market and outcome", () => {
    const a = attest([1, 2, 3], msg);
    const others = [
      attestationMessage("verdict-mainnet", "aa".repeat(28), "bb".repeat(32), "Yes"),
      attestationMessage("verdict-test", "ab".repeat(28), "bb".repeat(32), "Yes"),
      attestationMessage("verdict-test", "aa".repeat(28), "bc".repeat(32), "Yes"),
      attestationMessage("verdict-test", "aa".repeat(28), "bb".repeat(32), "No"),
      attestationMessage("verdict-test", "aa".repeat(28), "bb".repeat(32), "Void"),
    ];
    for (const m of others) expect(verifyAttestation(sharing.groupKey, m, a)).toBe(false);
  });

  it("produces the bytes on-chain verification is tested with (verify_offchain_sdk_vector in attest.ak)", () => {
    expect(bytesToHex(msg)).toBe("320c6d080c4679e2179c3a731907e34b3a7ee8074492256539adbf01e57ddc91");
    expect(sharing.groupKey).toBe(
      "8ff29699b52cb77b1451d6a8bb9e85ab43d47f5e30acccab408d28c33f83eb3bcbbe5866250c638adc91348e6ae5473213aae9d14fc0f3356e9deb613aed9836f15a59369f4b40c7f21ae84253e9b6aac3fc0a9015bc52106d6c147cf497a28f",
    );
    expect(attest([1, 3, 5], msg)).toBe(
      "a962a06ed4a568bf6a932ce56c4d190cd832fce1ca76cb967cef3164722b19d897d94212f28423345bc6f760e290b83c",
    );
  });

  it("the group key reaches the script whole, though it is longer than one 64-byte Data chunk", () => {
    const { script } = blsAttestorScript("aa".repeat(28), sharing.groupKey, "00");
    // Plutus Data carries it as a 64-byte chunk and a 32-byte chunk.
    expect(script.code).toContain(`5840${sharing.groupKey.slice(0, 128)}5820${sharing.groupKey.slice(128)}`);
  });

  it("the same seed deals the same group; malformed input is refused", () => {
    expect(dealSharing(new TextEncoder().encode("verdict attestor test seed"), 3, 5).groupKey).toBe(sharing.groupKey);
    expect(sharing.groupKey).toHaveLength(192);
    expect(sharing.shareKeys[0]).toBe(publicKeyOf(sharing.shares[0]!));
    expect(() => dealSharing(new Uint8Array(8), 4, 3)).toThrow(/Invalid sharing/);
    expect(() => combinePartials([])).toThrow(/No partial/);
    const p = partialSign(sharing.shares[0]!, msg);
    expect(() => combinePartials([{ index: 1, signature: p }, { index: 1, signature: p }])).toThrow(/distinct/);
    expect(verifyAttestation(sharing.groupKey, msg, "00")).toBe(false);
  });

  it("refuses a group key the chain would accept for any message (the G2 identity) or a malformed one", () => {
    const identity = "c0" + "00".repeat(95);
    expect(() => assertGroupKey(identity)).toThrow(/G2 identity/);
    expect(() => attestorScripts({} as never, { ...GROUP, groupKey: identity })).toThrow(/G2 identity/);
    expect(() => assertGroupKey("00".repeat(96))).toThrow(/not a valid/);
    expect(() => assertGroupKey(sharing.groupKey.slice(0, 190))).toThrow(/not a valid/);
    expect(() => assertGroupKey(sharing.groupKey)).not.toThrow();
  });
});

describe("attestor-resolved markets on the TxEmulator (L3)", () => {
  type AttestorWorld = World & { attestor: AttestorScripts };
  let base: AttestorWorld;

  beforeAll(async () => {
    const w = await setupWorld();
    const attestor = attestorScripts(w.ctx, GROUP);
    await w.send(w.deployer, registerAttestorParts(attestor));
    base = Object.assign(w, { attestor });
  }, 120_000);

  async function fork(): Promise<AttestorWorld> {
    return Object.assign(await base.fork(), { attestor: base.attestor });
  }

  /** An attested market past its cutoff; the trader holds 4 sets. */
  async function attestedMarket(w: AttestorWorld) {
    const settings = await w.config();
    const now = w.now();
    const action = createAttestedMarketParts(w.ctx, w.attestor, {
      seed: walletUtxos(w, w.creator).find((u) => u.output.amount.length === 1)!,
      settings,
      terms: {
        questionHash: questionHash(`attested-${now}`),
        collateral: w.tusd,
        unit: UNIT,
        ...marketTimeline(settings.datum.current, now, { ttlMs: TTL, tradingMs: 120_000, resolutionMs: 30 * 60_000 }),
        resolver: { kind: "single", credential: { kind: "key", hash: w.resolver.pkh } }, // replaced by the group
        creator: w.creator.address,
      },
      now,
      ttlMs: TTL,
    });
    await w.send(w.creator, action);
    const trader = w.traders[0]!;
    await faucet(w, trader, 1_000_000_000n);
    await mintSets(w, trader, action.marketId, 4n);
    const m = await market(w, action.marketId);
    w.advanceTo(m.datum.resolveAfter + 1000);
    return { marketId: action.marketId, trader };
  }

  const signed = (w: AttestorWorld, ids: number[], marketId: string, o: Outcome) => attest(ids, attestationFor(w.ctx, w.attestor, marketId, o));

  it("the group's attestation proposes; after the challenge window the winners redeem", async () => {
    const w = await fork();
    const { marketId, trader } = await attestedMarket(w);
    const m = await market(w, marketId);
    expect(isAttestedMarket(m.datum, w.attestor)).toBe(true);

    const signature = signed(w, [1, 3, 5], marketId, "Yes");
    const action = attestedProposeParts(w.ctx, w.attestor, { market: m, outcome: "Yes", signature, now: w.now(), ttlMs: TTL });
    // Submitted by someone who is no part of the market or the group.
    const built = await w.send(w.deployer, action);
    const reward = built.redeemers.find((r) => r.tag === "REWARD")!;
    // One pairing check, whatever t and n are.
    expect(reward.exUnits.steps).toBeLessThan(2_000_000_000n);
    expect(reward.exUnits.mem).toBeLessThan(1_000_000n);

    const p = await market(w, marketId);
    expect(p.datum.status).toEqual({ kind: "Proposed", outcome: "Yes", finalizeAfter: action.finalizeAfter });
    w.advanceTo(action.finalizeAfter + 1000);
    const fin = await market(w, marketId);
    expect(phaseOf(fin.datum, w.now())).toBe("Final");
    const before = tusdOf(w, trader);
    await w.send(trader, redeemParts(w.ctx, { market: fin, pools: await pools(w, marketId), yes: 4n, no: 4n, now: w.now(), ttlMs: TTL }));
    expect(tusdOf(w, trader) - before).toBe(4n * UNIT);
    expect(positions(w, trader, marketId)).toEqual({ yes: 0n, no: 0n });
  });

  it("only the group's signature of this outcome on this market proposes", async () => {
    const w = await fork();
    const a = await attestedMarket(w);
    const b = await attestedMarket(w);
    const m = await market(w, a.marketId);
    const propose = (outcome: Outcome, signature: string) =>
      attestedProposeParts(w.ctx, w.attestor, { market: m, outcome, signature, now: w.now(), ttlMs: TTL, skipCheck: true });
    const rejectedBy = async (action: ReturnType<typeof propose>, note: string) => (await w.reject(w.deployer, action, note)).map((f) => f.tag);

    // The SDK refuses a bad signature before building.
    expect(() =>
      attestedProposeParts(w.ctx, w.attestor, { market: m, outcome: "Yes", signature: signed(w, [1, 2], a.marketId, "Yes"), now: w.now() }),
    ).toThrow(/not the group's attestation/);

    // Submitted anyway, the attestor's withdrawal fails (BA2):
    expect(await rejectedBy(propose("Yes", signed(w, [1, 2], a.marketId, "Yes")), "BA2: 2 of 5 attestors sign")).toContain("REWARD");
    expect(await rejectedBy(propose("Yes", partialSign(sharing.shares[0]!, attestationFor(w.ctx, w.attestor, a.marketId, "Yes"))), "BA2: one attestor's partial signature alone")).toContain("REWARD");
    expect(await rejectedBy(propose("Yes", signed(w, [1, 2, 3], a.marketId, "No")), "BA2: Yes proposed with the group's attestation of No")).toContain("REWARD");
    expect(await rejectedBy(propose("Yes", signed(w, [1, 2, 3], b.marketId, "Yes")), "BA2: an attestation of another market")).toContain("REWARD");
    const otherNet = attest([1, 2, 3], attestationMessage("verdict-mainnet", w.scripts.outcome.hash, a.marketId, "Yes"));
    expect(await rejectedBy(propose("Yes", otherNet), "BA2: an attestation made for another network")).toContain("REWARD");

    // Without the attestor's withdrawal the market refuses (PR3).
    const bare = proposeResolutionParts(w.ctx, { market: m, outcome: "Yes", auth: { kind: "parts", parts: [] }, now: w.now(), ttlMs: TTL });
    expect((await w.reject(w.deployer, bare, "PR3: proposed without the attestor's withdrawal")).map((f) => f.tag)).toContain("SPEND");

    // One attestation cannot propose two markets at once (BA1).
    const mb = await market(w, b.marketId);
    // B's resolver is the same group, so the one withdrawal would cover it.
    const both = [
      propose("Yes", signed(w, [1, 2, 3], a.marketId, "Yes")),
      proposeResolutionParts(w.ctx, { market: mb, outcome: "Yes", auth: { kind: "parts", parts: [] }, now: w.now(), ttlMs: TTL }),
    ];
    expect((await w.reject(w.deployer, both, "BA1: one attestation proposes two markets")).map((f) => f.tag)).toContain("REWARD");

    // The honest transaction goes through, and the signature is spent: the
    // market is no longer Open, so it cannot be used again.
    const honest = propose("Yes", signed(w, [2, 4, 5], a.marketId, "Yes"));
    await w.send(w.deployer, honest);
    const proposed = await market(w, a.marketId);
    expect(proposed.datum.status).toMatchObject({ kind: "Proposed", outcome: "Yes" });
    const again = { market: proposed, outcome: "Yes" as const, signature: signed(w, [2, 4, 5], a.marketId, "Yes"), now: w.now(), ttlMs: TTL, skipCheck: true };
    expect(() => attestedProposeParts(w.ctx, w.attestor, again)).toThrow(/Only an Open market/);
  });

  it("a market resolved by a key ignores the group", async () => {
    const w = await fork();
    const { marketId } = await attestedMarket(w);
    const m = await market(w, marketId);
    const keyed = { ...m, datum: { ...m.datum, resolver: { kind: "single" as const, credential: { kind: "key" as const, hash: w.resolver.pkh } } } };
    expect(isAttestedMarket(keyed.datum, w.attestor)).toBe(false);
    expect(() =>
      attestedProposeParts(w.ctx, w.attestor, { market: keyed, outcome: "Yes", signature: signed(w, [1, 2, 3], marketId, "Yes"), now: w.now() }),
    ).toThrow(/not resolved by the attestor group/);
    expect(attestorWithdrawal(w.attestor, "00")).toBeTruthy();
  });
});

afterAll(() => writeAttackReport("attestor", "off-chain/src/verdict/attestor.test.ts"));
