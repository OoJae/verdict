// Display and input helpers. Quantities are bigint base units throughout.

import type { Credential, Hex } from "../data/types";

/** tUSD uses 6 decimals, like most Cardano stablecoins. */
export const COLLATERAL_DECIMALS = 6;
export const COLLATERAL_SYMBOL = "tUSD";

/** Format base units with `decimals`, trimming trailing zeros past 2 places. */
export function formatUnits(v: bigint, decimals = COLLATERAL_DECIMALS, minFraction = 2): string {
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  let frac = (abs % base).toString().padStart(decimals, "0");
  while (frac.length > minFraction && frac.endsWith("0")) frac = frac.slice(0, -1);
  const wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (neg ? "-" : "") + wholeStr + (frac.length ? "." + frac : "");
}

export function formatCollateral(v: bigint): string {
  return `${formatUnits(v)} ${COLLATERAL_SYMBOL}`;
}

export function formatAda(lovelace: bigint): string {
  return `${formatUnits(lovelace, 6)} ADA`;
}

/** Parse a user-entered decimal into base units, or null when invalid. */
export function parseUnits(input: string, decimals = COLLATERAL_DECIMALS): bigint | null {
  const s = input.trim().replace(/,/g, "");
  if (!/^\d+(\.\d*)?$|^\.\d+$/.test(s)) return null;
  const [w, f = ""] = s.split(".");
  if (f.length > decimals) return null;
  return BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

/** Parse a whole, non-negative token count, or null. */
export function parseCount(input: string): bigint | null {
  const s = input.trim().replace(/,/g, "");
  if (!/^\d+$/.test(s)) return null;
  return BigInt(s);
}

export function formatCount(v: bigint): string {
  return v.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** "0.50%" from basis points. */
export function formatBps(bps: number): string {
  return `${(bps / 100).toFixed(2)}%`;
}

export function formatPercent(p: number): string {
  return `${Math.round(p * 100)}%`;
}

/** Compact duration: "3d 4h", "2h 05m", "4m 09s", "12s". */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(sec).padStart(2, "0")}s`;
  return `${sec}s`;
}

/** "in 3d 4h" / "2h 05m ago". */
export function formatRelative(at: number, now: number): string {
  const diff = at - now;
  return diff >= 0 ? `in ${formatDuration(diff)}` : `${formatDuration(-diff)} ago`;
}

export function formatDateTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatWindow(ms: number): string {
  if (ms % 86_400_000 === 0) return `${ms / 86_400_000} d`;
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000} h`;
  if (ms % 60_000 === 0) return `${ms / 60_000} min`;
  return formatDuration(ms);
}

export function shortHex(h: Hex, head = 8, tail = 6): string {
  if (h.length <= head + tail + 1) return h;
  return `${h.slice(0, head)}…${h.slice(-tail)}`;
}

export function shortAddress(a: string): string {
  return a.length > 24 ? `${a.slice(0, 14)}…${a.slice(-8)}` : a;
}

export function credentialKind(c: Credential): string {
  return c.type === "VerificationKey" ? "Key" : "Script";
}

export function txUrl(network: string, txHash: string): string {
  const host = network === "mainnet" ? "cardanoscan.io" : `${network}.cardanoscan.io`;
  return `https://${host}/transaction/${txHash}`;
}
