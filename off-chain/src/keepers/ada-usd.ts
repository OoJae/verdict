// ADA/USD threshold questions and how a resolver answers them. The question
// document names two public sources and a void rule; `answer` applies exactly
// that rule, so anyone can recompute a proposal from the same public data.

import type { Outcome, QuestionDoc } from "../verdict/index.js";

export const SOURCES = [
  "Kraken: GET https://api.kraken.com/0/public/OHLC?pair=ADAUSD&interval=1 (1-minute candles)",
  "Coinbase Exchange: GET https://api.exchange.coinbase.com/products/ADA-USD/candles?granularity=60",
];

const PRICE_RULE =
  "The price is the mean of the two sources' closes of their latest 1-minute candle that opens " +
  "before the observation time and at most 10 minutes before it.";

export const VOID_RULE =
  "Void if either source has no such candle, or the two closes differ by more than 0.5% of the lower one.";

/** A threshold question on ADA/USD at `observeAt` (POSIX ms, on a minute). */
export function adaUsdQuestion(threshold: string, observeAt: number): QuestionDoc {
  const when = new Date(observeAt).toISOString().replace(":00.000Z", " UTC").replace("T", " ");
  return {
    title: `Will ADA/USD be at or above ${threshold} USD at ${when}?`,
    description:
      `Resolves Yes if the ADA/USD price at ${when} is at or above ${threshold} USD, otherwise No. ` +
      `${PRICE_RULE} The resolver proposes; a 2-of-3 guardian may veto a wrong proposal within the challenge window.`,
    sources: SOURCES,
    voidRule: VOID_RULE,
  };
}

export type Observation = { kraken: number | null; coinbase: number | null };

const UA = { "User-Agent": "verdict-resolver" };
const WINDOW_S = 600;

/** Close of the latest candle with open time in [obs - 10 min, obs). */
function latestBefore(candles: { t: number; close: number }[], obsS: number): number | null {
  const ok = candles.filter((c) => c.t < obsS && c.t >= obsS - WINDOW_S).sort((a, b) => b.t - a.t);
  return ok[0]?.close ?? null;
}

async function kraken(obsS: number): Promise<number | null> {
  const r = await fetch(`https://api.kraken.com/0/public/OHLC?pair=ADAUSD&interval=1&since=${obsS - WINDOW_S - 60}`, {
    headers: UA,
  });
  if (!r.ok) return null;
  const j = (await r.json()) as { error?: unknown[]; result?: Record<string, unknown> };
  if (j.error?.length) return null;
  const rows = Object.entries(j.result ?? {}).find(([k]) => k !== "last")?.[1];
  if (!Array.isArray(rows)) return null;
  // [time, open, high, low, close, vwap, volume, count]; the last row may still be open.
  const closed = rows.filter((x: unknown[]) => Number(x[0]) + 60 <= obsS);
  return latestBefore(closed.map((x: unknown[]) => ({ t: Number(x[0]), close: Number(x[4]) })), obsS);
}

async function coinbase(obsS: number): Promise<number | null> {
  const start = new Date((obsS - WINDOW_S - 60) * 1000).toISOString();
  const end = new Date(obsS * 1000).toISOString();
  const r = await fetch(
    `https://api.exchange.coinbase.com/products/ADA-USD/candles?granularity=60&start=${start}&end=${end}`,
    { headers: UA },
  );
  if (!r.ok) return null;
  const rows = (await r.json()) as unknown;
  if (!Array.isArray(rows)) return null;
  // [time, low, high, open, close, volume]
  return latestBefore(rows.map((x: unknown[]) => ({ t: Number(x[0]), close: Number(x[4]) })), obsS);
}

/** Both sources' closes for an observation time (null where a source has none or fails). */
export async function observe(observeAt: number): Promise<Observation> {
  const obsS = Math.floor(observeAt / 1000);
  const safe = (p: Promise<number | null>) => p.catch(() => null);
  const [k, c] = await Promise.all([safe(kraken(obsS)), safe(coinbase(obsS))]);
  return { kraken: Number.isFinite(k) ? k : null, coinbase: Number.isFinite(c) ? c : null };
}

/** The outcome the question document's rules give for an observation. */
export function answer(obs: Observation, threshold: string): Outcome {
  const { kraken: k, coinbase: c } = obs;
  if (k === null || c === null || k <= 0 || c <= 0) return "Void";
  if (Math.abs(k - c) > 0.005 * Math.min(k, c)) return "Void";
  return (k + c) / 2 >= Number(threshold) ? "Yes" : "No";
}

/** The current price (mean of both sources' latest closes), for choosing thresholds. */
export async function spot(now: number): Promise<number | null> {
  const o = await observe(now);
  if (o.kraken === null && o.coinbase === null) return null;
  if (o.kraken === null) return o.coinbase;
  if (o.coinbase === null) return o.kraken;
  return (o.kraken + o.coinbase) / 2;
}
