// What the market page's trade tape shows (spec §12), apart from React so it
// can be tested: the words for each event, the merge of pages read at
// different times, and the price chart's geometry. The chart plots the YES
// price each fill implies: a NO fill at 38% implies YES at 62%.

import type { Outcome, TapeRow } from "../../data/types";
import { sideLabel } from "../../data/venue";

/** Width and height of the chart's drawing, in its own units (the SVG stretches to its box). */
export const CHART_W = 1000;
export const CHART_H = 100;

const OUTCOME: Record<Outcome, string> = { Yes: "Yes", No: "No", Void: "Void" };

/** What happened, in a few words. The side is its own column. */
export function tapeWhat(r: TapeRow): string {
  const o = r.outcome ? OUTCOME[r.outcome] : "";
  switch (r.kind) {
    case "create":
      return "Market created";
    case "fill":
      return r.taker === "sell" ? "Sold into a bid" : "Bought from an ask";
    case "mint":
      return "Minted sets";
    case "burn":
      return "Burnt sets for collateral";
    case "redeem":
      return "Redeemed";
    case "propose":
      return `Proposed: ${o}`;
    case "dispute":
      return `Disputed the proposal of ${o}`;
    case "decide":
      return `Decided: ${o}`;
    case "final":
      return `Final by time: ${o}`;
    case "timeout":
      return "No proposal by the timeout: each token pays half";
    case "retire":
      return "Market retired";
  }
}

/** The side column: the token traded or redeemed, "YES + NO" for complete sets, empty otherwise. */
export function tapeSide(r: TapeRow): string {
  if (r.kind === "fill") return r.side ? sideLabel(r.side) : "";
  if (r.kind === "redeem") return r.side ? sideLabel(r.side) : "YES + NO";
  if (r.kind === "mint" || r.kind === "burn") return "YES + NO";
  return "";
}

/** "62%", "62.5%": a percentage to at most two places, as the SDK rounds it. */
export function formatPct(p: number): string {
  return `${Number(p.toFixed(2))}%`;
}

/** "Dec 12, 07:45 PM": a moment short enough for a chart axis. */
export function formatShortTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** A ledger row's moment in two parts, the day and the time, which stack on a phone. */
export function timeParts(ms: number): { day: string; time: string } {
  const d = new Date(ms);
  return {
    day: d.toLocaleDateString(undefined, { month: "short", day: "numeric" }),
    time: d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }),
  };
}

/** A row's identity across pages read at different times. */
export function rowKey(r: TapeRow): string {
  return [r.kind, r.txHash ?? "", r.time, r.side ?? "", r.qty ?? "", r.order ? `${r.order.txHash}#${r.order.outputIndex}` : "", r.outcome ?? ""].join("|");
}

/**
 * Rows from every page read, newest first, each once. A refreshed first page
 * and an older page read from an earlier cursor can overlap; rows of one
 * transaction keep the order the reader gave them.
 */
export function mergeRows(pages: readonly (readonly TapeRow[])[]): TapeRow[] {
  const seen = new Map<string, { r: TapeRow; ix: number }>();
  let ix = 0;
  for (const page of pages) {
    for (const r of page) {
      const k = rowKey(r);
      if (!seen.has(k)) seen.set(k, { r, ix });
      ix += 1;
    }
  }
  return [...seen.values()].sort((a, b) => b.r.time - a.r.time || a.ix - b.ix).map((x) => x.r);
}

export interface ChartDot {
  x: number;
  y: number;
  /** For the dot's title: "Dec 12, 07:45 PM · YES 62%". */
  label: string;
}

export interface ChartModel {
  /** The time the left and right edges stand for (POSIX ms). */
  start: number;
  end: number;
  /** The step line through the fills, in chart units; the price holds until the next fill. */
  line: string;
  /** From the last fill to the right edge: the last price, still standing. Empty when the last fill is at the edge. */
  tail: string;
  dots: ChartDot[];
  /** YES % after the first and last fill loaded, and the range between. */
  first: number;
  last: number;
  low: number;
  high: number;
  fills: number;
}

/** Shortest span the chart draws, so one fill a moment ago still reads as a line. */
export const MIN_SPAN_MS = 10 * 60_000;
/** Room left of the first fill, as a share of the span, so its dot is not on the edge. */
const LEAD = 0.04;

/**
 * The chart of the implied YES price over time from the fills among `rows`,
 * or null when there are none. It spans the trading: from just before the
 * first fill loaded to now, or to the cutoff once trading has closed (nothing
 * fills after it). Starting at the market's creation would squeeze fills made
 * days later into the right edge.
 */
export function tapeChart(rows: readonly TapeRow[], o: { now: number; cutoff: number }): ChartModel | null {
  const fills = rows
    .filter((r): r is TapeRow & { yesPct: number } => r.kind === "fill" && typeof r.yesPct === "number" && Number.isFinite(r.yesPct))
    .map((r, ix) => ({ r, ix }))
    // Oldest first; fills of one transaction keep the order the reader gave them.
    .sort((a, b) => a.r.time - b.r.time || a.ix - b.ix)
    .map((x) => x.r);
  if (fills.length === 0) return null;
  const lastFill = fills[fills.length - 1].time;
  const end = Math.max(lastFill, Math.min(o.now, o.cutoff));
  const traded = Math.max(end - fills[0].time, MIN_SPAN_MS);
  const start = end - Math.round(traded * (1 + LEAD));
  const span = end - start;
  const x = (t: number) => round(((t - start) / span) * CHART_W);
  const y = (pct: number) => round(CHART_H - (Math.min(100, Math.max(0, pct)) / 100) * CHART_H);
  let line = `M${x(fills[0].time)} ${y(fills[0].yesPct)}`;
  for (let i = 1; i < fills.length; i++) line += `H${x(fills[i].time)}V${y(fills[i].yesPct)}`;
  const lx = x(lastFill);
  const ly = y(fills[fills.length - 1].yesPct);
  const tail = lx < CHART_W ? `M${lx} ${ly}H${CHART_W}` : "";
  const pcts = fills.map((f) => f.yesPct);
  return {
    start,
    end,
    line,
    tail,
    dots: fills.map((f) => ({ x: x(f.time), y: y(f.yesPct), label: `${formatShortTime(f.time)} · YES ${formatPct(f.yesPct)}` })),
    first: pcts[0],
    last: pcts[pcts.length - 1],
    low: Math.min(...pcts),
    high: Math.max(...pcts),
    fills: fills.length,
  };
}

const round = (v: number) => Math.round(v * 10) / 10;

/** The chart in words, for a screen reader: the ledger below has every fill. */
export function chartSummary(c: ChartModel): string {
  if (c.fills === 1) return `Implied YES price: one fill, at ${formatPct(c.last)}.`;
  return `Implied YES price over ${c.fills} fills: from ${formatPct(c.first)} to ${formatPct(c.last)}, between ${formatPct(c.low)} and ${formatPct(c.high)}.`;
}
