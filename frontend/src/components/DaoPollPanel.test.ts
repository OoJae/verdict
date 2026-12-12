// The DAO poll panel as markup. The tests run in Node without a DOM, so the
// panel is rendered to a string with react-dom/server and read as text.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { bech32Of } from "verdict-off-chain";
import { describe, expect, it } from "vitest";

import { demoDaoInfo, demoMarketId, demoMarkets } from "../data/mock/fixtures";
import type { DisputeInfo, Market, PollView } from "../data/types";
import { formatDateTime, shortAddress } from "../lib/format";
import { DaoPollPanel } from "./DaoPollPanel";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const HOUR = 3_600_000;
const base = demoMarkets(NOW).find((m) => m.datum.marketId === demoMarketId("dao-voting"))!;
const voting = base.dao!.polls![0]!;
const SCRIPT = "ab".repeat(28);
const STAKE = "cd".repeat(28);
// The proposal script's payment credential with each kind of stake part (CIP-19 header types 1, 3 and 5).
const VARIANT = bech32Of("addr_test", `10${SCRIPT}${STAKE}`);
const WITH_STAKE_SCRIPT = bech32Of("addr_test", `30${SCRIPT}${STAKE}`);
const WITH_POINTER = bech32Of("addr_test", `50${SCRIPT}010203`);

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

const CAUTION = "This poll sits at the proposal script with a stake";
const EARLY = "Cannot propose: draft ends before the event";
const VOTING = "Stakers vote Yes, No or Void with their whole stake.";

describe("the DAO poll panel", () => {
  it("names the stake token once the DAO's settings are read, and no token before", () => {
    expect(text(withPolls([voting]))).toContain(`${demoDaoInfo().stakeToken.label} stakers decide this market`);
    const before = renderToStaticMarkup(createElement(DaoPollPanel, { m: withPolls([voting]), dao: null, now: NOW })).replace(/&#x27;/g, "'");
    expect(before).toContain("The DAO's stakers decide this market");
    expect(before).not.toContain("staked tokens stakers");
  });

  it("cautions about a poll at the proposal script with a stake key attached, and only about that one", () => {
    const t = text(withPolls([{ ...voting, stakeVariantAddress: VARIANT }]));
    expect(t).toContain("This poll sits at the proposal script with a stake key attached (");
    expect(t).toContain(shortAddress(VARIANT));
    expect(t).toContain("so it can decide this market. Tools that read only the DAO's address do not show it.");
    expect(text(withPolls([voting]))).not.toContain(CAUTION);
  });

  it("names the kind of stake part in the caution, as the CLI does: a stake key, a stake script or a stake pointer", () => {
    const with_ = (a: string) => text(withPolls([{ ...voting, stakeVariantAddress: a }]));
    expect(with_(WITH_STAKE_SCRIPT)).toContain("with a stake script attached (");
    expect(with_(WITH_STAKE_SCRIPT)).not.toContain("stake key");
    expect(with_(WITH_POINTER)).toContain("with a stake pointer attached (");
    expect(with_(WITH_POINTER)).not.toContain("stake key");
  });

  it("says the effects check the poll's scheduled draft end, not when voting opens, which can be earlier", () => {
    const t = text(withPolls([early()]));
    expect(t).toContain("accept only a poll whose draft is set to end at or after the event, however early it is accepted");
    expect(t).not.toMatch(/voting opens at or after/i);
    // The no-poll hint says the same, and a voting window is not shown as starting at the draft's end.
    expect(t).toContain("A poll's draft must be set to end at or after the event time");
    const own = text(withPolls([voting]));
    // An accepted poll is voting before its draft's scheduled end: the row gives that end without "until".
    expect(own).toContain(`Draft set to end ${formatDateTime(voting.times.draftEnd)} Voting until ${formatDateTime(voting.times.votingEnd)}`);
    expect(own).not.toContain("Draft until");
    expect(own).not.toContain(`${formatDateTime(voting.times.draftEnd)} to `);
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

  it("says a proposal can be disputed on a market with open disputes, and vetoed on one with a guardian veto", () => {
    const proposed: Market = {
      ...withPolls([voting]),
      datum: { ...base.datum, status: { type: "Proposed", outcome: "Yes", finalizeAfter: NOW + HOUR } },
    };
    const info: DisputeInfo = {
      bond: 50_000_000n,
      hash: "ef".repeat(28),
      address: "addr_test1",
      arbiter: { type: "Script", hash: "09".repeat(28) },
      arbiterLabel: "2-of-3 guardian multisig",
      registerTx: null,
      source: "test",
    };
    const dispute = { info, bond: null, standFrom: null };
    const open = text({ ...proposed, dispute });
    expect(open).toContain("It becomes final after the challenge window unless someone disputes it.");
    expect(open).not.toContain("veto");
    expect(text(proposed)).toContain("unless the guardian vetoes.");
    const disputed = text({ ...proposed, dispute, datum: { ...base.datum, status: { type: "Disputed", proposed: "Yes", decideBy: NOW + HOUR } } });
    expect(disputed).toContain("It was disputed; the arbiter decides.");
    expect(disputed).not.toContain("veto");
  });

  it("says a staker can open a poll with Verdict's command-line tool, without naming a command", () => {
    const t = text(withPolls([]));
    expect(t).toContain("Verdict's command-line tool starts a poll");
    expect(t).not.toContain("dao-poll");
  });

  it("keeps every poll of an original-build market, which takes a poll voted on before the event", () => {
    const t = text(withPolls([early()], "v1"));
    expect(t).not.toContain(EARLY);
    expect(t).toContain(VOTING);
    expect(t).toContain("This market names the original build of the effect scripts.");
  });
});
