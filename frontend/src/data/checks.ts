// Checks of a market's terms, made in the browser. Anyone can open a market:
// with a valid creation message, naming this deployment's attestor group, and
// still a trap (observed before trading closes, observed after it can be
// resolved, resolved by a key or script nobody here knows, naming the hosted
// keeper with a question it cannot read, a market resolved by other markets that trades after one of them closes, or locked until
// 2099). These checks say so on the market page and keep such markets out of
// the default market list. Pure: no I/O, so both clients and the pages share
// them and they are unit-tested.

import { adaUsdQuestion, adaUsdTerms, CHALLENGES, type Challenge, formulaMarketIds, questionText } from "verdict-off-chain";
import { phaseOf } from "./phase";
import { PHASES, type Market, type MarketWarning, type PosixMs } from "./types";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

/** Further away than this, a cutoff or a resolution timeout is not a plausible market's. */
export const YEAR_MS = 365 * DAY;

/** Longest plausible wait from the cutoff to the resolution timeout (markets opened here allow a day; staged ones a week). */
export const MAX_RESOLUTION_MS = 30 * DAY;

/**
 * A proposal must land before the resolution timeout, and the sources serve
 * the observation's candle only once it has passed: an observation less
 * than this before the timeout cannot be proposed in time.
 */
export const PROPOSE_MARGIN_MS = MIN;

const utc = (t: PosixMs) => `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** What this app's checks find wrong with a market's terms, serious ones ahead of cautions. */
export function marketWarnings(m: Market, now: PosixMs): MarketWarning[] {
  const d = m.datum;
  const out: MarketWarning[] = [];

  // The question.
  if (!m.question) {
    if (m.questionError) {
      out.push({
        level: "caution",
        code: "question-unread",
        tag: "Question not read",
        text: `The market's question could not be read just now: ${m.questionError.replace(/[.\s]+$/, "")}. The checks that need it were skipped; it is read again on the next refresh.`,
      });
    } else {
      out.push({
        level: "serious",
        code: "question-unknown",
        tag: "Unknown question",
        text: "No published question, and no message of the market's transactions, reproduces its question hash: nobody can tell what it asks.",
      });
    }
  }

  // When an ADA/USD question is observed.
  const terms = m.question ? adaUsdTerms(m.question) : null;
  if (terms) {
    const at = terms.observeAt;
    if (at < d.cutoff) {
      out.push({
        level: "serious",
        code: "observe-before-cutoff",
        tag: "Observed before cutoff",
        text: `The question is observed at ${utc(at)}, before trading closes at ${utc(d.cutoff)}: its answer can be known while the market still trades.`,
      });
    } else if (at + PROPOSE_MARGIN_MS > d.resolutionTimeout) {
      out.push({
        level: "serious",
        code: "observe-after-timeout",
        tag: "Observed after timeout",
        text: `The question is observed at ${utc(at)}, but a result may be proposed only until ${utc(d.resolutionTimeout)}. The market can only time out, and then every token pays half a unit.`,
      });
    } else if (at !== d.cutoff && !m.staged) {
      // The operator's staged markets are observed after their cutoff on purpose (their stage record says when).
      out.push({
        level: "caution",
        code: "observe-not-at-cutoff",
        tag: "Observed after cutoff",
        text: `The question is observed at ${utc(at)}, not when trading closes (${utc(d.cutoff)}). Markets opened in this app are observed at the cutoff.`,
      });
    }
  }

  // How the question says a wrong proposal is stopped, against the guardian the market recorded. The text is fixed by
  // the question hash, so a market opened from the older template keeps the veto sentence after its guardian became
  // the dispute script; the recorded guardian is what applies.
  const stated = terms && m.question ? challengeStated(m.question, terms.threshold, terms.observeAt) : null;
  if (stated === "veto" && m.dispute) {
    out.push({
      level: "caution",
      code: "challenge-text",
      tag: "Question names a veto",
      text: "The question says a 2-of-3 guardian may veto a wrong proposal, but the guardian this market recorded is the open dispute script: anyone may dispute a proposal by locking the bond, and the arbiter decides. The question's text is fixed by its hash, so it cannot be corrected; the recorded guardian is what applies.",
    });
  } else if (stated === "dispute" && m.dispute === null) {
    out.push({
      level: "caution",
      code: "challenge-text",
      tag: "Question names disputes",
      text: "The question says anyone may dispute a wrong proposal by locking a bond, but the guardian this market recorded is not this deployment's dispute script, so no dispute can be opened here. The recorded guardian is what applies.",
    });
  }

  // Resolved by other markets: the derived instance takes only the outcome its
  // formula gives from them, so the resolver is known. What remains is when
  // the legs close, and whether they are all there.
  if (m.derived?.legs) {
    const { legs } = m.derived;
    const first = legs.reduce<(typeof legs)[number] | null>((a, l) => (a === null || l.cutoff < a.cutoff ? l : a), null);
    if (first && d.cutoff > first.cutoff) {
      out.push({
        level: "serious",
        code: "derived-leg-closes-first",
        tag: "Leg closes earlier",
        text: `Trading closes at ${utc(d.cutoff)}, after market ${first.marketId.slice(0, 10)}…, one of the markets it is resolved by, closes at ${utc(first.cutoff)}: its answer can be known while this market still trades.`,
      });
    }
    const missing = formulaMarketIds(m.derived.formula).filter((id) => !legs.some((l) => l.marketId === id));
    if (missing.length > 0 && d.status.type === "Open") {
      const one = missing.length === 1;
      const ids = missing.map((id) => `${id.slice(0, 10)}…`).join(", ");
      out.push({
        level: "serious",
        code: "derived-leg-missing",
        tag: "Leg missing",
        text: `${one ? "One of the markets" : `${missing.length} of the markets`} it is resolved by (${ids}) ${one ? "is" : "are"} not among this deployment's markets, or ${one ? "was" : "were"} retired. A missing market never gives a result, so unless the others settle the outcome, this market times out and every token pays half a unit.`,
      });
    }
  }

  // Resolved by this build's hosted keeper: it proposes only on an ADA/USD threshold question it can read.
  // A market that names the keeper and asks anything else is never proposed, and can only time out.
  if (m.keeper && m.question && !terms) {
    out.push({
      level: "serious",
      code: "keeper-terms",
      tag: "Keeper cannot read",
      text: "The hosted keeper resolves this market, but its question is not an ADA/USD threshold question the keeper reads, so the keeper never proposes a result. With no proposal by the timeout, every token pays half a unit.",
    });
  }

  // Who resolves it: this build's attestor group, DAO or hosted keeper, other markets by a formula it found, the
  // deployment operator's key (the key of the markets its stage record names), or in practice mode one of the
  // session's own wallets.
  if (!m.attestor && !m.dao && !m.derived && !m.staged && !m.operatorResolver && !m.keeper && !m.practiceResolver) {
    const r = d.resolver;
    if (r.type === "Single" && r.credential.type === "VerificationKey") {
      out.push({
        level: "serious",
        code: "resolver-key",
        tag: "Unknown resolver",
        text: "A single key, unknown to this app, resolves this market: whoever holds it proposes the result alone. The challenge window is the only check on a wrong proposal, and with no proposal every token pays half a unit.",
      });
    } else {
      out.push({
        level: "serious",
        code: "resolver-unknown",
        tag: "Unknown resolver",
        text: "The resolver is a script unknown to this app. It may be one nobody can satisfy, and then the market can only time out.",
      });
    }
  }

  // How long collateral can stay locked before anything is proposed.
  if (d.resolutionTimeout > now + YEAR_MS) {
    out.push({
      level: "serious",
      code: "timeout-far",
      tag: "Far-off timeout",
      text: `A result may be proposed until ${utc(d.resolutionTimeout)}, more than a year from now: collateral can stay locked until then.`,
    });
  } else if (d.resolutionTimeout - d.cutoff > MAX_RESOLUTION_MS) {
    const days = Math.round((d.resolutionTimeout - d.cutoff) / DAY);
    out.push({
      level: "serious",
      code: "timeout-far",
      tag: "Far-off timeout",
      text: `A result may be proposed until ${utc(d.resolutionTimeout)}, ${days} days after trading closes: collateral can stay locked that long.`,
    });
  }

  return out.sort((a, b) => (a.level === b.level ? 0 : a.level === "serious" ? -1 : 1));
}

/** Which version of the ADA/USD question's challenge sentence a question carries, or null when it is neither. */
export function challengeStated(q: NonNullable<Market["question"]>, threshold: string, observeAt: PosixMs): Challenge | null {
  const text = questionText(q);
  return CHALLENGES.find((c) => questionText(adaUsdQuestion(threshold, observeAt, c)) === text) ?? null;
}

/** True when a check found something serious: the market is left out of the default list. */
export function isUnverified(m: Pick<Market, "warnings">): boolean {
  return (m.warnings ?? []).some((w) => w.level === "serious");
}

/**
 * The market list's order: by phase (trading at the top, expired at the
 * bottom), then by cutoff, latest at the top. A cutoff more than a year away
 * is not believed: such a market sorts last in its phase instead of topping
 * the list for ever.
 */
export function sortMarkets<M extends Pick<Market, "datum">>(markets: readonly M[], now: PosixMs): M[] {
  const key = (m: M) => ({
    phase: PHASES.indexOf(phaseOf(m.datum, now).phase),
    far: m.datum.cutoff > now + YEAR_MS ? 1 : 0,
    cutoff: m.datum.cutoff,
  });
  return markets
    .map((m) => ({ m, k: key(m) }))
    .sort((a, b) => a.k.phase - b.k.phase || a.k.far - b.k.far || b.k.cutoff - a.k.cutoff)
    .map((x) => x.m);
}
