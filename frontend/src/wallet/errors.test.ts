import { describe, expect, it } from "vitest";
import { ACCOUNT_CHANGED, friendlyWalletError, isAccountChange, walletErrorCode } from "./errors";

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

  it("says the account changed, and drops a provider answer's headers", () => {
    expect(isAccountChange({ code: -4, info: "account changed" })).toBe(true);
    expect(isAccountChange(new Error('[BrowserWallet] An error occurred during getUtxos: {"code":-4,"info":"x"}'))).toBe(true);
    expect(isAccountChange({ code: -3, info: "refused" })).toBe(false);
    expect(friendlyWalletError({ code: -4, info: "account changed" }, "read")).toBe(ACCOUNT_CHANGED);
    const thrown = JSON.stringify({ data: { message: "upstream trouble" }, headers: { "x-request-id": "abc" }, status: 502 });
    expect(friendlyWalletError(thrown, "submit")).toBe("upstream trouble (HTTP 502)");
  });
});
