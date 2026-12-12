import { describe, expect, it } from "vitest";
import { installStorageFallback, memoryStorage, readItem, storageOf, writeItem } from "./storage";

/** A window whose storage getters throw, as Chrome's does with all site data blocked. */
function blockedWindow(): Record<string, unknown> {
  const w: Record<string, unknown> = {};
  for (const k of ["localStorage", "sessionStorage"]) {
    Object.defineProperty(w, k, {
      configurable: true,
      get() {
        throw new Error("SecurityError: The operation is insecure.");
      },
    });
  }
  return w;
}

describe("storage that never throws", () => {
  it("keeps values in memory like a Storage", () => {
    const s = memoryStorage();
    s.setItem("a", "1");
    s.setItem("b", "2");
    expect([s.getItem("a"), s.getItem("missing"), s.length, s.key(1)]).toEqual(["1", null, 2, "b"]);
    s.removeItem("a");
    expect(s.getItem("a")).toBeNull();
    s.clear();
    expect(s.length).toBe(0);
  });

  it("reports blocked storage as missing instead of throwing", () => {
    expect(storageOf("localStorage", blockedWindow())).toBeUndefined();
    expect(storageOf("localStorage", undefined)).toBeUndefined();
    const ok = { localStorage: memoryStorage() };
    expect(storageOf("localStorage", ok)).toBe(ok.localStorage);
    // A storage object that throws when used counts as blocked too.
    const broken = { localStorage: { getItem: () => { throw new Error("denied"); } } };
    expect(storageOf("localStorage", broken)).toBeUndefined();
  });

  it("reads and writes nothing, quietly, where there is no window", () => {
    expect(readItem("verdict.theme")).toBeNull();
    expect(() => writeItem("verdict.theme", "dark")).not.toThrow();
    expect(() => writeItem("verdict.theme", null)).not.toThrow();
  });

  it("puts an in-memory storage in place of a blocked one, so direct reads keep working", () => {
    const w = blockedWindow();
    expect(installStorageFallback(w)).toBe(true);
    const ls = w.localStorage as Storage;
    ls.setItem("verdict.wallet", "lace");
    expect(ls.getItem("verdict.wallet")).toBe("lace");
    expect((w.sessionStorage as Storage).getItem("x")).toBeNull();
    // Working storage is left alone.
    const fine = { localStorage: memoryStorage(), sessionStorage: memoryStorage() };
    const before = fine.localStorage;
    expect(installStorageFallback(fine)).toBe(false);
    expect(fine.localStorage).toBe(before);
    expect(installStorageFallback(undefined)).toBe(false);
  });
});
