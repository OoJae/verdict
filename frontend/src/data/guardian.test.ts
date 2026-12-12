import { adaUsdQuestion, adaUsdTerms } from "verdict-off-chain";
import { describe, expect, it } from "vitest";

import preprod from "../../../deployments/preprod.json";
import preprodDispute from "../../../deployments/preprod.dispute.json";
import { challengeOf, finalityText, guardianLabel, guardianOf, type KnownGuardians } from "./guardian";
import type { DisputeInfo } from "./types";

const dispute: DisputeInfo = {
  bond: BigInt(preprodDispute.bond),
  hash: preprodDispute.hash,
  address: preprodDispute.address,
  arbiter: { type: "Script", hash: preprodDispute.arbiter.hash },
  arbiterLabel: "2-of-3 guardian multisig",
  registerTx: preprodDispute.txs.register,
  source: "deployments/preprod.dispute.json",
};
const known: KnownGuardians = {
  multisig: { hash: preprod.hashes.gNs, threshold: preprod.params.guardian.threshold, size: preprod.params.guardian.keys.length },
  dispute,
};

describe("the live config's guardian", () => {
  it("is the dispute script on preprod now: anyone disputes with a 50 ADA bond, and the question names open disputes", () => {
    const g = guardianOf({ type: "Script", hash: preprodDispute.hash }, known);
    expect(g).toEqual({ kind: "dispute", bond: 50_000_000n, arbiterLabel: "2-of-3 guardian multisig" });
    expect(guardianLabel(g)).toBe("open disputes, 50.00 ADA bond");
    expect(finalityText(g)).toBe(
      "A proposal becomes final after the challenge window unless someone disputes it by locking 50.00 ADA; the arbiter (2-of-3 guardian multisig) then decides.",
    );
    expect(challengeOf(g)).toBe("dispute");
    const q = adaUsdQuestion("0.4500", Date.parse("2026-12-20T12:00:00Z"), challengeOf(g));
    expect(q.description).toMatch(/anyone may dispute a wrong proposal by locking a bond/);
    expect(adaUsdTerms(q)).not.toBeNull();
  });

  it("is the guardian multisig, which vetoes, on markets opened before open disputes", () => {
    const g = guardianOf({ type: "Script", hash: preprod.hashes.gNs }, known);
    expect(g).toEqual({ kind: "multisig", label: "2-of-3 guardian multisig" });
    expect(guardianLabel(g)).toBe("2-of-3 guardian multisig");
    expect(finalityText(g)).toMatch(/unless the guardian \(2-of-3 guardian multisig\) vetoes it\.$/);
    expect(challengeOf(g)).toBe("veto");
  });

  it("is unknown when this build knows neither, or the hash belongs to a key", () => {
    expect(guardianOf({ type: "Script", hash: "ab".repeat(28) }, known)).toEqual({ kind: "unknown" });
    expect(guardianOf({ type: "VerificationKey", hash: preprodDispute.hash }, known)).toEqual({ kind: "unknown" });
    expect(guardianOf({ type: "Script", hash: preprodDispute.hash }, { multisig: known.multisig })).toEqual({ kind: "unknown" });
    expect(challengeOf({ kind: "unknown" })).toBe("veto");
  });
});
