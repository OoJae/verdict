// The DAO poll panel as markup. The tests run in Node without a DOM, so the
// panel is rendered to a string with react-dom/server and read as text.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { demoDaoInfo, demoMarketId, demoMarkets } from "../data/mock/fixtures";
import type { Market, PollView } from "../data/types";
import { shortAddress } from "../lib/format";
import { DaoPollPanel } from "./DaoPollPanel";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const HOUR = 3_600_000;
const base = demoMarkets(NOW).find((m) => m.datum.marketId === demoMarketId("dao-voting"))!;
const voting = base.dao!.polls![0]!;
const VARIANT = `addr_test1z${"q".repeat(90)}variant1`; // only shown, never parsed

const withPolls = (polls: PollView[], version: "current" | "v1" = "current"): Market => ({
  ...base,
  dao: { ...base.dao!, version, polls },
});

/** The panel's text, tags dropped and entities read back. */
function text(m: Market): string {
  return renderToStaticMarkup(createElement(DaoPollPanel, { m, dao: demoDaoInfo(), now: NOW }))
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

/** A voting poll whose draft ended an hour before the market's event. */
function early(id = "ee".repeat(32)): PollView {
  const draftEnd = base.datum.resolveAfter - HOUR;
  return {
    ...voting,
    id,
    times: { start: draftEnd - HOUR, draftEnd, votingEnd: draftEnd + 24 * HOUR, tallyEnd: draftEnd + 36 * HOUR },
  };
}

const CAUTION = "This poll sits at the proposal script with a stake key attached";
const EARLY = "Cannot propose: opened before the event";
const VOTING = "Stakers vote Yes, No or Void with their whole stake.";

describe("the DAO poll panel", () => {
  it("cautions about a poll at the proposal script with a stake key attached, and only about that one", () => {
    const t = text(withPolls([{ ...voting, stakeVariantAddress: VARIANT }]));
    expect(t).toContain(CAUTION);
    expect(t).toContain(shortAddress(VARIANT));
    expect(t).toContain("so it can decide this market. Tools that read only the DAO's address do not show it.");
    expect(text(withPolls([voting]))).not.toContain(CAUTION);
  });

  it("marks a current-build market's poll whose draft ends before the event, instead of showing it as the market's poll", () => {
    const t = text(withPolls([{ ...early(), stakeVariantAddress: VARIANT }]));
    expect(t).toContain(EARLY);
    expect(t).toContain("No poll that can propose is open on this market yet.");
    expect(t).not.toContain(VOTING);
    expect(t).not.toContain(CAUTION); // it cannot decide this market, wherever it sits
    expect(t).not.toContain("Cast so far"); // its ballots are not shown as this market's votes
  });

  it("shows the market's own poll above the early one, apart from it", () => {
    const t = text(withPolls([early(), voting]));
    expect(t).toContain(VOTING);
    expect(t).toContain("Cast so far");
    expect(t).toContain(EARLY);
    expect(t.indexOf(VOTING)).toBeLessThan(t.indexOf(EARLY));
    expect(t).not.toContain("No poll");
  });

  it("keeps every poll of an original-build market, which takes a poll voted on before the event", () => {
    const t = text(withPolls([early()], "v1"));
    expect(t).not.toContain(EARLY);
    expect(t).toContain(VOTING);
    expect(t).toContain("This market names the original build of the effect scripts.");
  });
});
