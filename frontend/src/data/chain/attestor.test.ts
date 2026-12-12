// The attestor record (deployments/<network>.attestor.json), attestor-market
// recognition, and reading a resolution transaction's CBOR.

import {
  blsAttestorScript,
  dealSharing,
  hasBundledBlueprint,
  isAttestedMarket,
  type MarketDatum,
  networkTagHex,
} from "verdict-off-chain";
import { core } from "@meshsdk/core";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { checkAttestation } from "../attestor";
import {
  attestorInfoOf,
  checkAttestorRecord,
  loadAttestor,
  parseAttestorRecord,
  readResolutionTx,
  sortedWithdrawals,
} from "./attestor";
import liveTx from "./attestor.preprod-tx.json";
import { hexBytes, keyRewardAddress, scriptRewardAddress, testTxCbor } from "./attestor.testkit";

const h28 = (c: string) => c.repeat(56);
const h32 = (c: string) => c.repeat(64);

/** One hex digit changed. */
const flip = (h: string) => (h[0] === "0" ? "1" : "0") + h.slice(1);

const hasBlueprint = (() => {
  try {
    return hasBundledBlueprint();
  } catch {
    return false;
  }
})();

const POLICY = h28("5");
const TAG = "verdict-test";
const GROUP = dealSharing(new TextEncoder().encode("frontend attestor record test"), 2, 3);

/** A record exactly as the CLI's attest-deploy writes it. */
function record(policy = POLICY) {
  const s = blsAttestorScript(policy, GROUP.groupKey, networkTagHex(TAG), 0);
  return {
    network: "preprod",
    networkTag: TAG,
    threshold: 2,
    size: 3,
    groupKey: GROUP.groupKey,
    shareKeys: GROUP.shareKeys,
    hash: s.hash,
    rewardAddress: s.rewardAddress,
    dealerVersion: 2,
    txs: { register: h32("e") },
  };
}

let REC: ReturnType<typeof record>;

beforeAll(() => {
  if (hasBlueprint) REC = record();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("attestor record", () => {
  it.skipIf(!hasBlueprint)("accepts a record whose group key, network tag and outcome policy rebuild to its credential", () => {
    const c = checkAttestorRecord(REC, "preprod", POLICY);
    expect(c.ok ? "ok" : c.reason).toBe("ok");
    if (!c.ok) return;
    expect(c.attestor.record).toMatchObject({ threshold: 2, size: 3, networkTag: TAG, hash: REC.hash, registerTx: h32("e") });
    expect(attestorInfoOf(c.attestor, "deployments/preprod.attestor.json")).toMatchObject({
      groupKey: GROUP.groupKey,
      outcomePolicy: POLICY,
      rewardAddress: REC.rewardAddress,
      source: "deployments/preprod.attestor.json",
    });
  });

  it("treats a missing or malformed record as no group", () => {
    const ok = {
      network: "preprod",
      networkTag: TAG,
      threshold: 2,
      size: 3,
      groupKey: GROUP.groupKey,
      hash: h28("3"),
      rewardAddress: "stake_test1x",
    };
    expect(parseAttestorRecord(ok, "preprod").ok).toBe(true);
    expect(parseAttestorRecord(undefined, "preprod")).toEqual({ ok: false, reason: "no attestor record" });
    for (const raw of [
      null,
      "attestor",
      [],
      { ...ok, networkTag: "" },
      { ...ok, threshold: 4 }, // more than the size
      { ...ok, threshold: 0 },
      { ...ok, size: 2.5 },
      { ...ok, groupKey: GROUP.groupKey.slice(2) },
      { ...ok, groupKey: GROUP.groupKey.toUpperCase() },
      { ...ok, hash: "zz" },
      { ...ok, rewardAddress: 7 },
    ]) {
      expect(parseAttestorRecord(raw, "preprod").ok).toBe(false);
    }
    expect(parseAttestorRecord(ok, "preview")).toMatchObject({ ok: false, reason: /for preprod, not preview/ });
  });

  it.skipIf(!hasBlueprint)("ignores a tampered record", () => {
    const reason = (raw: unknown, policy: string | null = POLICY) => {
      const c = checkAttestorRecord(raw, "preprod", policy);
      return c.ok ? "ok" : c.reason;
    };
    expect(reason({ ...REC, hash: flip(REC.hash) })).toBe("the group's script does not match its recorded hash");
    expect(reason({ ...REC, rewardAddress: scriptRewardAddress(h28("3")) })).toBe(
      "the group's script does not match its recorded reward address",
    );
    // The key, the tag and the outcome policy are each part of the credential.
    const other = dealSharing(new TextEncoder().encode("another group"), 2, 3).groupKey;
    expect(reason({ ...REC, groupKey: other })).toMatch(/does not match its recorded hash/);
    expect(reason({ ...REC, networkTag: "verdict-mainnet" })).toMatch(/does not match its recorded hash/);
    expect(reason(REC, h28("6"))).toMatch(/does not match its recorded hash/);
    expect(reason(REC, null)).toMatch(/no deployment record/);
    expect(reason({ ...REC, groupKey: "00".repeat(96) })).toMatch(/could not be rebuilt|does not match/);
  });

  it.skipIf(!hasBlueprint)("loads quietly when there is no file and reports an unusable one", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    expect(loadAttestor(undefined, "preprod", POLICY)).toBeNull();
    expect(info).not.toHaveBeenCalled();
    expect(loadAttestor({ ...REC, hash: flip(REC.hash) }, "preprod", POLICY)).toBeNull();
    expect(info).toHaveBeenCalledWith(expect.stringMatching(/ignoring deployments\/preprod\.attestor\.json: the group's script/));
    expect(loadAttestor(REC, "preprod", POLICY)?.record.hash).toBe(REC.hash);
  });

  // The records the repository ships for preprod, when there are, must be usable by this build.
  const shipped = import.meta.glob<unknown>("../../../../deployments/preprod.attestor.json", { eager: true, import: "default" });
  const records = import.meta.glob<unknown>("../../../../deployments/preprod.json", { eager: true, import: "default" });
  const preprod = shipped["../../../../deployments/preprod.attestor.json"];
  const deployment = records["../../../../deployments/preprod.json"] as { hashes?: { outcome?: string } } | undefined;
  it.skipIf(preprod === undefined || deployment === undefined || !hasBlueprint)("accepts the repository's preprod attestor record", () => {
    const c = checkAttestorRecord(preprod, "preprod", deployment?.hashes?.outcome);
    expect(c.ok ? "ok" : c.reason).toBe("ok");
    // It names no dealer version, so its keeper deals it with version 1, as when it was registered.
    expect(preprod).not.toHaveProperty("dealerVersion");
  });

  // A proposal the preprod group made (./attestor.preprod-tx.json, as Koios serves it): built by Mesh, signed by 3 of 5.
  it.skipIf(preprod === undefined || deployment === undefined || !hasBlueprint)(
    "reads the preprod group's signature from its proposal on chain, and it checks against the record's group key",
    () => {
      const c = checkAttestorRecord(preprod, "preprod", deployment?.hashes?.outcome);
      if (!c.ok) throw new Error(c.reason);
      const info = attestorInfoOf(c.attestor, "deployments/preprod.attestor.json");
      const tx = core.Serialization.Transaction.fromCbor(core.Serialization.TxCBOR(liveTx.cbor));
      expect(String(tx.getId())).toBe(liveTx.txHash);
      const r = readResolutionTx(liveTx.cbor, info.rewardAddress);
      expect(r.step).toMatchObject({ kind: "ProposeResolution", outcome: "Yes" });
      expect(r.attestation.kind).toBe("bytes");
      if (r.attestation.kind !== "bytes") return;
      expect(r.attestation.hex).toHaveLength(96);
      const ev = { txHash: liveTx.txHash, signature: r.attestation.hex, outcome: "Yes" as const, reason: null };
      const yes = { type: "Proposed" as const, outcome: "Yes" as const, finalizeAfter: 0 };
      expect(checkAttestation(info, liveTx.marketId, yes, ev).status).toBe("valid");
      expect(checkAttestation(info, liveTx.marketId, { ...yes, outcome: "No" }, ev).status).toBe("invalid");
      expect(checkAttestation(info, h32("a"), yes, ev).status).toBe("invalid");
    },
  );
});

// ------------------------------------------------------------------ recognition

describe("attestor market recognition", () => {
  const market = (resolver: MarketDatum["resolver"]) => ({ resolver }) as MarketDatum;
  const group = { hash: h28("3") };

  it("recognises exactly a single script resolver naming the group's credential", () => {
    expect(isAttestedMarket(market({ kind: "single", credential: { kind: "script", hash: h28("3") } }), group)).toBe(true);
    expect(isAttestedMarket(market({ kind: "single", credential: { kind: "script", hash: h28("4") } }), group)).toBe(false);
    expect(isAttestedMarket(market({ kind: "single", credential: { kind: "key", hash: h28("3") } }), group)).toBe(false);
    const s = { kind: "script" as const, hash: h28("3") };
    expect(isAttestedMarket(market({ kind: "perOutcome", yes: s, no: s, void: s }), group)).toBe(false);
  });
});

// ------------------------------------------------------------------ resolution transactions

describe("reading a resolution transaction", () => {
  const SIG = "a1".repeat(48);
  const GROUP_HASH = h28("3");
  const REWARD = scriptRewardAddress(GROUP_HASH);
  // Ledger order of the withdrawals below: script 11.., script 33.. (the group), key 00...
  const OTHER_SCRIPT = scriptRewardAddress(h28("1"));
  const KEY = keyRewardAddress(h28("0"));

  it("orders withdrawals as the ledger does: scripts before keys, each by hash", () => {
    expect(sortedWithdrawals([KEY, REWARD, OTHER_SCRIPT])).toEqual([OTHER_SCRIPT, REWARD, KEY]);
  });

  it("finds the group's signature and the proposal among other redeemers", () => {
    const cbor = testTxCbor({
      // Ledger order: aa..#0 (wallet), bb..#1 (market).
      inputs: [
        { txHash: h32("b"), outputIndex: 1 },
        { txHash: h32("a"), outputIndex: 0 },
      ],
      spends: [{ index: 1, redeemer: { kind: "ProposeResolution", outcome: "No", outIx: 0 } }],
      withdrawals: [
        { account: KEY },
        { account: REWARD, index: 1, redeemer: hexBytes(SIG) },
        { account: OTHER_SCRIPT, index: 0, redeemer: hexBytes("ff".repeat(48)) },
      ],
    });
    expect(readResolutionTx(cbor, REWARD)).toEqual({
      step: { kind: "ProposeResolution", outcome: "No", outIx: 0 },
      spent: { txHash: h32("b"), outputIndex: 1 },
      attestation: { kind: "bytes", hex: SIG },
    });
    // Another group's reward address is not this one.
    expect(readResolutionTx(cbor, scriptRewardAddress(h28("4"))).attestation).toEqual({ kind: "none" });
  });

  it("follows a veto or a decision back to the market input it spent", () => {
    const veto = testTxCbor({
      inputs: [
        { txHash: h32("c"), outputIndex: 0 },
        { txHash: h32("7"), outputIndex: 2 },
      ],
      spends: [{ index: 0, redeemer: { kind: "Veto", outIx: 0 } }],
    });
    expect(readResolutionTx(veto, REWARD)).toEqual({
      step: { kind: "Veto", outIx: 0 },
      spent: { txHash: h32("7"), outputIndex: 2 },
      attestation: { kind: "none" },
    });
    const decide = testTxCbor({
      inputs: [{ txHash: h32("8"), outputIndex: 0 }],
      spends: [{ index: 0, redeemer: { kind: "Arbitrate", outcome: "Void", outIx: 0 } }],
    });
    expect(readResolutionTx(decide, REWARD).step).toEqual({ kind: "Arbitrate", outcome: "Void", outIx: 0 });
  });

  it("says when the group's withdrawal has no byte-string redeemer, and skips other scripts' spends", () => {
    const cbor = testTxCbor({
      inputs: [
        { txHash: h32("1"), outputIndex: 0 },
        { txHash: h32("2"), outputIndex: 0 },
      ],
      spends: [
        { index: 0, redeemer: { alternative: 9, fields: [] } }, // not an OutcomeSpend
        { index: 1, redeemer: { kind: "ProposeResolution", outcome: "Yes", outIx: 1 } },
      ],
      withdrawals: [{ account: REWARD, index: 0, redeemer: { alternative: 0, fields: [SIG] } }],
    });
    const r = readResolutionTx(cbor, REWARD);
    expect(r.attestation).toEqual({ kind: "notBytes" });
    expect(r.step).toEqual({ kind: "ProposeResolution", outcome: "Yes", outIx: 1 });
    expect(r.spent).toEqual({ txHash: h32("2"), outputIndex: 0 });
  });

  it("reads a transaction with no redeemers, and rejects what is not a transaction", () => {
    const plain = testTxCbor({ inputs: [{ txHash: h32("1"), outputIndex: 0 }] });
    expect(readResolutionTx(plain, REWARD)).toEqual({ step: null, spent: null, attestation: { kind: "none" } });
    expect(() => readResolutionTx("d87980", REWARD)).toThrow();
  });
});
