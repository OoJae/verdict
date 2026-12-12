import { describe, expect, it } from "vitest";
import { DEMO_KEY, demoHref, demoParam, pageDataMode, resolveDataMode, type DemoStore } from "./mode";

/** A tab's sessionStorage. */
function tab(initial: Record<string, string> = {}): DemoStore & { items: Map<string, string> } {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (k) => items.get(k) ?? null,
    setItem: (k, v) => void items.set(k, v),
    removeItem: (k) => void items.delete(k),
  };
}

describe("build data mode", () => {
  it("follows VITE_DATA, else reads the chain when a deployment is bundled", () => {
    expect(resolveDataMode("mock", true)).toBe("mock");
    expect(resolveDataMode(" Chain ", false)).toBe("chain");
    expect(resolveDataMode(undefined, true)).toBe("chain");
    expect(resolveDataMode("", false)).toBe("mock");
  });
});

describe("demo switch", () => {
  it("reads ?demo= as on, off, or nothing", () => {
    for (const s of ["?demo=1", "?demo=true", "?x=2&demo=on", "?demo"]) expect(demoParam(s), s).toBe(true);
    for (const s of ["?demo=0", "?demo=false", "?demo=off"]) expect(demoParam(s), s).toBe(false);
    for (const s of ["", "?x=1", "?demo=maybe", undefined]) expect(demoParam(s), String(s)).toBeNull();
  });

  it("reads the chain by default", () => {
    expect(pageDataMode("chain", "", tab())).toBe("chain");
    expect(pageDataMode("chain", undefined, null)).toBe("chain");
  });

  it("serves the demo for ?demo=1 and remembers it in this tab until ?demo=0", () => {
    const store = tab();
    expect(pageDataMode("chain", "?demo=1", store)).toBe("mock");
    expect(store.items.get(DEMO_KEY)).toBe("1");
    expect(pageDataMode("chain", "", store)).toBe("mock"); // a later page load in the same tab
    expect(pageDataMode("chain", "", tab())).toBe("chain"); // another tab
    expect(pageDataMode("chain", "?demo=0", store)).toBe("chain");
    expect(store.items.has(DEMO_KEY)).toBe(false);
    expect(pageDataMode("chain", "", store)).toBe("chain");
  });

  it("leaves a demo build as it is, whatever the URL says", () => {
    const store = tab();
    expect(pageDataMode("mock", "?demo=0", store)).toBe("mock");
    expect(pageDataMode("mock", "", store)).toBe("mock");
    expect(store.items.size).toBe(0);
  });

  it("lets the URL decide when storage is blocked", () => {
    const blocked: DemoStore = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("SecurityError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(pageDataMode("chain", "?demo=1", blocked)).toBe("mock");
    expect(pageDataMode("chain", "?demo=0", blocked)).toBe("chain");
    expect(pageDataMode("chain", "", blocked)).toBe("chain");
  });

  it("builds the links in and out of the demo on the same page, but a market's page becomes the list", () => {
    const at = "https://verdict.example/";
    expect(demoHref(`${at}#/portfolio`, true)).toBe(`${at}?demo=1#/portfolio`);
    expect(demoHref(`${at}?demo=1#/protocol`, null)).toBe(`${at}#/protocol`);
    expect(demoHref(`${at}?demo=1`, false)).toBe(`${at}?demo=0`);
    expect(demoHref(`${at}?ref=x&demo=1#/create`, null)).toBe(`${at}?ref=x#/create`);
    expect(demoHref(`${at}#/market/abcd`, true)).toBe(`${at}?demo=1#/`);
    expect(demoHref(`${at}?demo=1#/market/abcd`, null)).toBe(`${at}#/`);
  });
});
