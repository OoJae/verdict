import { describe, expect, it } from "vitest";
import { accountMoved } from "./account";

describe("which account the wallet speaks for", () => {
  it("has moved when the change address or the network differs from what the page acts for", () => {
    const known = { address: "addr_test1a", networkId: 0 };
    expect(accountMoved(known, { address: "addr_test1a", networkId: 0 })).toBe(false);
    expect(accountMoved(known, { address: "addr_test1b", networkId: 0 })).toBe(true);
    expect(accountMoved(known, { address: "addr_test1a", networkId: 1 })).toBe(true);
    expect(accountMoved({ address: null, networkId: null }, { address: "addr_test1a", networkId: 0 })).toBe(true);
  });
});
