// Brand values change only in frontend/brand. The two sites serve copies of the favicon from
// their public directories (Vite copies those as they are), so these tests keep each copy equal
// to the source here.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("brand file copies", () => {
  it("serves brand/favicon.svg unchanged on the landing page and in the app", () => {
    const source = read("./favicon.svg");
    expect(read("../landing/public/favicon.svg")).toBe(source);
    expect(read("../public/favicon.svg")).toBe(source);
  });
});
