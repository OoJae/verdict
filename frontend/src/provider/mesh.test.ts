import { describe, expect, it } from "vitest";

import { createMeshProvider, describeProviderError, isOwnProxy, PROXY_BROWSER_MESSAGE } from "./mesh";
import type { ProviderChoice } from "./resolve";

describe("the provider", () => {
  it("lists a script's UTxOs by payment credential, which the DAO's polls need", () => {
    const choices: ProviderChoice[] = [
      { kind: "blockfrost-url", url: "https://example.org/chain/api/v0", source: "env", network: "preprod" },
      { kind: "koios", token: null, source: "default", network: "preprod" },
    ];
    for (const c of choices) {
      expect(typeof (createMeshProvider(c) as unknown as { fetchScriptUTxOs?: unknown }).fetchScriptUTxOs).toBe("function");
    }
  });
});

const httpError = (status: number, data: unknown) =>
  Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });

const meshThrown = (status: number, data: unknown) =>
  JSON.stringify({ data, headers: { "x-vercel-id": "lhr1::iad1::abcde-1797040444687-fadad56b4d93", date: "Sat, 12 Dec 2026" }, status });

describe("provider errors", () => {
  it("tells Koios's daily limit from a short burst limit", () => {
    expect(describeProviderError(httpError(429, "Exceeded Tier Limit, count was 5437"))).toMatch(/daily limit/);
    expect(describeProviderError(httpError(429, ""))).toMatch(/rate-limiting requests. Wait a minute/);
    expect(describeProviderError(httpError(403, { message: "Invalid project token." }))).toMatch(/refused the key/);
  });

  it("keeps only the message and status of a failed read, never the response headers", () => {
    const text = describeProviderError(meshThrown(500, { status_code: 500, error: "x", message: "upstream trouble" }));
    expect(text).toBe("upstream trouble (HTTP 500)");
    expect(text).not.toMatch(/headers|data|vercel/);
    // A request id holding "403" or "429" is not a refusal or a rate limit.
    expect(describeProviderError(meshThrown(500, { message: "boom" }).replace("1797040444687", "1797040340429"))).toBe("boom (HTTP 500)");
  });

  it("says what a refusal by this site's own proxy means: the browser did not identify the request", () => {
    // What chain-proxy.mjs answers a request without Sec-Fetch-Site: same-origin.
    const proxy = httpError(403, "This proxy serves its own pages only");
    expect(describeProviderError(proxy)).toBe(PROXY_BROWSER_MESSAGE);
    expect(describeProviderError(meshThrown(403, "This proxy serves its own pages only"))).toBe(PROXY_BROWSER_MESSAGE);
    // Any other 403 through the proxy: the visitor has no key to check.
    expect(describeProviderError(meshThrown(403, { status_code: 403, message: "upstream trouble" }), { ownProxy: true })).toBe(
      PROXY_BROWSER_MESSAGE,
    );
    expect(describeProviderError(httpError(403, { message: "Invalid project token." }), { ownProxy: true })).toMatch(
      /This site's chain provider refused the site's key/,
    );
    // A key the visitor entered is theirs to check.
    expect(describeProviderError(meshThrown(403, { message: "Invalid project token." }))).toBe(
      "The provider refused the key. Check it in Settings.",
    );
  });

  it("knows this site's own /chain proxy from other Blockfrost-compatible URLs", () => {
    const url = (u: string): ProviderChoice => ({ kind: "blockfrost-url", url: u, source: "env", network: "preprod" });
    const origin = "https://verdict-cardano.vercel.app";
    expect(isOwnProxy(url(`${origin}/chain/api/v0`), origin)).toBe(true);
    expect(isOwnProxy(url("https://key.cardano-preprod.blockfrost-m1.dmtr.host/api/v0"), origin)).toBe(false);
    expect(isOwnProxy(url("https://other.example/chain/api/v0"), origin)).toBe(false);
    expect(isOwnProxy({ kind: "koios", token: null, source: "default", network: "preprod" }, origin)).toBe(false);
    expect(isOwnProxy(url(`${origin}/chain/api/v0`), undefined)).toBe(false);
  });
});
