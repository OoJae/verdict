// The DAO poll of a DAO-resolved market (L2): its phase and window, the
// votes per option, what a winner needs, and what happens next. Polls are
// moved along by anyone (the off-chain keeper does it on preprod); this panel
// only reads them.

import { POLL_START_MS, stakePartOf } from "verdict-off-chain";

import { noWinnerReason, POLL_OPTIONS, POLL_PHASE_LABEL, pollDeadline, pollPhaseAt, splitPolls, voteTotal, votesFor } from "../data/dao";
import type { DaoInfo, Market, PollPhase, PollView, VoteTotals } from "../data/types";
import { formatCount, formatDateTime, formatPercent, formatWindow, shortAddress, shortHex } from "../lib/format";
import { Copy } from "./Copy";
import { Countdown } from "./Countdown";

/** Market-phase colours reused for poll phases. */
const PHASE_CLASS: Record<PollPhase, string> = {
  Draft: "phase-closed",
  Rejectable: "phase-expired",
  Voting: "phase-trading",
  VotingClosed: "phase-challenge",
  Tally: "phase-challenge",
  Ended: "phase-final",
};

/** The kind of stake part a stake-variant address has, worded as the CLI words it. */
const STAKE_PART = { key: "a stake key", script: "a stake script", pointer: "a stake pointer" } as const;

const NEXT =
  "When the tally window ends, anyone can end the poll; the same transaction proposes the winner on this market. " +
  "The usual challenge window follows.";

function VoteRows({ totals, token, lead }: { totals: VoteTotals; token: string; lead: string | null }) {
  const total = voteTotal(totals);
  return (
    <div className="vote-rows">
      {POLL_OPTIONS.map((o) => {
        const v = votesFor(totals, o);
        const share = total > 0n ? Number(v) / Number(total) : 0;
        return (
          <div key={o} className={`vote-row ${lead === o ? "lead" : ""}`}>
            <span>{o}</span>
            <div className="prob-bar">
              <span style={{ width: `${share * 100}%` }} />
            </div>
            <span className="mono small">
              {formatCount(v)} {token}
              {total > 0n && <span className="muted"> · {formatPercent(share)}</span>}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** The stake part of `address` for the caution; "a stake part" when its header cannot be read. */
function stakePartText(address: string): string {
  const part = stakePartOf(address);
  return part ? STAKE_PART[part] : "a stake part";
}

function phaseText(p: PollView, phase: PollPhase, token: string): string {
  switch (phase) {
    case "Draft":
      return `Opened by a staker and waiting to be accepted (it needs ${formatCount(p.thresholds.accept)} ${token} of cosigning stake). Voting opens once it is accepted.`;
    case "Rejectable":
      return "The draft was not accepted in time. Anyone can reject it; no vote takes place.";
    case "Voting":
      return "Stakers vote Yes, No or Void with their whole stake. Ballots are counted after voting closes.";
    case "VotingClosed":
      return "Voting is over. Anyone can start the tally; the ballots are then counted into the poll.";
    case "Tally":
      return "The ballots are being counted. Anyone can count the remaining ones until the tally window closes.";
    case "Ended":
      return p.winner
        ? `The tally window is over. Anyone can end the poll; the same transaction proposes ${p.winner.outcome} on this market.`
        : "The tally window is over without a winner. Ending the poll proposes nothing.";
  }
}

function ResultLine({ p, phase, token }: { p: PollView; phase: PollPhase; token: string }) {
  if (!p.tally) return null;
  if (p.winner) {
    const verb = phase === "Ended" ? "Winner" : "Leading";
    return (
      <p className="small">
        {verb}: <strong>{p.winner.outcome}</strong> with {formatCount(p.winner.votes)} {token}.
        {phase !== "Ended" && " The result is fixed when the tally window closes."}
      </p>
    );
  }
  const why = noWinnerReason(p.tally, p.thresholds.execute);
  const text =
    why === "tie"
      ? "No winner: the top options are tied."
      : why === "below threshold"
        ? `No winner: the top option has less than ${formatCount(p.thresholds.execute)} ${token}.`
        : phase === "Ended"
          ? "No winner: no votes were counted."
          : "No votes counted yet.";
  return <p className="small muted">{text}{why && why !== "no votes" && phase !== "Ended" ? " More ballots may still be counted." : ""}</p>;
}

function Poll({ p, m, now, token }: { p: PollView; m: Market; now: number; token: string }) {
  const phase = pollPhaseAt(p, now);
  const deadline = pollDeadline(p, phase);
  const d = m.datum;
  /**
   * The current effects check a poll's scheduled draft end (RE4), and a poll
   * that fails the check is shown apart (EarlyPoll); v1 effects take any poll.
   */
  const checked = m.dao?.version === "current";
  return (
    <div className="stack tight poll">
      <div className="row gap wrap">
        <span className={`badge ${PHASE_CLASS[phase]}`}>{POLL_PHASE_LABEL[phase]}</span>
        {deadline && <Countdown at={deadline.at} now={now} label={deadline.label} />}
      </div>
      <p>{phaseText(p, phase, token)}</p>
      {p.stakeVariantAddress && (
        <p className="warn small">
          This poll sits at the proposal script with {stakePartText(p.stakeVariantAddress)} attached (
          <Copy value={p.stakeVariantAddress} display={shortAddress(p.stakeVariantAddress)} label="poll address" />), not at the DAO's poll address.
          The DAO and this market's effect scripts count it like any other poll, so it can decide this market. Tools that read
          only the DAO's address do not show it.
        </p>
      )}

      {p.status === "Draft" && p.cosigningStake !== null && (
        <p className="small">
          Cosigned with {formatCount(p.cosigningStake)} {token} of {formatCount(p.thresholds.accept)} needed.
        </p>
      )}

      {p.tally && (
        <>
          <div className="muted small">Counted</div>
          <VoteRows totals={p.tally} token={token} lead={p.winner?.outcome ?? null} />
        </>
      )}
      {p.uncounted && (p.uncounted.votes > 0 || !p.tally) && (
        <>
          <div className="muted small">
            {p.tally ? "Cast, not yet counted" : "Cast so far"} ({p.uncounted.votes} ballot{p.uncounted.votes === 1 ? "" : "s"})
          </div>
          {p.uncounted.votes > 0 ? (
            <VoteRows totals={p.uncounted.totals} token={token} lead={null} />
          ) : (
            <p className="small muted">No ballots yet.</p>
          )}
        </>
      )}
      {!p.tally && !p.uncounted && p.status !== "Draft" && (
        <p className="small muted">The ballots cast so far could not be read.</p>
      )}

      <ResultLine p={p} phase={phase} token={token} />
      <p className="small">
        A winner needs at least {formatCount(p.thresholds.execute)} {token} and more votes than each other option. A tie,
        or a top option below that, ends the poll without a proposal.
      </p>
      {phase !== "Ended" && phase !== "Rejectable" && <p className="muted small">{NEXT}</p>}
      {phase === "Ended" && p.winner && (
        <p className="muted small">
          The usual challenge window follows:{" "}
          {m.dispute ? "anyone can dispute the proposal by locking the bond" : "the guardian can veto"} before it is final.
        </p>
      )}
      {p.times.tallyEnd > d.resolutionTimeout && (
        <p className="warn small">
          This poll's tally window closes after the market's resolution timeout ({formatDateTime(d.resolutionTimeout)}), so
          ending it cannot propose.
        </p>
      )}
      {!checked && p.times.tallyEnd < d.resolveAfter && (
        <p className="muted small">Proposals open at {formatDateTime(d.resolveAfter)}; the poll can propose from then.</p>
      )}

      <dl className="kv small">
        <div>
          <dt>Poll</dt>
          <dd>
            <Copy value={p.id} display={shortHex(p.id)} label="poll id" />
          </dd>
        </div>
        <div>
          <dt>Draft</dt>
          {/* The scheduled end, which RE4 reads: a poll accepted early is voting before it. */}
          <dd>set to end {formatDateTime(p.times.draftEnd)}</dd>
        </div>
        <div>
          <dt>Voting</dt>
          <dd>until {formatDateTime(p.times.votingEnd)}</dd>
        </div>
        <div>
          <dt>Tally</dt>
          <dd>until {formatDateTime(p.times.tallyEnd)}</dd>
        </div>
      </dl>
    </div>
  );
}

/**
 * A poll that lists a current-build market's effects but whose draft ends
 * before the market's event (`opensBeforeEvent`). The effects refuse it
 * (RE4), so it is not the market's poll whatever its votes, and only what it
 * is and when it ran are shown.
 */
function EarlyPoll({ p, m, now }: { p: PollView; m: Market; now: number }) {
  const phase = pollPhaseAt(p, now);
  return (
    <div className="stack tight poll">
      <div className="row gap wrap">
        <span className="badge phase-expired">Cannot propose: draft ends before the event</span>
        <span className={`badge ${PHASE_CLASS[phase]}`}>{POLL_PHASE_LABEL[phase]}</span>
      </div>
      <p className="small muted">
        This poll lists this market's three options, but its draft is set to end at {formatDateTime(p.times.draftEnd)},
        before the market's event time ({formatDateTime(m.datum.resolveAfter)}). The market's effect scripts accept only a
        poll whose draft is set to end at or after the event, however early it is accepted, so ending this one proposes
        nothing, whatever its votes.
      </p>
      <dl className="kv small">
        <div>
          <dt>Poll</dt>
          <dd>
            <Copy value={p.id} display={shortHex(p.id)} label="poll id" />
          </dd>
        </div>
        <div>
          <dt>Voting</dt>
          <dd>until {formatDateTime(p.times.votingEnd)}</dd>
        </div>
      </dl>
    </div>
  );
}

/** What the market's status says about its poll once something was proposed. */
function closedText(m: Market, now: number): string | null {
  const s = m.datum.status;
  switch (s.type) {
    case "Open":
      return null;
    case "Proposed":
      return now < s.finalizeAfter
        ? `The poll is closed and its result is the proposal: ${s.outcome}. It becomes final after the challenge window unless ${m.dispute ? "someone disputes it" : "the guardian vetoes"}.`
        : `The poll is closed and its result is the proposal: ${s.outcome}. The challenge window has passed; it is final.`;
    case "Disputed":
      return m.dispute
        ? `The poll is closed and its result was the proposal: ${s.proposed}. It was disputed; the arbiter decides.`
        : `The poll is closed and its result was the proposal: ${s.proposed}. The guardian vetoed it; the market is in dispute.`;
    case "Decided":
      return m.dispute
        ? `The poll is closed. Its proposal was disputed, and the market was decided ${s.outcome}.`
        : `The poll is closed. Its proposal was vetoed, and the guardian decided ${s.outcome}.`;
  }
}

export function DaoPollPanel({ m, dao, now }: { m: Market; dao: DaoInfo | null; now: number }) {
  const md = m.dao;
  if (!md) return null;
  const token = dao?.stakeToken.label ?? "staked tokens";
  // Until the DAO's settings are read, the panel names no token rather than saying "staked tokens stakers".
  const deciders = dao ? `${dao.stakeToken.label} stakers` : "The DAO's stakers";
  const closed = closedText(m, now);
  const timedOut = m.datum.status.type === "Open" && now > m.datum.resolutionTimeout;
  const polls = md.polls ?? [];
  const { own, early } = splitPolls(md.version, polls, m.datum.resolveAfter);
  return (
    <div className="card">
      <h2>DAO poll</h2>
      <p className="muted small">
        {deciders} decide this market: a poll's options are its three effect scripts (Yes, No, Void), and the
        winning one proposes that side.
      </p>

      {md.version === "v1" && (
        <p className="warn small">
          This market names the original build of the effect scripts. They accept any winning poll that lists them, including
          one with a single option or one voted on before the event; the guardian's veto is the check. Markets created
          since name effects that require all three options and a draft set to end at or after the event.
        </p>
      )}

      {closed && <div className="verdict info">{closed}</div>}
      {timedOut && (
        <div className="verdict warn">
          The resolution window closed without a proposal: every token pays half a unit, and a poll can no longer propose.
        </div>
      )}

      {md.polls === null && <p className="err small">The DAO's polls could not be read. They are read again on the next refresh.</p>}

      {md.polls !== null && own.length === 0 && !closed && (
        <div className="stack tight">
          <p>{early.length > 0 ? "No poll that can propose is open on this market yet." : "No poll is open on this market yet."}</p>
          {dao && (
            <p className="muted small">
              A staker with at least {formatCount(dao.thresholds.create)} {token} opens one. It then runs a draft (
              {formatWindow(dao.timings.draftLength)}), voting ({formatWindow(dao.timings.votingLength)}) and a tally (
              {formatWindow(dao.timings.tallyLength)}). A winner needs at least {formatCount(dao.thresholds.execute)} {token}{" "}
              and more votes than each other option.
            </p>
          )}
          {dao && md.version === "current" && (
            <p className="muted small">
              A poll's draft must be set to end at or after the event time ({formatDateTime(m.datum.resolveAfter)}), even if
              it is accepted earlier, so a poll must start at or after{" "}
              {formatDateTime(m.datum.resolveAfter - dao.timings.draftLength)}. Verdict's command-line tool starts a poll{" "}
              {formatWindow(POLL_START_MS)} after opening it, so with it a staker can open one from{" "}
              {formatDateTime(m.datum.resolveAfter - dao.timings.draftLength - POLL_START_MS)}.
            </p>
          )}
          <p className="muted small">{NEXT}</p>
        </div>
      )}

      {closed && polls.length > 0 && (
        <p className="muted small">
          {polls.length === 1 ? "Another poll is" : `${polls.length} other polls are`} still open on this market; ending{" "}
          {polls.length === 1 ? "it" : "them"} proposes nothing.
        </p>
      )}
      {own.map((p) => (
        <Poll key={p.id} p={p} m={m} now={now} token={token} />
      ))}
      {early.map((p) => (
        <EarlyPoll key={p.id} p={p} m={m} now={now} />
      ))}
    </div>
  );
}
