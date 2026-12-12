import { describe, expect, it } from "vitest";
import { plutusAddressToBech32 } from "verdict-off-chain";
import { freshPoolLovelace } from "./deposit";

const key = (c: string, stake: boolean) =>
  plutusAddressToBech32({ payment: { kind: "key", hash: c.repeat(56) }, stake: stake ? { kind: "key", hash: "e".repeat(56) } : null }, 0);
const pool = plutusAddressToBech32({ payment: { kind: "script", hash: "1".repeat(56) }, stake: null }, 0);

const datum = (feeAddress: string, creator: string) => ({
  marketId: "ab".repeat(32),
  collateral: { policy: "cd".repeat(28), name: "74555344" },
  claimDeadline: 1_830_000_000_000,
  feeAddress,
  creator,
  creatorShareBps: 3000,
});

describe("the ADA deposit of a new pool", () => {
  it("is the ledger minimum for the pool output: about 1.5 to 2.5 ADA", () => {
    const v = freshPoolLovelace(datum(key("a", false), key("b", false)), 20_100_000n, pool)!;
    expect(v).toBeGreaterThan(1_000_000n);
    expect(v).toBeLessThan(3_000_000n);
    // (160 + bytes) * 4310: a whole number of 4310s.
    expect(v % 4310n).toBe(0n);
  });

  it("grows with longer addresses in the datum", () => {
    const short = freshPoolLovelace(datum(key("a", false), key("b", false)), 20_100_000n, pool)!;
    const long = freshPoolLovelace(datum(key("a", true), key("b", true)), 20_100_000n, pool)!;
    expect(long).toBeGreaterThan(short);
  });

  it("estimates with stand-ins when an address cannot be read", () => {
    const real = freshPoolLovelace(datum(key("a", true), key("b", true)), 20_100_000n, pool)!;
    const stand = freshPoolLovelace(datum("addr_test1_demo", "nope"), 20_100_000n, undefined)!;
    expect(stand).toBe(real);
  });
});
