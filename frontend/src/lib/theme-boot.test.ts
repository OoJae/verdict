import { describe, expect, it } from "vitest";
import source from "../../public/theme-boot.js?raw";

/** Runs the boot screen's theme script against a stand-in storage and root element; returns the data-theme it set. */
function themeFrom(saved: string | null | Error): string | null {
  let set: string | null = null;
  const localStorage = {
    getItem: () => {
      if (saved instanceof Error) throw saved;
      return saved;
    },
  };
  const document = { documentElement: { setAttribute: (name: string, value: string) => void (name === "data-theme" && (set = value)) } };
  new Function("localStorage", "document", source)(localStorage, document);
  return set;
}

describe("the boot screen's theme", () => {
  it("applies a saved light or dark theme before the app's script runs", () => {
    expect(themeFrom("light")).toBe("light");
    expect(themeFrom("dark")).toBe("dark");
  });

  it("leaves the system's scheme for Auto, nothing saved, junk or blocked storage", () => {
    expect(themeFrom("system")).toBeNull();
    expect(themeFrom(null)).toBeNull();
    expect(themeFrom("sepia")).toBeNull();
    expect(themeFrom(new Error("SecurityError"))).toBeNull();
  });
});
