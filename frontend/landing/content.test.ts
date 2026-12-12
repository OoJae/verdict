// The landing page's facts, from the committed records, and the HTML they fill.

import { describe, expect, it } from "vitest";
import { ada, buildContent, featuredMarkets, fillTemplate, questionHtml, stampAt, utc, type Records } from "./content";
import { readFileSync } from "node:fs";
import frontendPackage from "../package.json";

const deployments = import.meta.glob<unknown>("../../deployments/*.json", { eager: true, import: "default" });
const attackFiles = import.meta.glob<unknown>("../../reports/attacks/*.json", { eager: true, import: "default" });
const aikenToml = readFileSync(new URL("../../on-chain/aiken.toml", import.meta.url), "utf8");
const record = (name: string) => deployments[`../../deployments/${name}`] ?? null;

const committed: Records = {
  stage: record("preprod.stage.json"),
  disputeDemo: record("preprod.dispute-demo.json"),
  dispute: record("preprod.dispute.json"),
  attestor: record("preprod.attestor.json"),
  attackFiles,
  aikenToml,
  frontendPackage,
};

type Json = Record<string, unknown>;
const marketsOf = (r: unknown) => ((r as Json | null)?.markets as Json[] | undefined) ?? [];

describe("the committed records", () => {
  const c = buildContent(committed);

  it("counts each market in the stage and staged-dispute records once", () => {
    const ids = new Set([...marketsOf(committed.stage), ...marketsOf(committed.disputeDemo)].map((m) => m.marketId));
    expect(c.marketCount).toBe(ids.size);
    expect(c.marketCount).toBeGreaterThan(0);
  });

  it("counts validator tests and refused attack transactions as the attack report holds them", () => {
    let tests = 0;
    let rejections = 0;
    let modules = 0;
    for (const f of Object.values(attackFiles) as Json[]) {
      if (f.suite === "aiken") {
        for (const m of f.modules as { tests: unknown[] }[]) {
          tests += m.tests.length;
          modules += 1;
        }
      } else {
        for (const k of f.cases as { rejections: unknown[] }[]) rejections += k.rejections.length;
      }
    }
    expect(c.validatorTests).toBe(tests);
    expect(c.validatorModules).toBe(modules);
    expect(c.refusedAttacks).toBe(rejections);
    expect(tests).toBeGreaterThan(rejections);
  });

  it("reads the bond, the attestor group and the tool versions", () => {
    const bond = (committed.dispute as Json).bond as string;
    expect(c.disputeBond).toBe(ada(bond));
    expect(c.attestorThreshold).toBe((committed.attestor as Json).threshold);
    expect(c.attestorSize).toBe((committed.attestor as Json).size);
    expect(c.aikenVersion).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(c.contractsLibraryVersion).toMatch(/^v0\.\d+\.\d+$/);
    expect(c.meshVersion).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("features three staged markets, live ones at the top, each linking to its page in the app", () => {
    expect(c.featured).toHaveLength(3);
    const staged = new Map(marketsOf(committed.stage).map((m) => [m.marketId, m]));
    for (const m of c.featured) {
      expect(m.id).toMatch(/^[0-9a-f]{64}$/);
      expect(staged.has(m.id)).toBe(true);
      expect(m.question).toBe(((staged.get(m.id)!.question as Json).title as string).trim());
    }
    const doneAt = c.featured.findIndex((m) => m.result !== null);
    if (doneAt >= 0) expect(c.featured.slice(doneAt).every((m) => m.result !== null)).toBe(true);
    const html = fillTemplate("{{ featuredMarkets }}", c, Date.parse("2026-12-12T00:00:00Z"));
    for (const m of c.featured) expect(html).toContain(`href="/app/#/market/${m.id}"`);
    for (const m of c.featured) {
      expect(html).toContain(`Trading until ${utc(m.cutoff)}`);
      if (m.observeAt !== null) expect(html).toContain(`Observation ${utc(m.observeAt)}`);
    }
    expect(html.match(/<a class="market-row"/g)).toHaveLength(3);
  });
});

describe("featured markets", () => {
  const tx = (n: number) => n.toString(16).padStart(64, "0");
  const base = (over: Json) => ({
    marketId: tx(Math.floor(Math.random() * 1e9)),
    question: { title: "Q?" },
    timeline: { cutoff: "2026-12-20T00:00:00Z", claimDeadline: "2027-03-31T00:00:00Z" },
    txs: { create: tx(1) },
    ...over,
  });

  it("reads each outcome from the record's transactions", () => {
    const list = featuredMarkets(
      {
        markets: [
          base({ label: "final", proposed: "Yes", txs: { propose: tx(2) } }),
          base({ label: "void", proposed: "Yes", txs: { propose: tx(2), veto: tx(3) } }),
          base({ label: "arb", proposed: "Yes", decided: "No", txs: { propose: tx(2), veto: tx(3), arbitrate: tx(4) } }),
          base({ label: "timeout", txs: { "redeem:bob": tx(5) } }),
          base({ label: "live" }),
        ],
      },
      9,
    );
    expect(list.map((m) => [m.label, m.result])).toEqual([
      ["live", null],
      ["final", "Yes"],
      ["void", "Void"],
      ["arb", "No"],
      ["timeout", "TimedOut"],
    ]);
  });

  it("skips malformed entries and survives missing records", () => {
    expect(featuredMarkets({ markets: [{ marketId: "nope" }, base({ question: null }), base({ timeline: {} })] })).toEqual([]);
    const empty = buildContent({ stage: null, disputeDemo: null, dispute: null, attestor: null, attackFiles: {}, aikenToml: "", frontendPackage: null });
    expect(empty).toMatchObject({ marketCount: 0, validatorTests: 0, refusedAttacks: 0, disputeBond: null, featured: [] });
  });
});

describe("phase stamps", () => {
  const m = { cutoff: 1000, claimDeadline: 5000, result: null };
  it("follows the clock for a live market and the record for a resolved one", () => {
    expect(stampAt(m, 999)).toEqual({ text: "Trading", tone: "trading" });
    expect(stampAt(m, 1001)).toEqual({ text: "Closed", tone: "quiet" });
    expect(stampAt({ ...m, result: "No" }, 2000)).toEqual({ text: "Final · No", tone: "final" });
    expect(stampAt({ ...m, result: "TimedOut" }, 2000).text).toBe("Timed out");
    expect(stampAt({ ...m, result: "Yes" }, 6000).text).toBe("Expired");
  });
});

describe("the template", () => {
  const c = buildContent(committed);
  it("fills every placeholder, escapes text, and refuses unknown names", () => {
    expect(fillTemplate("<b>{{ marketCount }}</b> {{validatorTests}}", c, 0)).toBe(`<b>${c.marketCount}</b> ${c.validatorTests.toLocaleString("en-US")}`);
    expect(() => fillTemplate("{{ nope }}", c, 0)).toThrow(/unknown placeholder/);
    const evil = { ...c, featured: [{ ...c.featured[0]!, question: '<script>"x"</script>' }] };
    expect(fillTemplate("{{ featuredMarkets }}", evil, 0)).not.toContain("<script>");
  });

  it("keeps the pair, the price and the time of a question on one line", () => {
    expect(questionHtml("Will ADA/USD be at or above 0.1300 USD at 2026-12-31 00:00 UTC?")).toBe(
      'Will <span class="nowrap">ADA/USD</span> be at or above <span class="nowrap">0.1300&nbsp;USD</span> at <span class="nowrap">2026-12-31&nbsp;00:00&nbsp;UTC</span>?',
    );
    expect(questionHtml("Rain in <Lagos>?")).toBe("Rain in &lt;Lagos&gt;?");
  });

  it("prints amounts and times as the README does", () => {
    expect(ada("50000000")).toBe("50 tADA");
    expect(ada("1500000")).toBe("1.5 tADA");
    expect(ada("x")).toBeNull();
    expect(utc(Date.parse("2026-12-30T00:00:00Z"))).toBe("2026-12-30 00:00 UTC");
  });
});
