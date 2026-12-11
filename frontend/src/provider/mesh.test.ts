import { describe, expect, it } from "vitest";

import { describeProviderError } from "./mesh";

const httpError = (status: number, data: unknown) =>
  Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });

describe("provider errors", () => {
  it("tells Koios's daily limit from a short burst limit", () => {
    expect(describeProviderError(httpError(429, "Exceeded Tier Limit, count was 5437"))).toMatch(/daily limit/);
    expect(describeProviderError(httpError(429, ""))).toMatch(/rate-limiting requests. Wait a minute/);
    expect(describeProviderError(httpError(403, { message: "Invalid project token." }))).toMatch(/refused the key/);
  });
});
