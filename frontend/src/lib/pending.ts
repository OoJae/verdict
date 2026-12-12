// Markets created from this browser that may not be in a block yet. Opening
// one right after creating it reads the chain before the transaction lands;
// the market page then waits for it instead of saying it does not exist.

import { readItem, writeItem } from "./storage";

const KEY = "verdict.pendingMarkets";

/** How long after creating a market its page keeps waiting for it. */
export const PENDING_MS = 10 * 60_000;

export interface PendingMarket {
  txHash: string;
  at: number;
}

type Pending = Record<string, PendingMarket>;

/** The entries younger than PENDING_MS. */
export function prunePending(all: Pending, now: number): Pending {
  const out: Pending = {};
  for (const [id, p] of Object.entries(all)) {
    if (p && typeof p.at === "number" && typeof p.txHash === "string" && now - p.at < PENDING_MS && p.at <= now + 60_000) {
      out[id] = p;
    }
  }
  return out;
}

function parse(raw: string | null): Pending {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Pending) : {};
  } catch {
    return {};
  }
}

// Kept in memory as well, for when session storage is blocked.
let memory: Pending = {};

function load(now: number): Pending {
  return prunePending({ ...parse(readItem(KEY, "sessionStorage")), ...memory }, now);
}

function save(p: Pending): void {
  memory = p;
  writeItem(KEY, Object.keys(p).length ? JSON.stringify(p) : null, "sessionStorage");
}

/** Note a market just created in `txHash`. */
export function rememberPending(marketId: string, txHash: string, now = Date.now()): void {
  save({ ...load(now), [marketId.toLowerCase()]: { txHash, at: now } });
}

/** The creation of `marketId` from this browser, when it was recent. */
export function pendingMarket(marketId: string, now = Date.now()): PendingMarket | null {
  return load(now)[marketId.toLowerCase()] ?? null;
}

/** The market is on chain: stop waiting for it. */
export function forgetPending(marketId: string, now = Date.now()): void {
  const p = load(now);
  if (!(marketId.toLowerCase() in p)) return;
  delete p[marketId.toLowerCase()];
  save(p);
}
