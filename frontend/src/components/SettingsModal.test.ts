// The provider settings offer Koios only where this build can read it.

import { describe, expect, it } from "vitest";

import { offeredKinds, orderText } from "./SettingsModal";

describe("the provider settings", () => {
  it("leaves Koios out, and does not name it as the fallback, without this server's Koios proxy", () => {
    expect(offeredKinds(false, null)).toEqual(["blockfrost-url", "blockfrost"]);
    expect(orderText(false, "preprod")).not.toMatch(/Koios/);
    expect(orderText(false, "preprod")).not.toMatch(/VITE_/);
  });

  it("keeps Koios when it is the saved choice, so the saved setting stays visible", () => {
    expect(offeredKinds(false, "koios")).toContain("koios");
  });

  it("offers Koios, and names keyless Koios as the fallback, with the proxy", () => {
    expect(offeredKinds(true, null)).toContain("koios");
    expect(orderText(true, "preprod")).toBe(
      "Reads and submissions go through one provider: a key saved here, else the provider this site was built with, else public keyless Koios (preprod).",
    );
  });
});
