import { hostedResolver } from "verdict-off-chain";
import { beforeAll, describe, expect, it, vi } from "vitest";

import record from "../../../../deployments/preprod.keeper.json";
import { checkKeeperRecord, isKeeperResolver, keeperInfoOf, loadKeeper } from "./keeper";

const KEY = "06e36774483037ed653225994be834886c0ff295b885c491e2f6bed3";

beforeAll(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
});

describe("the keeper record", () => {
  it("accepts the committed preprod record: its resolver rebuilds from its key hash", () => {
    const c = checkKeeperRecord(record, "preprod");
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(c.keeper.keyHash).toBe(KEY);
    expect(c.keeper.hash).toBe(hostedResolver(KEY).hash);
    expect(c.keeper.hash).toBe(record.resolver.hash);
    expect(c.keeper.runs).toBe("https://github.com/OoJae/verdict/actions/workflows/keeper.yml");
    expect(c.keeper.markets).toContain("4931902ddb17cd93605c227d7ba4b4a1fe9522499ac9fd5d7b2b680f71663937");
  });

  it("refuses a record whose resolver hash or reward address is not the one its key derives", () => {
    const other = hostedResolver("ab".repeat(28));
    for (const resolver of [
      { ...record.resolver, hash: other.hash },
      { ...record.resolver, rewardAddress: other.rewardAddress },
    ]) {
      const c = checkKeeperRecord({ ...record, resolver }, "preprod");
      expect(c).toEqual({ ok: false, reason: "the keeper's resolver credential is not the one its key hash derives" });
    }
    // A key hash swapped under a recorded resolver: the resolver no longer matches.
    expect(checkKeeperRecord({ ...record, keyHash: "ab".repeat(28) }, "preprod").ok).toBe(false);
  });

  it("refuses the placeholder, another network and malformed fields", () => {
    expect(checkKeeperRecord({ network: "preprod", keyHash: null, address: null, resolver: null }, "preprod")).toMatchObject({ ok: false, reason: /placeholder/ });
    expect(checkKeeperRecord(record, "preview")).toMatchObject({ ok: false, reason: /for preprod, not preview/ });
    expect(checkKeeperRecord({ ...record, keyHash: "xyz" }, "preprod")).toMatchObject({ ok: false, reason: /malformed/ });
    expect(checkKeeperRecord({ ...record, resolver: null }, "preprod")).toMatchObject({ ok: false, reason: /no resolver/ });
    expect(checkKeeperRecord("nope", "preprod").ok).toBe(false);
    expect(loadKeeper(undefined, "preprod")).toBeNull();
    expect(loadKeeper({ ...record, resolver: { ...record.resolver, hash: "00".repeat(28) } }, "preprod")).toBeNull();
  });

  it("keeps only an https runs link and well-formed market ids", () => {
    const c = checkKeeperRecord({ ...record, runs: "javascript:alert(1)", markets: ["xx", record.markets[0], 7] }, "preprod");
    expect(c.ok && c.keeper.runs).toBeNull();
    expect(c.ok && c.keeper.markets).toEqual([record.markets[0]]);
  });

  it("recognises a market only by its single script resolver with the keeper's hash", () => {
    const k = loadKeeper(record, "preprod")!;
    expect(isKeeperResolver({ type: "Single", credential: { type: "Script", hash: k.hash } }, k)).toBe(true);
    // The same hash as a key, another script, or one outcome of a per-outcome resolver is not the keeper.
    expect(isKeeperResolver({ type: "Single", credential: { type: "VerificationKey", hash: k.hash } }, k)).toBe(false);
    expect(isKeeperResolver({ type: "Single", credential: { type: "Script", hash: "00".repeat(28) } }, k)).toBe(false);
    const s = { type: "Script" as const, hash: k.hash };
    expect(isKeeperResolver({ type: "PerOutcome", yes: s, no: s, void: s }, k)).toBe(false);
    expect(keeperInfoOf(k, record.markets[0]!, "deployments/preprod.keeper.json").recorded).toBe(true);
    expect(keeperInfoOf(k, "00".repeat(32), "deployments/preprod.keeper.json").recorded).toBe(false);
  });
});
