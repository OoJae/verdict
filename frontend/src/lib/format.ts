// Display and input helpers. Quantities are bigint base units throughout.

import type { AssetClass, Credential, Hex } from "../data/types";

/** tUSD uses 6 decimals, like USDCx and most Cardano stablecoins. */
export const COLLATERAL_DECIMALS = 6;
export const COLLATERAL_SYMBOL = "tUSD";

/**
 * What to call a market's collateral: its asset name as text ("tUSD",
 * "USDCx"), or the start of its policy when the name is not printable. Only
 * assets the committee allow-listed can be collateral, so a look-alike name
 * cannot get here. Defaults to tUSD.
 */
export function collateralSymbol(a?: AssetClass): string {
  if (!a) return COLLATERAL_SYMBOL;
  const bytes = a.name.match(/../g) ?? [];
  const text = String.fromCharCode(...bytes.map((b) => parseInt(b, 16)));
  return /^[A-Za-z0-9._-]{1,16}$/.test(text) ? text : `token ${a.policy.slice(0, 8)}`;
}

export const isFaucetAsset = (a?: AssetClass): boolean => collateralSymbol(a) === COLLATERAL_SYMBOL;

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

export function formatCollateral(v: bigint, asset?: AssetClass): string {
  return `${formatUnits(v)} ${collateralSymbol(asset)}`;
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
  const { head, tail } = addressParts(a);
  return tail ? `${head}…${tail}` : head;
}

/**
 * The two ends `shortAddress` keeps: the head names only the network and the
 * kind of address ("addr_test1qz…"), so a narrow screen shows the tail,
 * which tells one wallet from another. `tail` is empty when nothing is cut.
 */
export function addressParts(a: string): { head: string; tail: string } {
  return a.length > 24 ? { head: a.slice(0, 14), tail: a.slice(-8) } : { head: a, tail: "" };
}

export function credentialKind(c: Credential): string {
  return c.type === "VerificationKey" ? "Key" : "Script";
}

export function txUrl(network: string, txHash: string): string {
  const host = network === "mainnet" ? "cardanoscan.io" : `${network}.cardanoscan.io`;
  return `https://${host}/transaction/${txHash}`;
}
