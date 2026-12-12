import { describe, expect, it } from "vitest";
import source from "./public/hash-redirect.js?raw";

/** Runs the landing's head script against a stand-in location; returns where it sent the page (if anywhere) and a way to change the hash. */
function load(search: string, hash: string) {
  const sent: string[] = [];
  const listeners: (() => void)[] = [];
  const location = { search, hash, replace: (url: string) => void sent.push(url) };
  new Function("location", "addEventListener", source)(location, (type: string, fn: () => void) => {
    if (type === "hashchange") listeners.push(fn);
  });
  const goTo = (next: string) => {
    location.hash = next;
    for (const fn of listeners) fn();
  };
  return { sent, goTo };
}
const redirectFrom = (search: string, hash: string) => load(search, hash).sent[0] ?? null;

describe("the old-link redirect", () => {
  it("sends the app's old hash routes on the site root to /app/", () => {
    expect(redirectFrom("", "#/")).toBe("/app/#/");
    expect(redirectFrom("", "#/protocol")).toBe("/app/#/protocol");
    expect(redirectFrom("", "#/market/abc123")).toBe("/app/#/market/abc123");
  });

  it("keeps the query, so an old demo link still opens the demo", () => {
    expect(redirectFrom("?demo=1", "#/")).toBe("/app/?demo=1#/");
  });

  it("sends an old demo link without a hash to the app's demo", () => {
    expect(redirectFrom("?demo=1", "")).toBe("/app/?demo=1");
    expect(redirectFrom("?demo", "")).toBe("/app/?demo");
    expect(redirectFrom("?ref=x&demo=1", "")).toBe("/app/?ref=x&demo=1");
    expect(redirectFrom("?demonstrate=1", "")).toBeNull();
  });

  it("follows an old link opened while the landing page is already showing", () => {
    const page = load("", "");
    expect(page.sent).toEqual([]);
    page.goTo("#settle");
    expect(page.sent).toEqual([]);
    page.goTo("#/protocol");
    expect(page.sent).toEqual(["/app/#/protocol"]);
  });

  it("leaves the landing's own anchors alone", () => {
    expect(redirectFrom("", "")).toBeNull();
    expect(redirectFrom("", "#settle")).toBeNull();
    expect(redirectFrom("", "#landing")).toBeNull();
  });
});
