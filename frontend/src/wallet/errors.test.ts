import { describe, expect, it } from "vitest";
import { friendlyWalletError, walletErrorCode } from "./errors";

describe("wallet errors", () => {
  it("reads the CIP-30 code from objects and Mesh-wrapped messages", () => {
    expect(walletErrorCode({ code: -3, info: "user declined" })).toBe(-3);
    expect(walletErrorCode(new Error('[BrowserWallet] An error occurred during enable: {"code":-3,"info":"x"}'))).toBe(-3);
    expect(walletErrorCode(new Error("plain"))).toBeNull();
  });

  it("maps common cases", () => {
    expect(friendlyWalletError({ code: -3, info: "refused" })).toMatch(/declined/);
    expect(friendlyWalletError({ code: 2, info: "user declined to sign" }, "sign")).toMatch(/declined/);
    expect(friendlyWalletError(new Error("BadInputsUTxO"), "submit")).toMatch(/already spent/);
  });
});
