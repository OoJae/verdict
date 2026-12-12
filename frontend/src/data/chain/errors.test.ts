import { describe, expect, it } from "vitest";
import { VerdictError } from "../client";
import { describeFailure, friendlyChainError } from "./errors";

function meshError(name: string, code: string, message: string, details?: unknown): Error {
  return Object.assign(new Error(message), { name, code, details });
}

describe("friendlyChainError", () => {
  it("names the failing script part, its redeemer and the opening trace line", () => {
    const e = meshError("TxBuildError", "EVALUATION_FAILED", "evaluation failed", {
      tx: "84a4",
      failures: [{ tag: "REWARD", index: 0, message: "validator crashed", logs: ["", "AC2: pool output is not clean"], part: "withdrawal", label: "accountant" }],
    });
    const v = friendlyChainError(e);
    expect(v).toBeInstanceOf(VerdictError);
    expect(v.message).toContain("nothing was signed or sent");
    expect(v.message).toContain("the pool accountant (withdrawal redeemer 0): AC2: pool output is not clean");
  });

  it("falls back to the evaluator message when a script logs nothing", () => {
    expect(describeFailure({ tag: "MINT", index: 1, message: "budget exceeded\nmore", logs: [], part: "mint", label: "positions" })).toBe(
      "the YES/NO token policy (mint redeemer 1): budget exceeded",
    );
    expect(describeFailure({ tag: "SPEND", index: 3, part: "spend" })).toBe("the spend (spend redeemer 3)");
  });

  it("maps builder and submit codes to actionable messages", () => {
    expect(friendlyChainError(meshError("TxBuildError", "INSUFFICIENT_FUNDS", "x")).message).toMatch(/does not hold enough/);
    expect(friendlyChainError(meshError("TxBuildError", "INSUFFICIENT_COLLATERAL", "x")).message).toMatch(/collateral/);
    expect(friendlyChainError(meshError("TxBuildError", "UTXO_NOT_FOUND", "x")).message).toMatch(/Refresh/);
    expect(friendlyChainError(meshError("TxPlanError", "SIGN_DECLINED", "x"), "sign").message).toBe("Signing was declined in the wallet.");
    expect(friendlyChainError(meshError("TxPlanError", "SUBMIT_FAILED", "x"), "submit").message).toMatch(/explorer/);
  });

  it("rewords the SDK's timing errors", () => {
    expect(friendlyChainError(new Error("Not valid yet: needs a lower bound of 2026-12-11T10:00:00.000Z")).message).toMatch(
      /has not reached the time/,
    );
    expect(friendlyChainError(new Error("Window closed: the upper bound 2026-12-11T10:00:00.000Z has passed")).message).toBe(
      "The window for this action has closed.",
    );
    expect(friendlyChainError(new Error("Pools hold 3, short of the 5 owed")).message).toMatch(/pools hold less/);
  });

  it("keeps only the message and status of a provider failure, not its HTTP headers", () => {
    // Mesh serialises a failed request with its headers.
    const thrown = JSON.stringify({
      data: { status_code: 500, error: "x", message: "upstream trouble" },
      headers: { "x-vercel-id": "lhr1::iad1::abcde-1797040444687-fadad56b4d93", "content-type": "application/json" },
      status: 500,
    });
    const v = friendlyChainError(Object.assign(meshError("TxBuildError", "PROVIDER_FAILED", "provider failed"), { cause: thrown }));
    expect(v.message).toBe("The chain provider could not be read: upstream trouble (HTTP 500)");
    expect(friendlyChainError(thrown).message).toBe("upstream trouble (HTTP 500)");
    // Through this site's own proxy, a refusal is about the browser, not a key.
    const refused = JSON.stringify({ data: "This proxy serves its own pages only", headers: {}, status: 403 });
    expect(friendlyChainError(refused, "build", { ownProxy: true }).message).toMatch(/did not identify the request as coming from this site/);
  });

  it("passes VerdictErrors through", () => {
    const v = new VerdictError("as is");
    expect(friendlyChainError(v)).toBe(v);
  });
});
