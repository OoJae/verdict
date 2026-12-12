// The dispute record (deployments/<network>.dispute.json): it is used only when
// the dispute script rebuilt from the outcome policy, the arbiter and the bond
// has the hash and addresses the record names.

import { hasBundledBlueprint } from "verdict-off-chain";
import { afterEach, describe, expect, it, vi } from "vitest";
import preprodDeployment from "../../../../deployments/preprod.json";
import preprodDispute from "../../../../deployments/preprod.dispute.json";
import { checkDisputeRecord, disputeInfoOf, loadDispute } from "./dispute";

const hasBlueprint = (() => {
  try {
    return hasBundledBlueprint();
  } catch {
    return false;
  }
})();

const OUTCOME = preprodDeployment.hashes.outcome;
/** One hex digit changed. */
const flip = (h: string) => (h[0] === "0" ? "1" : "0") + h.slice(1);
const copy = () => JSON.parse(JSON.stringify(preprodDispute)) as Record<string, unknown>;

describe.skipIf(!hasBlueprint)("the dispute record", () => {
  afterEach(() => vi.restoreAllMocks());

  it("accepts the preprod record: its script rebuilds to the recorded hash and addresses", () => {
    const c = checkDisputeRecord(preprodDispute, "preprod", OUTCOME);
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(c.dispute.record.hash).toBe(preprodDispute.hash);
    expect(c.dispute.record.bond).toBe(50_000_000n);
    expect(c.dispute.record.registerTx).toBe(preprodDispute.txs.register);
    const info = disputeInfoOf(c.dispute, "2-of-3 guardian multisig", "deployments/preprod.dispute.json");
    expect(info.arbiterLabel).toBe("2-of-3 guardian multisig");
    expect(info.bond).toBe(50_000_000n);
  });

  it("refuses a record whose bond, arbiter or hash was changed", () => {
    const bond = { ...copy(), bond: "40000000" };
    expect(checkDisputeRecord(bond, "preprod", OUTCOME)).toEqual({ ok: false, reason: "the dispute script does not match its record" });
    const arbiter = copy();
    arbiter.arbiter = { kind: "script", hash: flip(preprodDispute.arbiter.hash) };
    expect(checkDisputeRecord(arbiter, "preprod", OUTCOME).ok).toBe(false);
    const hash = { ...copy(), hash: flip(preprodDispute.hash) };
    expect(checkDisputeRecord(hash, "preprod", OUTCOME).ok).toBe(false);
  });

  it("refuses a record for another network or outcome policy", () => {
    expect(checkDisputeRecord(preprodDispute, "preview", OUTCOME)).toMatchObject({ ok: false, reason: expect.stringMatching(/for preprod, not preview/) });
    expect(checkDisputeRecord(preprodDispute, "preprod", flip(OUTCOME)).ok).toBe(false);
    expect(checkDisputeRecord(preprodDispute, "preprod", null)).toMatchObject({ ok: false, reason: expect.stringMatching(/outcome policy/) });
  });

  it("refuses malformed fields before rebuilding anything", () => {
    for (const bad of [null, [], "x", { ...copy(), bond: "-1" }, { ...copy(), bond: 50_000_000 }, { ...copy(), arbiter: { kind: "key", hash: "zz" } }]) {
      expect(checkDisputeRecord(bad, "preprod", OUTCOME).ok).toBe(false);
    }
  });

  it("loads nothing without a record, and reports an unusable one once on the console", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    expect(loadDispute(undefined, "preprod", OUTCOME)).toBeNull();
    expect(info).not.toHaveBeenCalled();
    expect(loadDispute({ ...copy(), bond: "1" }, "preprod", OUTCOME)).toBeNull();
    expect(info).toHaveBeenCalledTimes(1);
    expect(loadDispute(preprodDispute, "preprod", OUTCOME)?.record.hash).toBe(preprodDispute.hash);
  });
});
