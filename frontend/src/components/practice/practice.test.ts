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
import { MOMENT_LABEL, MOMENTS } from "../../data/practice";
import { PRACTICE_SUPERSEDED } from "../../data/practice/switch";
import type { KeeperInfo, Market } from "../../data/types";
import { MarketRow } from "../../pages/Markets";
import { entryError } from "./entry";
import { KeeperCard, keeperTitle } from "./Keeper";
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
