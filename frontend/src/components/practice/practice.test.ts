// Practice mode's and the live checks' screens: the parts that need no
// running session, as data and as markup (react-dom/server, no DOM).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { parseAttackReport } from "../../data/attacks";
import { compareWithReport } from "../../data/attacks-live";
import { VerdictError } from "../../data/client";
import { demoMarkets } from "../../data/mock/fixtures";
import { phaseOf } from "../../data/phase";
import { type KeeperAction, type KeeperRun, markPracticeKeeper, MOMENT_LABEL, MOMENTS } from "../../data/practice";
import { PRACTICE_SUPERSEDED } from "../../data/practice/switch";
import type { KeeperInfo, Market } from "../../data/types";
import { MarketRow } from "../../pages/Markets";
import { entryError } from "./entry";
import { KeeperCard, keeperTitle } from "./Keeper";
import { actionWords, activityRows, keeperOffer, keeperStatus } from "./keeperView";
import { committed, proof, reasonOf, twinOf, verdictOf } from "./LiveAttacks";
import { fromInput, inputValue, utcMinute, utcSecond } from "./time";

const NOW = Date.UTC(2026, 11, 12, 10, 34, 15);
const reportFiles = import.meta.glob<unknown>("../../../../reports/attacks/*.json", { eager: true, import: "default" });

const KEEPER: KeeperInfo = {
  keyHash: "06e36774483037ed653225994be834886c0ff295b885c491e2f6bed3",
  hash: "f49fe6e90d69cfce02c3b0e5fe4487a2caa9755a4059bd1ed9e06cf0",
  rewardAddress: "stake_test17r6flehfp45ulnszcwcwtljys73v42t4tfq9n0g7m8sxeuqx5clre",
  runs: "https://github.com/OoJae/verdict/actions/workflows/keeper.yml",
  recorded: true,
  source: "deployments/preprod.keeper.json",
};

const keeperMarket = (over: Partial<Market> = {}): Market => ({ ...demoMarkets(NOW).find((m) => m.question)!, keeper: KEEPER, ...over });

describe("entering practice mode", () => {
  it("shows a VerdictError as it is, ignores a superseded start, and names any other cause", () => {
    expect(entryError(new VerdictError("The practice snapshot lacks S_M. Run `just practice-snapshot`."))).toMatch(/practice-snapshot/);
    expect(entryError(new VerdictError(PRACTICE_SUPERSEDED))).toBeNull();
    expect(entryError(new Error("Failed to fetch dynamically imported module"))).toBe(
      "Practice mode could not start: Failed to fetch dynamically imported module",
    );
  });
});

describe("the practice clock's times", () => {
  it("are UTC, and a jump-to-time input is read as UTC", () => {
    expect(utcMinute(NOW)).toBe("2026-12-12 10:34 UTC");
    expect(utcSecond(NOW)).toBe("2026-12-12 10:34:15 UTC");
    expect(inputValue(NOW)).toBe("2026-12-12T10:34");
    expect(fromInput("2026-12-12T11:00")).toBe(Date.UTC(2026, 11, 12, 11, 0));
    expect(fromInput("")).toBeNull();
    expect(fromInput("tomorrow")).toBeNull();
  });

  it("name a market's four moments in the order it meets them, without loading the engine", () => {
    expect(MOMENTS.map((k) => MOMENT_LABEL[k])).toEqual(["Trading closes", "Proposal", "Final", "Claim deadline"]);
  });
});

describe("keeper markets", () => {
  it("carry a Keeper tag in the list, whose title says what the keeper does and how its proposal is challenged", () => {
    const m = keeperMarket({ dispute: null });
    const html = renderToStaticMarkup(createElement(MarketRow, { m, info: phaseOf(m.datum, NOW), now: NOW }));
    expect(html).toMatch(/<span class="tag" title="Resolved by the hosted keeper[^"]*">Keeper<\/span>/);
    expect(keeperTitle(m)).toMatch(/ADA\/USD terms/);
    expect(keeperTitle(m)).toMatch(/guardian may veto it/);
    const open = keeperMarket({ dispute: { info: {} as never, bond: null, standFrom: null } });
    expect(keeperTitle(open)).toMatch(/anyone may dispute it by locking a bond/);
    // Not the keeper's: no tag.
    const plain = { ...m, keeper: null };
    expect(renderToStaticMarkup(createElement(MarketRow, { m: plain, info: phaseOf(plain.datum, NOW), now: NOW }))).not.toMatch(/>Keeper</);
  });

  it("link the keeper's runs on the market page", () => {
    const html = renderToStaticMarkup(createElement(KeeperCard, { m: keeperMarket() }));
    expect(html).toContain('href="https://github.com/OoJae/verdict/actions/workflows/keeper.yml"');
    expect(html).toContain("The keeper&#x27;s runs");
    expect(html).toMatch(/serves it ahead of others/);
    expect(renderToStaticMarkup(createElement(KeeperCard, { m: keeperMarket({ keeper: null }) }))).toBe("");
  });
});

describe("the practice keeper on screen", () => {
  const PRACTICE_KEY = "11".repeat(28);
  const run = (at: number, txs: number, alerts = 0, trigger: KeeperRun["trigger"] = "clock"): KeeperRun =>
    ({
      at,
      trigger,
      report: {
        txs: Array.from({ length: txs }, (_, i) => ({ txHash: `${i}`.padStart(64, "0") })),
        jobs: [{ name: "sweep", events: Array.from({ length: alerts }, () => ({ action: "failed", level: "alert" })) }],
      },
    }) as unknown as KeeperRun;

  it("says in the bar what its passes did", () => {
    expect(keeperStatus([], false)).toBeNull();
    expect(keeperStatus([run(NOW, 0, 0, "asked")], false)).toBe("The keeper ran a pass: no transaction, the last at 2026-12-12 10:34 UTC.");
    expect(keeperStatus([run(NOW, 1), run(NOW + 600_000, 2, 1)], false)).toBe(
      "The keeper ran 2 passes on the way: 3 transactions, 1 alert, the last at 2026-12-12 10:44 UTC.",
    );
    expect(keeperStatus([run(NOW, 0)], true)).toMatch(/stopped at its limit of passes/);
  });

  it("words each action as the hosted keeper's run summary does, the flag in plain text", () => {
    expect(actionWords({ action: "swept", note: "2 pool(s)" })).toEqual({ flag: null, text: "swept (2 pool(s))" });
    expect(actionWords({ action: "failed", note: "sweep: boom", level: "alert" })).toEqual({ flag: "Alert", text: "failed (sweep: boom)" });
    expect(actionWords({ action: "wait", level: "warn" })).toEqual({ flag: "Warning", text: "wait" });
  });

  it("lists its actions with the ledger's transactions, newest at the top, a finding without a transaction on its own row", () => {
    const tx = (n: number) => `${n}`.repeat(64);
    const history = [
      { hash: tx(1), time: NOW, lines: ["Faucet"] },
      { hash: tx(2), time: NOW + 60_000, lines: null },
    ];
    const actions: KeeperAction[] = [
      { at: NOW + 60_000, job: "sweep", event: { target: "ab".repeat(32), action: "swept", txHash: tx(2) } },
      { at: NOW + 60_000, job: "propose", event: { target: "cd".repeat(32), action: "wait", note: "the sources have no price for that minute yet", level: "skip" } },
    ];
    const rows = activityRows(history, actions);
    expect(rows.map((r) => [r.hash, r.keeper?.job ?? null])).toEqual([
      [null, "propose"],
      [tx(2), "sweep"],
      [tx(1), null],
    ]);
  });

  it("offers the keeper in the market form only for a minute it can answer, and says where the clock would have to be", () => {
    const REAL = NOW + 48 * 3_600_000;
    const answers = (why: string | null) => ({ cannotAnswer: () => why, answerable: () => ({ from: REAL - 10 * 3_600_000, to: REAL - 600_000 }) });
    expect(keeperOffer(answers(null), NOW + 900_000, NOW)).toEqual({ offered: true });
    const behind = keeperOffer(answers("Kraken no longer serves that minute"), NOW + 900_000, NOW);
    expect(behind.offered).toBe(false);
    if (behind.offered) return;
    expect(behind.note).toMatch(/^The practice keeper cannot resolve this one, observed at 2026-12-12 10:49 UTC: Kraken no longer serves that minute\./);
    expect(behind.note).toMatch(/the minutes Kraken and Coinbase serve now\.$/);
    // From the clock it names, a market is observed inside the window.
    expect(behind.jumpTo! + 900_000).toBeLessThanOrEqual(REAL - 600_000);
    expect(behind.jumpTo! + 900_000).toBeGreaterThanOrEqual(REAL - 10 * 3_600_000);
    // A clock already past the window cannot go back to it.
    const ahead = keeperOffer(answers("the sources have no price for that minute yet"), REAL + 900_000, REAL);
    expect(ahead.offered === false && ahead.jumpTo).toBeNull();
    expect(keeperOffer(answers(null), null, NOW).offered).toBe(false);
  });

  it("names the practice keeper, not the hosted one, on a market that names a practice key", () => {
    markPracticeKeeper(PRACTICE_KEY);
    const m = keeperMarket({ keeper: { ...KEEPER, keyHash: PRACTICE_KEY, runs: null, recorded: true }, dispute: null });
    expect(keeperTitle(m)).toMatch(/^Resolved by the practice keeper: when the practice clock moves/);
    const html = renderToStaticMarkup(createElement(KeeperCard, { m }));
    expect(html).toContain("The practice keeper</h2>");
    expect(html).toMatch(/throwaway practice\s+key/);
    expect(html).toMatch(/never\s+invents a price/);
    expect(html).not.toContain("every 10 minutes");
    // The hosted keeper's market keeps its own card.
    expect(renderToStaticMarkup(createElement(KeeperCard, { m: keeperMarket() }))).toContain("The hosted keeper</h2>");
  });
});

describe("the Live tab's committed run", () => {
  it("is bundled, and compares with the attack report: every attack whose twin was accepted agrees", () => {
    expect(committed).not.toBeNull();
    const rows = compareWithReport(committed!.results, parseAttackReport(reportFiles));
    expect(rows.length).toBe(committed!.results.length);
    for (const r of rows) {
      if (r.row.control?.verdict === "accepted") expect(r.agreement, r.row.attack).toBe("agrees");
      else expect(r.agreement, r.row.attack).toBe("open");
    }
    expect(rows.every((r) => r.recorded !== null)).toBe(true);
  });

  it("words each row's verdict, twin and reason", () => {
    for (const r of committed!.results) {
      expect(["refused", "accepted", "inconclusive", "skipped", "not built"]).toContain(verdictOf(r));
      expect(twinOf(r)).toMatch(/^(accepted|refused by .+|not judged.*|—)$/);
      if (r.verdict === undefined) expect(reasonOf(r)).not.toBe("—");
    }
    expect(verdictOf({ ...committed!.results[0]!, verdict: undefined, skipped: "no pool holds collateral" })).toBe("skipped");
    expect(verdictOf({ ...committed!.results[0]!, verdict: undefined, error: "boom" })).toBe("not built");
  });

  it("carries the proof: each twin accepted by both, each attack refused by the same script on both", () => {
    expect(proof?.cases.length).toBeGreaterThan(0);
    for (const c of proof!.cases) {
      expect(c.control.practice.refusedBy).toEqual([]);
      expect(c.control.chain.refusedBy).toEqual([]);
      expect(c.practice.refusedBy).toEqual(c.chain.refusedBy);
    }
  });
});
