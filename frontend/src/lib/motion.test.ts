// The strike's listener, without a DOM: what it registers on the document.

import { describe, expect, it } from "vitest";

import { installStrike } from "./motion";

describe("the primary-button strike", () => {
  it("listens for clicks in the capture phase, before React disables a transaction button", () => {
    const calls: [string, boolean | AddEventListenerOptions | undefined][] = [];
    installStrike({ addEventListener: (type: string, _fn: unknown, opts?: boolean | AddEventListenerOptions) => void calls.push([type, opts]) } as Pick<Document, "addEventListener">);
    expect(calls).toContainEqual(["click", true]);
  });
});
