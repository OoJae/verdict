// What the price cover page shows (spec §13), apart from React so it can be
// tested: reading the holder's form, describing how close a market comes to
// what was asked, and the payoff lines of a quote and of a writer's preview.

import { adaUsdTerms, usdPrice } from "verdict-off-chain";

import type { CoverRequest } from "../../data/client";
import type { AssetClass, CoverMatch, CoverQuote, Market, PosixMs, WriteCoverPreview } from "../../data/types";
import { formatCollateral, parseUnits } from "../../lib/format";

const DAY = 86_400_000;

/** How far from the asked price and date the SDK's `findCover` still offers a market. */
export const COVER_PRICE_SPAN = "10%";
export const COVER_DATE_SPAN = "3 days";

/** "2026-12-13" (a date input's value) as noon UTC that day, or null. */
export function parseDay(s: string): PosixMs | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12);
  const d = new Date(t);
  return d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) ? t : null;
}

/** The UTC day of `t` as a date input's value. */
export function dayOf(t: PosixMs): string {
  return new Date(t).toISOString().slice(0, 10);
}

export interface CoverForm {
  /** ADA, as typed. */
  holding: string;
  /** USD per ADA, as typed. */
  worry: string;
  /** A date input's value. */
  date: string;
  /** What the cover should pay, in the collateral, as typed; empty for the default. */
  payout: string;
}

/** The request the form asks for, or why it cannot be read yet (null: not filled in). */
export function coverRequestOf(f: CoverForm): { req: CoverRequest } | { error: string | null } {
  if (!f.holding.trim() || !f.worry.trim() || !f.date.trim()) return { error: null };
  const holding = parseUnits(f.holding, 6);
  if (holding === null || holding <= 0n) return { error: "Enter the ADA you hold, like 1000." };
  const w = usdPrice(f.worry.trim());
  if (w === null || w <= 0n) return { error: "Enter a price in USD per ADA, like 0.30." };
  const date = parseDay(f.date);
  if (date === null) return { error: "Choose a date." };
  if (!f.payout.trim()) return { req: { holding, worry: f.worry.trim(), date } };
  const payout = parseUnits(f.payout, 6);
  if (payout === null || payout <= 0n) return { error: "Enter what the cover should pay, above zero, or leave it empty." };
  return { req: { holding, worry: f.worry.trim(), date, payout } };
}

/** "the price you asked, on the day you asked", or how far off a market is. */
export function matchNote(m: CoverMatch): string {
  if (m.exact) return "your price, on your day";
  const parts: string[] = [];
  if (m.thresholdGapBps !== 0) {
    const pct = `${Math.abs(m.thresholdGapBps / 100).toFixed(2).replace(/\.?0+$/, "")}%`;
    parts.push(m.thresholdGapBps > 0 ? `${pct} above your price` : `${pct} below your price`);
  } else parts.push("your price");
  const days = Math.round(Math.abs(m.dateGapMs) / DAY);
  if (days === 0) parts.push("same day");
  else parts.push(`${days} day${days === 1 ? "" : "s"} ${m.dateGapMs > 0 ? "after" : "before"} your date`);
  return parts.join(", ");
}

/** A UTC moment, as the questions write it: "2026-12-13 00:00 UTC". */
export function utcText(t: PosixMs): string {
  return `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** A writer's net: "+1.20 tUSD", "−0.80 tUSD". */
export function signedCollateral(v: bigint, a?: AssetClass): string {
  if (v === 0n) return formatCollateral(0n, a);
  return v > 0n ? `+${formatCollateral(v, a)}` : `−${formatCollateral(-v, a)}`;
}

/** What the cover pays in each outcome, for the quote: [case, what the buyer gets]. */
export function coverOutcomes(q: CoverQuote, threshold: string, observeAt: PosixMs, a?: AssetClass): [string, string][] {
  const half = q.payout / 2n;
  return [
    [`ADA/USD below ${threshold} at ${utcText(observeAt)}`, formatCollateral(q.payout, a)],
    [`At or above ${threshold}`, "nothing"],
    ["The market resolves Void", formatCollateral(half, a)],
    ["Nobody proposes a result by the timeout", formatCollateral(half, a)],
  ];
}

/** The payoff ladder's "case" column in words. */
export function payoffCase(c: string): string {
  if (c === "void") return "Void";
  if (c === "timeout") return "No proposal";
  return c;
}

const WRITER_CASE: Record<WriteCoverPreview["payoff"][number]["case"], string> = {
  above: "ADA ends at or above the threshold",
  below: "ADA ends below the threshold",
  void: "The market resolves Void",
  timeout: "Nobody proposes by the timeout",
  unfilled: "Nobody buys: cancel, burn the sets back",
};

export const writerCase = (c: WriteCoverPreview["payoff"][number]["case"]): string => WRITER_CASE[c];

/** Markets cover can be written on: a verified ADA/USD question, still trading, with no serious warning. */
export function writableMarkets(markets: readonly Market[], now: PosixMs): { m: Market; threshold: string; observeAt: PosixMs }[] {
  const out: { m: Market; threshold: string; observeAt: PosixMs }[] = [];
  for (const m of markets) {
    const terms = m.question && m.questionVerified ? adaUsdTerms(m.question) : null;
    if (!terms) continue;
    if (m.datum.status.type !== "Open" || now >= m.datum.cutoff) continue;
    if ((m.warnings ?? []).some((w) => w.level === "serious")) continue;
    out.push({ m, threshold: terms.threshold, observeAt: terms.observeAt });
  }
  return out.sort((a, b) => a.observeAt - b.observeAt || Number((usdPrice(a.threshold) ?? 0n) - (usdPrice(b.threshold) ?? 0n)));
}

/** The ADA/USD terms of a market whose question this app verified, or null. */
export function coverTermsOf(m: Market | null | undefined): { threshold: string; observeAt: PosixMs } | null {
  const t = m?.question && m.questionVerified ? adaUsdTerms(m.question) : null;
  return t ? { threshold: t.threshold, observeAt: t.observeAt } : null;
}
