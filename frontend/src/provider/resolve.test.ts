import { describe, expect, it } from "vitest";
import {
  detectKind,
  describeProvider,
  loadStored,
  maskUrl,
  normaliseBlockfrostUrl,
  resolveProvider,
  validateStored,
} from "./resolve";

const DEMETER = "https://dmtr_blockfrost1abcdefghijklmnopqrstuvwxyz0123.cardano-preprod.blockfrost-m1.dmtr.host/api/v0";

describe("resolveProvider", () => {
  it("defaults to keyless Koios", () => {
    expect(resolveProvider(null, {}, "preprod")).toEqual({
      kind: "koios",
      token: null,
      source: "default",
      network: "preprod",
    });
  });

  it("env order: Blockfrost URL, then project id, then Koios token", () => {
    const all = {
      VITE_BLOCKFROST_URL: DEMETER,
      VITE_BLOCKFROST_PROJECT_ID: "preprodABCDEFGHIJKLMNOPQRSTUVWXYZ012345",
      VITE_KOIOS_TOKEN: "tok",
    };
    expect(resolveProvider(null, all, "preprod")).toMatchObject({ kind: "blockfrost-url", url: DEMETER, source: "env" });
    expect(resolveProvider(null, { ...all, VITE_BLOCKFROST_URL: "" }, "preprod")).toMatchObject({
      kind: "blockfrost",
      source: "env",
    });
    expect(resolveProvider(null, { VITE_KOIOS_TOKEN: " tok " }, "preprod")).toMatchObject({
      kind: "koios",
      token: "tok",
      source: "env",
    });
  });

  it("settings win over env", () => {
    const c = resolveProvider({ kind: "koios", value: "" }, { VITE_BLOCKFROST_URL: DEMETER }, "preprod");
    expect(c).toMatchObject({ kind: "koios", token: null, source: "settings" });
  });

  it("invalid settings fall back to env", () => {
    const c = resolveProvider({ kind: "blockfrost", value: "mainnetXYZ" }, { VITE_KOIOS_TOKEN: "t" }, "preprod");
    expect(c).toMatchObject({ kind: "koios", source: "env" });
  });
});

describe("helpers", () => {
  it("detects the kind of a pasted value", () => {
    expect(detectKind(DEMETER)).toBe("blockfrost-url");
    expect(detectKind("preprodABCDEFGHIJKLMNOPQRSTUVWXYZ012345")).toBe("blockfrost");
    expect(detectKind("eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl")).toBe("koios");
    expect(detectKind("")).toBeNull();
  });

  it("normalises Blockfrost URLs", () => {
    expect(normaliseBlockfrostUrl(DEMETER + "/")).toBe(DEMETER);
    expect(normaliseBlockfrostUrl("https://bf.example.com")).toBe("https://bf.example.com/api/v0");
  });

  it("rejects wrong-network entries", () => {
    expect(validateStored({ kind: "blockfrost", value: "mainnetABC" }, "preprod")).toMatch(/preprod/);
    expect(
      validateStored({ kind: "blockfrost-url", value: "https://k.cardano-mainnet.blockfrost-m1.dmtr.host/api/v0" }, "preprod"),
    ).toMatch(/mainnet/);
    expect(validateStored({ kind: "blockfrost-url", value: DEMETER }, "preprod")).toBeNull();
    expect(validateStored({ kind: "blockfrost-url", value: "http://example.com" }, "preprod")).toMatch(/https/);
  });

  it("never displays the key", () => {
    expect(maskUrl(DEMETER)).not.toContain("abcdefghijklmnop");
    expect(describeProvider(resolveProvider({ kind: "blockfrost-url", value: DEMETER }, {}, "preprod"))).not.toContain(
      "abcdefghijklmnop",
    );
  });

  it("loads stored settings defensively", () => {
    const s = (v: string | null) => ({ getItem: () => v });
    expect(loadStored(s(null))).toBeNull();
    expect(loadStored(s("not json"))).toBeNull();
    expect(loadStored(s('{"kind":"other","value":"x"}'))).toBeNull();
    expect(loadStored(s('{"kind":"koios","value":""}'))).toEqual({ kind: "koios", value: "" });
  });
});
