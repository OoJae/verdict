import { describe, expect, it } from "vitest";
import source from "./public/hash-redirect.js?raw";

/** Runs the landing's head script against a stand-in location and returns where it sent the page, if anywhere. */
function redirectFrom(search: string, hash: string): string | null {
  let to: string | null = null;
  const location = { search, hash, replace: (url: string) => void (to = url) };
  new Function("location", source)(location);
  return to;
}

describe("the old-link redirect", () => {
  it("sends the app's old hash routes on the site root to /app/", () => {
    expect(redirectFrom("", "#/")).toBe("/app/#/");
    expect(redirectFrom("", "#/protocol")).toBe("/app/#/protocol");
    expect(redirectFrom("", "#/market/abc123")).toBe("/app/#/market/abc123");
  });

  it("keeps the query, so an old demo link still opens the demo", () => {
    expect(redirectFrom("?demo=1", "#/")).toBe("/app/?demo=1#/");
  });

  it("leaves the landing's own anchors alone", () => {
    expect(redirectFrom("", "")).toBeNull();
    expect(redirectFrom("", "#settle")).toBeNull();
    expect(redirectFrom("", "#landing")).toBeNull();
  });
});
