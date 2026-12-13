// The live attack runner's pure parts: reading an evaluator's answer (Ogmios
// v6 and v5, an API's own error), naming what refused an attack, the
// made-up UTxOs in each API's shape, and how a run's rows replace a report's.

import type { UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { limited, mergeRows, type StampedRow } from "../live-attacks-node.js";
import { attackLine, blockfrostUtxoSet, LIVE_ATTACKS, mutationOf, NO_SCRIPT_NAMED, ogmiosUtxoSet, onePerAttack, parseEvaluation, refusedBy, sameScripts, scriptOf, withDetail, type ScriptVerdict } from "./live-attacks.js";
import type { Action } from "./parts.js";

const UTXO: UTxO = {
  input: { txHash: "a77ac4e2" + "00".repeat(28), outputIndex: 1 },
  output: {
    address: "addr_test1vzn60rvjnm2ad2ew9u0g6pzwwsauj54ss8y0alz5h8z84ksqxkxyc",
    amount: [
      { unit: "lovelace", quantity: "5000000000" },
      { unit: "ab".repeat(28) + "74555344", quantity: "100000000000" },
    ],
  },
};

const row = (attack: string, extra: Partial<StampedRow> = {}): StampedRow => ({
  attack,
  id: attack,
  rules: [],
  title: attack,
  marketId: "00".repeat(32),
  report: { suite: "must-reject", test: attack },
  recorded: ["pool · spend"],
  refusedBy: [],
  matches: false,
  ...extra,
});

describe("live attack runner", () => {
  it("reads Ogmios v6 answers: accepted, refused by named validators, and errors it cannot judge", () => {
    expect(parseEvaluation({ jsonrpc: "2.0", result: [{ validator: { index: 0, purpose: "spend" }, budget: { memory: 1, cpu: 1 } }] })).toEqual({ kind: "accepted" });
    const refused = parseEvaluation({
      jsonrpc: "2.0",
      error: {
        code: 3010,
        message: "Some scripts of the transactions terminated with error(s).",
        data: [{ validator: { index: 0, purpose: "withdraw" }, error: { code: 3012, message: "failed", data: { validationError: "An error has occurred", traces: ["K2"] } } }],
      },
    });
    expect(refused).toEqual({ kind: "refused", failures: [{ tag: "REWARD", index: 0, message: "An error has occurred", logs: ["K2"] }] });
    // A missing input (3011) is not a script's refusal.
    const unknown = parseEvaluation({ jsonrpc: "2.0", error: { code: 3010, message: "x", data: [{ validator: { index: 0, purpose: "spend" }, error: { code: 3011, message: "Unknown inputs" } }] } });
    expect(unknown.kind).toBe("inconclusive");
    expect(parseEvaluation({ jsonrpc: "2.0", error: { code: 3005, message: "era mismatch" } })).toEqual({ kind: "inconclusive", reason: "3005 era mismatch" });
  });

  it("reads Ogmios v5 answers, as Blockfrost's utils/txs/evaluate gives them, and an API's own error", () => {
    expect(parseEvaluation({ type: "jsonwsp/response", result: { EvaluationResult: { "spend:0": { memory: 1, steps: 1 } } } })).toEqual({ kind: "accepted" });
    const refused = parseEvaluation({
      type: "jsonwsp/response",
      result: { EvaluationFailure: { ScriptFailures: { "spend:1": [{ validatorFailed: { error: "boom", traces: ["no accountant"] } }] } } },
    });
    expect(refused).toEqual({ kind: "refused", failures: [{ tag: "SPEND", index: 1, message: "boom", logs: ["no accountant"] }] });
    const other = parseEvaluation({ type: "jsonwsp/response", result: { EvaluationFailure: { ScriptFailures: { "mint:0": [{ missingRequiredDatums: {} }] } } } });
    expect(other.kind).toBe("inconclusive");
    expect(parseEvaluation({ status_code: 403, error: "Forbidden", message: "Invalid project token." })).toEqual({ kind: "inconclusive", reason: "403 Invalid project token." });
    expect(parseEvaluation("<html>").kind).toBe("inconclusive");
    // Demeter's answer to a failing transaction: a refusal that names no script.
    expect(parseEvaluation({ type: "jsonwsp/response", result: { EvaluationFailure: { ScriptFailures: {} } } })).toEqual({ kind: "inconclusive", reason: NO_SCRIPT_NAMED });
  });

  it("asks a second evaluator only when the first refuses without naming a script", async () => {
    const named: ScriptVerdict = { kind: "refused", failures: [{ tag: "REWARD", index: 0, message: "accountant", logs: [] }] };
    const silent: ScriptVerdict = { kind: "inconclusive", reason: NO_SCRIPT_NAMED };
    const calls: string[] = [];
    const ev = (name: string, v: ScriptVerdict | Error) => async () => { calls.push(name); if (v instanceof Error) throw v; return v; };
    expect(await withDetail(ev("a", silent), ev("b", named))("tx", [])).toEqual(named);
    expect(calls).toEqual(["a", "b"]);
    calls.length = 0;
    // An accepted twin, a named refusal or another inconclusive answer is kept, and the second is not asked.
    for (const v of [{ kind: "accepted" } as ScriptVerdict, named, { kind: "inconclusive", reason: "HTTP 502" } as ScriptVerdict]) {
      expect(await withDetail(ev("a", v), ev("b", named))("tx", [])).toEqual(v);
    }
    expect(calls).toEqual(["a", "a", "a"]);
    // When the second cannot judge either, or fails, the first answer stands.
    expect(await withDetail(ev("a", silent), ev("b", { kind: "inconclusive", reason: "rate limited" }))("tx", [])).toEqual(silent);
    expect(await withDetail(ev("a", silent), ev("b", new Error("network")))("tx", [])).toEqual(silent);
  });

  it("names a refusal by the part whose redeemer failed, as the attack report does", () => {
    const built = { redeemers: [{ tag: "SPEND", index: 1, label: "poolIn" }, { tag: "REWARD", index: 0, label: "accountant" }] };
    const v = { kind: "refused" as const, failures: [{ tag: "REWARD", index: 0, message: "", logs: [] }, { tag: "SPEND", index: 1, message: "", logs: [] }, { tag: "MINT", index: 3, message: "", logs: [] }] };
    expect(refusedBy(built, v)).toEqual(["mint #3 · mint", "pool · spend", "pool · withdraw (accountant)"]);
    expect(scriptOf({ tag: "LEDGER", index: 0, part: "MissingKeyHashes" } as { tag: string; part: string })).toBe("ledger · MissingKeyHashes");
    expect(refusedBy(built, { kind: "accepted" })).toEqual([]);
  });

  it("names what an attack changed in its honest twin, and compares the refusing scripts as sets", () => {
    const [a, b, c] = [{ label: "accountant" }, { label: "orderNext:ab#0" }, { label: "orderNext:ab#0" }];
    const honest = { window: { until: 1_000 }, parts: [a, b] } as unknown as Action;
    expect(mutationOf(honest, { ...honest })).toEqual([]);
    // The same label, another part: a change (its `:<ref>` suffix dropped).
    expect(mutationOf(honest, { window: { until: 1_000 }, parts: [a, c] } as unknown as Action)).toEqual(["orderNext"]);
    expect(mutationOf(honest, { window: { until: 1_000 }, parts: [b] } as unknown as Action)).toEqual(["accountant"]);
    expect(mutationOf(honest, { window: {}, parts: [a, b] } as unknown as Action)).toEqual(["window"]);
    expect(sameScripts(["pool · spend", "order · spend"], ["order · spend", "pool · spend"])).toBe(true);
    expect(sameScripts(["pool · withdraw (accountant)"], ["pool · withdraw (accountant)", "pool · mint"])).toBe(false);
    expect(sameScripts([], ["pool · spend"])).toBe(false);
    // Every attack of the catalogue declares what it changes.
    for (const x of LIVE_ATTACKS) expect(x.changes.length, x.key).toBeGreaterThan(0);
  });

  it("hands the made-up UTxOs to each API in its own shape", () => {
    expect(blockfrostUtxoSet([UTXO])).toEqual([
      [{ txId: UTXO.input.txHash, index: 1 }, { address: UTXO.output.address, value: { coins: 5_000_000_000, assets: { [`${"ab".repeat(28)}.74555344`]: 100_000_000_000 } } }],
    ]);
    expect(ogmiosUtxoSet([UTXO])).toEqual([
      { transaction: { id: UTXO.input.txHash }, index: 1, address: UTXO.output.address, value: { ada: { lovelace: 5_000_000_000 }, ["ab".repeat(28)]: { "74555344": 100_000_000_000 } } },
    ]);
  });

  it("keeps one row per attack, and tells each row in words", () => {
    const rows = [row("A9", { skipped: "the market is not trading" }), row("A9", { marketId: "11".repeat(32), verdict: "refused", refusedBy: ["pool · spend"], matches: true }), row("A23", { skipped: "no pool" })];
    const one = onePerAttack(rows, (r) => r.attack);
    expect(one.map((r) => [r.attack, r.marketId.slice(0, 2)])).toEqual([["A9", "11"], ["A23", "00"]]);
    expect(attackLine(one[0]!)).toBe("refused by pool · spend (as recorded)");
    expect(attackLine(one[1]!)).toBe("skipped: no pool");
    expect(attackLine(row("A3", { verdict: "inconclusive", reason: "the evaluator is rate limited (HTTP 429)" }))).toBe("inconclusive: the evaluator is rate limited (HTTP 429)");
    expect(attackLine(row("A3", { verdict: "refused", refusedBy: ["order · spend"] }))).toBe("refused by order · spend (recorded: pool · spend)");
    const twin = { verdict: "accepted" as const, refusedBy: [], txHash: "00".repeat(32) };
    expect(attackLine(row("A23", { control: twin, verdict: "refused", refusedBy: ["pool · spend"], matches: true }))).toBe("refused by pool · spend (as recorded; its honest twin was accepted)");
    expect(attackLine(row("A23", { control: { ...twin, verdict: "refused", refusedBy: ["pool · spend"] }, verdict: "inconclusive", reason: "its honest twin was refused too, by pool · spend, so the refusal would not show the attacked rule" }))).toMatch(/^inconclusive: its honest twin was refused too/);
  });

  it("replaces a report's rows by attack, keeping an earlier row where the daily limit cut the run short", () => {
    const order = LIVE_ATTACKS.map((a) => a.key);
    const earlier = [
      row("A9", { verdict: "refused", matches: true, at: "2026-12-12T10:00:00.000Z" }),
      row("A23", { verdict: "refused", matches: true, at: "2026-12-12T10:00:00.000Z" }),
      row("A31-F3", { error: '{"data":"Exceeded Tier Limit, count was 5022","status":429}', at: "2026-12-12T10:00:00.000Z" }),
    ];
    const fresh = [
      row("A23", { verdict: "inconclusive", reason: "the evaluator is rate limited (HTTP 429)", at: "2026-12-12T12:00:00.000Z" }),
      row("A31-F3", { verdict: "refused", matches: true, refusedBy: ["order · spend"], at: "2026-12-12T12:00:00.000Z" }),
    ];
    expect(fresh.map(limited)).toEqual([true, false]);
    const merged = mergeRows(earlier, fresh, order);
    expect(merged.map((r) => [r.attack, r.at])).toEqual([
      ["A9", "2026-12-12T10:00:00.000Z"],
      ["A23", "2026-12-12T10:00:00.000Z"],
      ["A31-F3", "2026-12-12T12:00:00.000Z"],
    ]);
    // With nothing earlier to keep, a limited row stays, so the report says why.
    expect(mergeRows([], fresh, order).map((r) => r.attack)).toEqual(["A23", "A31-F3"]);
  });
});
