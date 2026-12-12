// Price cover in the data layer (spec §13): which markets cover a holder's
// worry, what the cover costs from a trade quote, and the payoff tables. The
// rules are the SDK's (verdict-off-chain protect.ts); this maps the UI's
// types onto them. Shared by ChainClient and MockClient.

import { adaUsdTerms, type CoverCandidate, coverPayoff, coverTokensFor, findCover, suggestedPayout, usdPrice, writerPayoff } from "verdict-off-chain";

import type { CoverRequest, WriteCoverRequest } from "./client";
import { VerdictError } from "./client";
import type { AssetClass, CoverMatch, CoverQuote, Market, MarketDatum, PosixMs, TradeQuote, WriteCoverPreview } from "./types";

/** Default cover: what a further 10% fall below the worry price would take off the holding. */
export const COVER_DEFAULT_DROP_BPS = 1000;

/** Can new positions still be bought on it? */
const trading = (d: MarketDatum, now: PosixMs) => d.status.type === "Open" && now < d.cutoff;

function checkRequest(req: CoverRequest): void {
  if (req.holding <= 0n) throw new VerdictError("Enter the ADA you hold.");
  const w = usdPrice(req.worry);
  if (w === null || w <= 0n) throw new VerdictError("Enter the price you are worried about in USD per ADA, like 0.30.");
  if (!Number.isFinite(req.date)) throw new VerdictError("Choose a date.");
  if (req.payout !== undefined && req.payout <= 0n) throw new VerdictError("Choose a payout above zero.");
}

/** Markets that cover the request, best at the top (SDK `findCover`): serious warnings count, cautions do not. */
export function coverMatches(markets: readonly Market[], req: CoverRequest, usd: readonly AssetClass[], now: PosixMs): CoverMatch[] {
  checkRequest(req);
  const byId = new Map(markets.map((m) => [m.datum.marketId, m]));
  const cands: CoverCandidate[] = markets.map((m) => ({
    marketId: m.datum.marketId,
    question: m.question,
    questionVerified: m.questionVerified,
    tradable: trading(m.datum, now),
    collateral: m.datum.collateral,
    warnings: (m.warnings ?? []).filter((w) => w.level === "serious").map((w) => w.tag),
  }));
  return findCover(cands, req, { usdCollaterals: usd }).map((c) => {
    const d = byId.get(c.marketId)!.datum;
    return {
      marketId: c.marketId,
      threshold: c.terms.threshold,
      observeAt: c.terms.observeAt,
      exact: c.exact,
      thresholdGapBps: c.thresholdGapBps,
      dateGapMs: c.dateGapMs,
      collateral: d.collateral,
      unit: d.unit,
      cutoff: d.cutoff,
    };
  });
}

/** NO tokens for the request on a market: its payout, or the default, in whole tokens. Refuses a market that cannot cover a price. */
export function coverQtyOf(m: Market, req: CoverRequest): bigint {
  checkRequest(req);
  thresholdOf(m);
  const unit = m.datum.unit;
  const payout = req.payout ?? suggestedPayout(req.holding, req.worry, COVER_DEFAULT_DROP_BPS);
  const qty = coverTokensFor(payout, unit);
  if (qty <= 0n) throw new VerdictError("The holding is too small for one token of cover on this market.");
  return qty;
}

/** The threshold of a market's verified ADA/USD question, or a VerdictError when it has none. */
function thresholdOf(m: Market): string {
  const terms = m.question && m.questionVerified ? adaUsdTerms(m.question) : null;
  if (!terms) throw new VerdictError("This market does not ask where ADA/USD will be, in a question this app can verify: it cannot cover a price.");
  return terms.threshold;
}

/** A cover quote from the trade quote of buying `qty` NO. */
export function coverQuoteOf(m: Market, req: CoverRequest, qty: bigint, quote: TradeQuote): CoverQuote {
  const threshold = thresholdOf(m);
  const unit = m.datum.unit;
  const payout = qty * unit;
  const chosen = quote.chosen;
  const premium = chosen ? chosen.collateral : null;
  const error = chosen
    ? null
    : (quote.error ??
      (quote.options.map((o) => ("error" in o ? `${o.route}: ${o.error}` : null)).filter(Boolean).join("; ") ||
        "Nothing in the book sells this much cover now."));
  return {
    marketId: m.datum.marketId,
    qty,
    payout,
    premium,
    premiumBps: premium === null ? null : Number((premium * 10_000n) / payout),
    buy: premium === null ? null : { marketId: m.datum.marketId, action: "buy", side: "No", qty, limit: { num: premium, den: qty } },
    quote,
    payoff: coverPayoff({ holding: req.holding, threshold, worry: req.worry, qty, unit, premium: premium ?? 0n }),
    error,
  };
}

/** The writer's request against a market's terms, in words a user can act on. */
export function checkWriteCover(m: Market, req: WriteCoverRequest, now: PosixMs): void {
  if (req.sets <= 0n) throw new VerdictError("Enter a positive number of sets.");
  if (req.premium <= 0n || req.premium >= m.datum.unit) {
    throw new VerdictError(`The premium must be above zero and below the unit: a buyer would pay more than the cover can pay.`);
  }
  if (!trading(m.datum, now)) throw new VerdictError("Cover can only be written while the market trades.");
  thresholdOf(m);
}

/** What writing cover locks and earns. */
export function writeCoverPreviewOf(m: Market, req: WriteCoverRequest, deposit: bigint, lovelace: bigint, validUntil: PosixMs | null): WriteCoverPreview {
  return {
    deposit,
    lovelace,
    validUntil,
    keepsYes: req.sets,
    payoff: writerPayoff({ sets: req.sets, unit: m.datum.unit, premium: req.premium, mintFeeBps: m.datum.mintFeeBps }),
  };
}
