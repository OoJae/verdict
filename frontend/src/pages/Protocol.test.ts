import { describe, expect, it } from "vitest";

import preprod from "../../../deployments/preprod.json";
import preprodDispute from "../../../deployments/preprod.dispute.json";
import type { DisputeInfo } from "../data/types";
import { guardianText, minUnitText } from "./Protocol";

const dispute: DisputeInfo = {
  bond: 50_000_000n,
  hash: preprodDispute.hash,
  address: preprodDispute.address,
  arbiter: { type: "Script", hash: preprodDispute.arbiter.hash },
  arbiterLabel: "2-of-3 guardian multisig",
  registerTx: preprodDispute.txs.register,
  source: "deployments/preprod.dispute.json",
};
const multisig = { hash: preprod.hashes.gNs, threshold: 2, size: 3 };

describe("the configuration table", () => {
  it("names the guardian: open disputes with their bond, or the multisig, beside its hash", () => {
    expect(guardianText({ type: "Script", hash: preprodDispute.hash }, { multisig, dispute })).toBe(
      "open disputes, 50.00 ADA bond · Script 2298c080…779be8",
    );
    expect(guardianText({ type: "Script", hash: preprod.hashes.gNs }, { multisig, dispute })).toBe(
      "2-of-3 guardian multisig · Script 09d55433…ae2862",
    );
    expect(guardianText({ type: "Script", hash: "ab".repeat(28) }, { multisig, dispute })).toBe("Script abababab…ababab");
  });

  it("states the minimum unit in each allowed collateral", () => {
    const tusd = { policy: preprod.tusdUnit.slice(0, 56), name: "74555344" };
    const usdcx = { policy: "31dde3db".padEnd(56, "0"), name: "5553444378" };
    expect(minUnitText({ minUnit: 1_000_000n, allowedCollateral: [tusd, usdcx] })).toBe("1.00 tUSD or 1.00 USDCx");
    expect(minUnitText({ minUnit: 1_000_000n, allowedCollateral: [tusd] })).toBe("1.00 tUSD");
  });
});
