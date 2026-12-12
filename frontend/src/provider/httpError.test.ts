import { describe, expect, it } from "vitest";
import { httpErrorInfo, isNotFoundError, shortHttpError } from "./httpError";

/** What Mesh's providers throw: the response serialised with its headers. */
const meshThrown = (status: number, data: unknown, headers: Record<string, string> = {}) =>
  JSON.stringify({ data, headers: { "content-type": "application/json", ...headers }, status });

const axiosLike = (status: number, data: unknown) =>
  Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });

// A Vercel request id that holds "404" (seen on the live site).
const VERCEL_ID = { "x-vercel-id": "lhr1::iad1::abcde-1797040444687-fadad56b4d93" };

describe("provider errors", () => {
  it("read the status and message of Mesh's serialised responses, never the headers", () => {
    const e = meshThrown(500, { status_code: 500, error: "x", message: "upstream trouble" }, VERCEL_ID);
    expect(httpErrorInfo(e)).toMatchObject({ status: 500, message: "upstream trouble" });
    expect(shortHttpError(e)).toBe("upstream trouble (HTTP 500)");
    expect(shortHttpError(e)).not.toMatch(/headers|vercel|1797040444687/);
    // Inside an Error, after a prefix.
    expect(shortHttpError(new Error(`Provider failed: ${e}`))).toBe("upstream trouble (HTTP 500)");
    // An empty body still says what happened.
    expect(shortHttpError(meshThrown(502, ""))).toBe("The provider answered with an error (HTTP 502)");
  });

  it("read axios errors, plain text bodies and Blockfrost bodies", () => {
    expect(httpErrorInfo(axiosLike(403, "This proxy serves its own pages only"))).toMatchObject({
      status: 403,
      message: "This proxy serves its own pages only",
    });
    expect(httpErrorInfo({ status_code: 404, error: "Not Found", message: "The requested component has not been found." })).toMatchObject({
      status: 404,
    });
    expect(httpErrorInfo(new Error("Request failed with status code 429")).status).toBe(429);
    expect(httpErrorInfo("Network Error")).toMatchObject({ status: null, message: "Network Error" });
    expect(httpErrorInfo(JSON.stringify({ code: "ERR_NETWORK", message: "Network Error" }))).toMatchObject({
      status: null,
      message: "Network Error",
    });
  });

  it("tell a 404 by its status, not by digits elsewhere in the error", () => {
    expect(isNotFoundError(meshThrown(404, { status_code: 404, message: "The requested component has not been found." }))).toBe(true);
    expect(isNotFoundError(axiosLike(404, ""))).toBe(true);
    expect(isNotFoundError(meshThrown(500, { message: "upstream trouble" }, VERCEL_ID))).toBe(false);
    expect(isNotFoundError(new Error("Request failed with status code 500"))).toBe(false);
    expect(isNotFoundError(new Error("Transaction not found"))).toBe(true);
  });
});
