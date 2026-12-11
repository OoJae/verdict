// The attestation check: the group's signature against its key, for the
// market and the proposed outcome.

import { attestationMessage, combinePartials, dealSharing, partialSign } from "verdict-off-chain";
import { describe, expect, it } from "vitest";
import { checkAttestation, groupLabel, proposedOutcomeOf } from "./attestor";
import { DEMO_ATTESTATION_YES, DEMO_ATTESTOR_SEED, DEMO_OUTCOME_POLICY, demoAttestorInfo, demoMarketId } from "./mock/fixtures";
import type { AttestationEvidence, Outcome, Status } from "./types";

const h28 = (c: string) => c.repeat(56);
const h32 = (c: string) => c.repeat(64);

const GROUP = dealSharing(new TextEncoder().encode("frontend attestation check test"), 3, 5);
const INFO = { groupKey: GROUP.groupKey, networkTag: "verdict-test", outcomePolicy: h28("5") };
const MARKET = h32("a");

/** The group's signature of `outcome` on `marketId`, from attestors 2, 4 and 5. */
function sign(outcome: Outcome, marketId = MARKET, tag = INFO.networkTag): string {
  const msg = attestationMessage(tag, INFO.outcomePolicy, marketId, outcome);
  return combinePartials([2, 4, 5].map((i) => ({ index: i, signature: partialSign(GROUP.shares[i - 1]!, msg) })));
}

const proposed = (outcome: Outcome): Status => ({ type: "Proposed", outcome, finalizeAfter: 0 });
const ev = (signature: string | null, outcome: Outcome | null = null): AttestationEvidence => ({
  txHash: h32("1"),
  signature,
  outcome,
  reason: signature ? null : "no withdrawal",
});

describe("attestation check", () => {
  const YES = sign("Yes");

  it("accepts the group's signature of the proposed outcome on this market", () => {
    const c = checkAttestation(INFO, MARKET, proposed("Yes"), ev(YES, "Yes"));
    expect(c).toMatchObject({ status: "valid", outcome: "Yes", txHash: h32("1"), signature: YES, reason: null });
    expect(c.message).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects it for another outcome, another market, another network tag or another group", () => {
    expect(checkAttestation(INFO, MARKET, proposed("No"), ev(YES)).status).toBe("invalid");
    expect(checkAttestation(INFO, MARKET, { type: "Disputed", proposed: "Void", decideBy: 0 }, ev(YES)).status).toBe("invalid");
    expect(checkAttestation(INFO, h32("b"), proposed("Yes"), ev(YES)).status).toBe("invalid");
    expect(checkAttestation({ ...INFO, networkTag: "verdict-mainnet" }, MARKET, proposed("Yes"), ev(YES)).status).toBe("invalid");
    expect(checkAttestation(INFO, MARKET, proposed("Yes"), ev(sign("Yes", MARKET, "verdict-mainnet"))).status).toBe("invalid");
    const other = dealSharing(new TextEncoder().encode("another group"), 3, 5).groupKey;
    expect(checkAttestation({ ...INFO, groupKey: other }, MARKET, proposed("Yes"), ev(YES)).status).toBe("invalid");
  });

  it("rejects fewer partial signatures than the threshold", () => {
    const msg = attestationMessage(INFO.networkTag, INFO.outcomePolicy, MARKET, "Yes");
    const two = combinePartials([1, 2].map((i) => ({ index: i, signature: partialSign(GROUP.shares[i - 1]!, msg) })));
    expect(checkAttestation(INFO, MARKET, proposed("Yes"), ev(two)).status).toBe("invalid");
  });

  it("rejects a malformed signature without throwing", () => {
    for (const bad of ["zz", "00", YES.slice(2), YES + "00", "00".repeat(48), YES.toUpperCase().replace(/./, "Z")]) {
      expect(checkAttestation(INFO, MARKET, proposed("Yes"), ev(bad)).status).toBe("invalid");
    }
  });

  it("checks the proposing transaction's outcome once the guardian has decided", () => {
    const decided: Status = { type: "Decided", outcome: "No" };
    expect(checkAttestation(INFO, MARKET, decided, ev(YES, "Yes"))).toMatchObject({ status: "valid", outcome: "Yes" });
    expect(checkAttestation(INFO, MARKET, decided, ev(YES, null))).toMatchObject({ status: "unchecked" });
  });

  it("says why nothing was checked", () => {
    expect(checkAttestation(INFO, MARKET, { type: "Open" }, null).status).toBe("unproposed");
    expect(checkAttestation(INFO, MARKET, proposed("Yes"), ev(null))).toMatchObject({ status: "unchecked", reason: "no withdrawal" });
    expect(checkAttestation(INFO, MARKET, proposed("Yes"), null)).toMatchObject({ status: "unchecked", reason: "no signature was read" });
  });

  it("names the proposed outcome from the status, and the group's size", () => {
    expect(proposedOutcomeOf(proposed("Void"))).toBe("Void");
    expect(proposedOutcomeOf({ type: "Disputed", proposed: "No", decideBy: 0 })).toBe("No");
    expect(proposedOutcomeOf({ type: "Decided", outcome: "Yes" })).toBeNull();
    expect(groupLabel({ threshold: 3, size: 5 })).toBe("3 of 5");
  });
});

describe("demo attestor group", () => {
  it("is the group dealt from its public seed, and its signature of Yes on the demo market checks", () => {
    const info = demoAttestorInfo();
    const dealt = dealSharing(new TextEncoder().encode(DEMO_ATTESTOR_SEED), info.threshold, info.size);
    expect(info.groupKey).toBe(dealt.groupKey);
    expect(info.outcomePolicy).toBe(DEMO_OUTCOME_POLICY);
    const id = demoMarketId("attested");
    expect(checkAttestation(info, id, proposed("Yes"), ev(DEMO_ATTESTATION_YES)).status).toBe("valid");
    expect(checkAttestation(info, id, proposed("No"), ev(DEMO_ATTESTATION_YES)).status).toBe("invalid");
  });
});
