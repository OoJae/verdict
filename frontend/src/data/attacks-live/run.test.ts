// The live attack checks, without a network: the attacks put to the practice
// ledger (the committed preprod snapshot), each with its honest twin
// accepted and the attack refused by the scripts the attack report names; the
// same attacks put to "the chain" through this site's /chain proxy and
// through Koios, with the evaluator's answers in Ogmios v5 and v6 shapes; how
// a row is compared with the report; and the proof that a refusal in practice
// is the chain's refusal, from the committed live report and, byte for byte,
// from the proof file.

import type { UTxO } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";
import { LIVE_ATTACKS, type LiveAttackRow, parseEvaluation, refusedBy, verdictsOf } from "verdict-off-chain";

import { findRejection, parseAttackReport } from "../attacks";
import { startPractice } from "../practice";
import type { PracticeSession } from "../practice/session";
import { parseLiveReport, parseProof } from "./report";
import { compareWithReport, runChainAttacks, runPracticeAttacks, sameRefusals } from "./run";

const reportFiles = import.meta.glob<unknown>("../../../../reports/attacks/*.json", { eager: true, import: "default" });
const liveFiles = import.meta.glob<unknown>("../../../../reports/live-attacks/preprod.json", { eager: true, import: "default" });
const proofFiles = import.meta.glob<unknown>("../../../../reports/live-attacks/preprod.proof.json", { eager: true, import: "default" });

const attackReport = parseAttackReport(reportFiles);
const live = parseLiveReport(Object.values(liveFiles)[0]);
const proof = parseProof(Object.values(proofFiles)[0]);

const V5: Record<string, string> = { SPEND: "spend", MINT: "mint", CERT: "certificate", REWARD: "withdrawal" };
const V6: Record<string, string> = { SPEND: "spend", MINT: "mint", CERT: "publish", REWARD: "withdraw" };

/** Mesh UTxOs from a Blockfrost additionalUtxoSet (Ogmios v5 shapes). */
function fromV5Set(set: unknown[]): UTxO[] {
  return (set as [{ txId: string; index: number }, { address: string; value: { coins: number; assets?: Record<string, number> } }][]).map(([i, o]) => ({
    input: { txHash: i.txId, outputIndex: i.index },
    output: {
      address: o.address,
      amount: [
        { unit: "lovelace", quantity: String(o.value.coins) },
        ...Object.entries(o.value.assets ?? {}).map(([k, q]) => ({ unit: k.replace(".", ""), quantity: String(q) })),
      ],
    },
  }));
}

/** Mesh UTxOs from an Ogmios v6 additionalUtxo. */
function fromV6Set(set: unknown[]): UTxO[] {
  return (set as { transaction: { id: string }; index: number; address: string; value: Record<string, Record<string, number>> }[]).map((u) => ({
    input: { txHash: u.transaction.id, outputIndex: u.index },
    output: {
      address: u.address,
      amount: Object.entries(u.value).flatMap(([p, names]) =>
        p === "ada" ? [{ unit: "lovelace", quantity: String(names.lovelace) }] : Object.entries(names).map(([n, q]) => ({ unit: p + n, quantity: String(q) })),
      ),
    },
  }));
}

/** A hand-made row: A23's, refused by the script the report names, its twin accepted. */
const row = (extra: Partial<LiveAttackRow> = {}): LiveAttackRow => {
  const a = LIVE_ATTACKS.find((x) => x.key === "A23")!;
  return {
    attack: a.key,
    id: a.id,
    rules: a.rules,
    title: a.title,
    marketId: "ab".repeat(32),
    report: a.report,
    recorded: a.expected,
    control: { verdict: "accepted", refusedBy: [], txHash: "00".repeat(32) },
    changed: [...a.changes],
    verdict: "refused",
    refusedBy: ["pool · spend"],
    matches: true,
    ...extra,
  };
};

describe("comparing a live run with the attack report", () => {
  it("agrees only when the twin was accepted and the attack refused by exactly the scripts the report names", () => {
    const agreement = (r: LiveAttackRow) => compareWithReport([r], attackReport)[0]!.agreement;
    expect(compareWithReport([row()], attackReport)[0]!.recorded?.rejectedBy).toContain("pool · spend");
    expect(agreement(row())).toBe("agrees");
    // Accepted: the chain let the attack through.
    expect(agreement(row({ verdict: "accepted", refusedBy: [], matches: false }))).toBe("differs");
    // Refused by another script, or by one more than the report names.
    expect(agreement(row({ refusedBy: ["order · spend"], matches: false }))).toBe("differs");
    expect(agreement(row({ refusedBy: ["pool · spend", "pool · withdraw (accountant)"], matches: false }))).toBe("differs");
    // Not evaluated, or the twin not accepted: nothing to compare.
    expect(agreement(row({ verdict: undefined, refusedBy: [], skipped: "the market is not trading", matches: false }))).toBe("open");
    expect(agreement(row({ verdict: undefined, refusedBy: [], error: "no pool", matches: false }))).toBe("open");
    expect(agreement(row({ verdict: "inconclusive", reason: "the evaluator is rate limited (HTTP 429)", refusedBy: [], matches: false }))).toBe("open");
    expect(agreement(row({ control: { verdict: "refused", refusedBy: ["pool · spend"], txHash: "00".repeat(32) }, verdict: "inconclusive", refusedBy: [], matches: false }))).toBe("open");
    expect(agreement(row({ control: undefined }))).toBe("open");
  });

  it("finds the same refusals in two runs only where both accepted the twin and the same scripts refused the attack", () => {
    const chain = [row(), row({ attack: "A9", refusedBy: ["pool · withdraw (accountant)"] }), row({ attack: "A3-K12", verdict: "accepted", refusedBy: [] })];
    const same = (practice: LiveAttackRow[]) => sameRefusals(chain, practice).map((x) => [x.attack, x.same]);
    expect(same([row(), row({ attack: "A9", refusedBy: ["pool · withdraw (accountant)"] })])).toEqual([
      ["A23", true],
      ["A9", true],
    ]);
    expect(same([row({ refusedBy: ["order · spend"] })])).toEqual([["A23", false]]);
    expect(same([row({ verdict: "accepted", refusedBy: [] })])).toEqual([["A23", false]]);
    expect(same([row({ control: { verdict: "refused", refusedBy: ["pool · spend"], txHash: "00".repeat(32) } })])).toEqual([["A23", false]]);
    // Another market: not the same attack.
    expect(same([row({ marketId: "cd".repeat(32) })])).toEqual([]);
  });
});

describe("live attack checks", () => {
  let s: PracticeSession;

  beforeAll(async () => {
    // The practice keeper off: it would sweep on the way, and each attack must
    // meet the markets as the chain held them.
    s = await startPractice({ tusd: 0n, keeper: { enabled: false } });
    // The chain's time when the committed live report was written, so each
    // attack meets the markets as the chain did.
    const at = live ? Date.parse(live.at) : 0;
    if (at > s.now()) await s.jumpTo(at);
  }, 120_000);

  it("names a row of the attack report for every attack, with the scripts it records", () => {
    for (const a of LIVE_ATTACKS) {
      const r = findRejection(attackReport, a.report);
      expect(r, `${a.key}: ${a.report.suite} / ${a.report.test} / ${a.report.note ?? ""}`).toBeDefined();
      for (const script of a.expected) expect(r!.rejectedBy, a.key).toContain(script);
    }
  });

  it("refuses every attack the snapshot allows in practice, by the script the report names", async () => {
    const run = await runPracticeAttacks(s);
    expect(run.where).toBe("practice");
    const compared = compareWithReport(run.rows, attackReport);
    const evaluated = compared.filter((c) => c.agreement !== "open");
    expect(evaluated.length).toBeGreaterThanOrEqual(8);
    for (const c of evaluated) expect(c.agreement, `${c.row.attack} on ${c.row.marketId.slice(0, 8)}: ${c.row.refusedBy.join(", ")}`).toBe("agrees");
    for (const c of compared.filter((x) => x.agreement === "open")) expect(c.row.skipped ?? c.row.error, c.row.attack).toBeTruthy();
    // Nothing was applied: the ledger's history is the faucet's, or nothing.
    expect(s.ledger.history().length).toBeLessThanOrEqual(1);
  }, 300_000);

  it("refuses in practice every attack the chain refused, by the same scripts (committed live report)", async () => {
    expect(live, "reports/live-attacks/preprod.json").not.toBeNull();
    const chainRefused = live!.results.filter((r) => r.verdict === "refused");
    expect(chainRefused.length).toBeGreaterThanOrEqual(5);
    for (const r of chainRefused) {
      expect(r.matches, r.attack).toBe(true);
      expect(r.control?.verdict, r.attack).toBe("accepted");
    }
    const practice = [];
    for (const r of chainRefused) {
      const run = await runPracticeAttacks(s, { only: [r.attack], marketIds: [r.marketId] });
      practice.push(...run.rows);
    }
    // Every one, unless the snapshot holds that market in a state the attack
    // does not apply to (a newer snapshot may find it past its trading): such
    // a row must say why, and this list names them.
    const skipped = practice.filter((p) => p.skipped).map((p) => `${p.attack}: ${p.skipped}`);
    expect(skipped).toEqual([]);
    const same = sameRefusals(live!.results, practice);
    expect(same.map((x) => x.attack).sort()).toEqual(chainRefused.map((r) => r.attack).sort());
    for (const x of same) expect(x, `${x.attack} on ${x.marketId.slice(0, 8)}`).toMatchObject({ same: true });
  }, 300_000);

  it("evaluates the proof's transactions in practice as the chain did, byte for byte", async () => {
    expect(proof, "reports/live-attacks/preprod.proof.json").not.toBeNull();
    const p = proof!;
    const fresh = await startPractice({ tusd: 0n, keeper: { enabled: false } });
    const at = Date.parse(p.at);
    if (at > fresh.now()) await fresh.jumpTo(at);
    expect(p.cases.length).toBeGreaterThan(0);
    type Raw = { tx: string; chain: { answer: unknown; refusedBy: string[] }; additional: UTxO[]; redeemers: { tag: string; index: number; label?: string }[] };
    for (const c of p.cases) {
      const attack = LIVE_ATTACKS.find((a) => a.key === c.attack)!;
      expect(c.changed, c.attack).toEqual([...attack.changes].sort());
      // The honest twin: accepted by the chain, and by the practice ledger, unchanged.
      const twin = c.control as typeof c.control & Raw;
      expect(parseEvaluation(twin.chain.answer).kind, `${c.attack} twin`).toBe("accepted");
      expect((await verdictsOf(fresh.ledger)(twin.tx, twin.additional)).kind, `${c.attack} twin`).toBe("accepted");
      // The attack: refused by both, by the same redeemer and script, the one the report recorded.
      const raw = c as typeof c & Raw;
      const chain = parseEvaluation(c.chain.answer);
      expect(chain.kind, c.attack).toBe("refused");
      expect(refusedBy(raw, chain)).toEqual(c.chain.refusedBy);
      expect([...c.chain.refusedBy].sort(), c.attack).toEqual([...c.recorded].sort());
      const practice = await verdictsOf(fresh.ledger)(c.tx, raw.additional);
      expect(refusedBy(raw, practice), c.attack).toEqual(c.chain.refusedBy);
    }
  }, 300_000);

  it("asks this site's /chain proxy for the chain's evaluation, and reads Ogmios v5 answers", async () => {
    const asked: { url: string; body: { cbor: string; additionalUtxoSet: unknown[] } }[] = [];
    // A Blockfrost-compatible evaluator, played by the practice ledger.
    const fetch = async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { cbor: string; additionalUtxoSet: unknown[] };
      asked.push({ url, body });
      const v = await verdictsOf(s.ledger)(body.cbor, fromV5Set(body.additionalUtxoSet));
      const result =
        v.kind === "refused"
          ? { EvaluationFailure: { ScriptFailures: Object.fromEntries(v.failures.map((f) => [`${V5[f.tag]}:${f.index}`, [{ validatorFailed: { error: f.message, traces: f.logs } }]])) } }
          : { EvaluationResult: {} };
      return { status: 200, text: async () => JSON.stringify({ type: "jsonwsp/response", version: "1.0", servicename: "ogmios", methodname: "EvaluateTx", result }) };
    };
    const run = await runChainAttacks({
      provider: s.ledger,
      choice: { kind: "blockfrost-url", url: "https://verdict.example/chain/api/v0", source: "env", network: "preprod" },
      deployment: s.deployment,
      dispute: null,
      now: s.now(),
      fetch,
      only: ["A9", "A23", "A31-F3"],
    });
    expect(run.evaluator).toMatch(/\/chain proxy/);
    expect(asked.length).toBeGreaterThanOrEqual(2);
    for (const a of asked) {
      expect(a.url).toBe("https://verdict.example/chain/api/v0/utils/txs/evaluate/utxos");
      expect(a.body.cbor).toMatch(/^[0-9a-f]+$/);
      expect(a.body.additionalUtxoSet.length).toBe(2);
    }
    // Two evaluations per attack: its honest twin, then the attack.
    const evaluated = run.rows.filter((r) => r.verdict);
    expect(asked.length).toBe(2 * evaluated.length);
    for (const r of evaluated) expect(r.control?.verdict, r.attack).toBe("accepted");
    for (const c of compareWithReport(evaluated, attackReport)) expect(c.agreement, c.row.attack).toBe("agrees");
  }, 300_000);

  it("asks Koios's Ogmios when Koios is the provider, reads v6 answers, and leaves a rate-limited attack open", async () => {
    const urls: string[] = [];
    let calls = 0;
    const fetch = async (url: string, init: { body: string }) => {
      urls.push(url);
      if (calls++ === 1) return { status: 429, text: async () => "Exceeded Tier Limit" };
      const body = JSON.parse(init.body) as { params: { transaction: { cbor: string }; additionalUtxo: unknown[] } };
      const v = await verdictsOf(s.ledger)(body.params.transaction.cbor, fromV6Set(body.params.additionalUtxo));
      const answer =
        v.kind === "refused"
          ? {
              jsonrpc: "2.0",
              method: "evaluateTransaction",
              error: {
                code: 3010,
                message: "Some scripts of the transactions terminated with error(s).",
                data: v.failures.map((f) => ({ validator: { index: f.index, purpose: V6[f.tag] }, error: { code: 3012, message: "Some of the scripts failed to evaluate to a positive outcome.", data: { validationError: f.message, traces: f.logs } } })),
              },
            }
          : { jsonrpc: "2.0", method: "evaluateTransaction", result: [] };
      return { status: 200, text: async () => JSON.stringify(answer) };
    };
    const run = await runChainAttacks({
      provider: s.ledger,
      choice: { kind: "koios", token: null, source: "default", network: "preprod" },
      deployment: s.deployment,
      dispute: null,
      now: s.now(),
      fetch,
      koiosProxyBase: "/koios",
      only: ["A9", "A23", "A31-F3"],
    });
    expect(new Set(urls)).toEqual(new Set(["/koios/preprod/api/v1/ogmios"]));
    const compared = compareWithReport(run.rows.filter((r) => r.verdict), attackReport);
    expect(compared.map((c) => c.agreement).sort()).toEqual(["agrees", "agrees", "open"]);
    expect(compared.find((c) => c.agreement === "open")!.row.reason).toMatch(/429/);
  }, 300_000);
});
