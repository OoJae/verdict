// The landing page's facts, read from the committed records at build time:
// how many markets the preprod records hold, which three to show, the
// validator test and refused-attack counts (parsed exactly as the app's
// Attacks page parses them), the dispute bond, the attestor group and the
// tool versions. vite.landing.config.ts reads the files and writes the result
// into the HTML; nothing here touches the DOM or the file system.

import { parseAttackReport } from "../src/data/attacks";
import { stampAt } from "./stamp";

export { stampAt } from "./stamp";

export const REPO = "https://github.com/OoJae/verdict";

/** The raw sources, as parsed JSON (or text), each possibly missing. */
export interface Records {
  stage: unknown;
  disputeDemo: unknown;
  dispute: unknown;
  attestor: unknown;
  /** reports/attacks/*.json by file name. */
  attackFiles: Record<string, unknown>;
  aikenToml: string;
  frontendPackage: unknown;
}

import type { Result } from "./stamp";

export type { Result };

export interface FeaturedMarket {
  id: string;
  label: string | null;
  question: string;
  cutoff: number;
  observeAt: number | null;
  resolutionTimeout: number | null;
  claimDeadline: number | null;
  /** What the record shows the market resolved to; null while it is live. */
  result: Result | null;
  /** How it resolved, in words, when the record shows it. */
  how: string | null;
}

export interface LandingContent {
  /** Distinct markets in the committed preprod records (staged markets and staged disputes). */
  marketCount: number;
  validatorTests: number;
  validatorModules: number;
  refusedAttacks: number;
  /** The open-disputes bond, e.g. "50 tADA", or null without a record. */
  disputeBond: string | null;
  attestorThreshold: number | null;
  attestorSize: number | null;
  aikenVersion: string | null;
  contractsLibraryVersion: string | null;
  meshVersion: string | null;
  featured: FeaturedMarket[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const hex32 = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);
const outcome = (v: unknown): "Yes" | "No" | "Void" | null => (v === "Yes" || v === "No" || v === "Void" ? v : null);
const time = (v: unknown): number | null => {
  const t = typeof v === "string" ? Date.parse(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(t) ? t : null;
};
const posInt = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);

const markets = (record: unknown): Record<string, unknown>[] =>
  isObj(record) && Array.isArray(record.markets) ? record.markets.filter(isObj) : [];

/** Lovelace as whole tADA, exactly (as scripts/gen-readme.mjs prints it). */
export function ada(lovelace: unknown): string | null {
  if (typeof lovelace !== "string" && typeof lovelace !== "number") return null;
  if (!/^\d+$/.test(String(lovelace))) return null;
  const n = BigInt(lovelace);
  const whole = n / 1_000_000n;
  const frac = (n % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${whole.toLocaleString("en-US")}${frac ? "." + frac : ""} tADA`;
}

/** What a staged market's record shows it resolved to, from its transactions. */
function resolved(m: Record<string, unknown>): { result: Result | null; how: string | null } {
  const txs = isObj(m.txs) ? m.txs : {};
  const has = (k: string) => hex32(txs[k]);
  const proposed = outcome(m.proposed);
  const decided = outcome(m.decided);
  if (decided && (has("arbitrate") || has("decide"))) {
    return { result: decided, how: `Proposed ${proposed ?? "an answer"}, vetoed, then decided ${decided} by the guardian` };
  }
  if (has("veto")) return { result: "Void", how: `Proposed ${proposed ?? "an answer"}, vetoed and never decided` };
  if (proposed && has("propose")) return { result: proposed, how: `Proposed ${proposed}; nobody vetoed it in the challenge window` };
  // A redemption with no proposal is possible only after the timeout.
  if (!has("propose") && Object.keys(txs).some((k) => k.startsWith("redeem") && has(k))) {
    return { result: "TimedOut", how: "Nobody proposed before the timeout; every token paid half" };
  }
  return { result: null, how: null };
}

/** The staged markets with a question, live ones at the top (the latest cutoff leading), then resolved ones in record order. */
export function featuredMarkets(stage: unknown, count = 3): FeaturedMarket[] {
  const all: FeaturedMarket[] = [];
  for (const m of markets(stage)) {
    if (!hex32(m.marketId)) continue;
    const question = isObj(m.question) ? str(m.question.title) : str(m.question);
    const timeline = isObj(m.timeline) ? m.timeline : {};
    const cutoff = time(timeline.cutoff);
    if (!question || cutoff === null) continue;
    all.push({
      id: m.marketId,
      label: str(m.label),
      question,
      cutoff,
      observeAt: time(timeline.observeAt),
      resolutionTimeout: time(timeline.resolutionTimeout),
      claimDeadline: time(timeline.claimDeadline),
      ...resolved(m),
    });
  }
  const live = all.filter((m) => m.result === null).sort((a, b) => b.cutoff - a.cutoff);
  const done = all.filter((m) => m.result !== null);
  return [...live, ...done].slice(0, count);
}

/** A version field from aiken.toml: the compiler, or a dependency's version by name. */
function tomlVersion(toml: string, dependency?: string): string | null {
  if (!dependency) return /^compiler\s*=\s*"([^"]+)"/m.exec(toml)?.[1] ?? null;
  for (const block of toml.split(/\[\[dependencies\]\]/).slice(1)) {
    if (new RegExp(`name\\s*=\\s*"${dependency.replace(/[/.]/g, "\\$&")}"`).test(block)) {
      return /version\s*=\s*"([^"]+)"/.exec(block)?.[1] ?? null;
    }
  }
  return null;
}

function packageVersion(pkg: unknown, name: string): string | null {
  if (!isObj(pkg) || !isObj(pkg.dependencies)) return null;
  const v = str(pkg.dependencies[name]);
  return v ? v.replace(/^[\^~]/, "") : null;
}

export function buildContent(r: Records): LandingContent {
  const ids = new Set<string>();
  for (const m of [...markets(r.stage), ...markets(r.disputeDemo)]) if (hex32(m.marketId)) ids.add(m.marketId);
  const report = parseAttackReport(r.attackFiles);
  const attestor = isObj(r.attestor) ? r.attestor : {};
  return {
    marketCount: ids.size,
    validatorTests: report.modules.reduce((n, m) => n + m.tests.length, 0),
    validatorModules: report.modules.length,
    refusedAttacks: report.rejections.length,
    disputeBond: isObj(r.dispute) ? ada(r.dispute.bond) : null,
    attestorThreshold: posInt(attestor.threshold),
    attestorSize: posInt(attestor.size),
    aikenVersion: tomlVersion(r.aikenToml),
    contractsLibraryVersion: tomlVersion(r.aikenToml, "input-output-hk/contracts-library-aiken"),
    meshVersion: packageVersion(r.frontendPackage, "@meshsdk/core"),
    featured: featuredMarkets(r.stage),
  };
}

/** "2026-12-30 00:00 UTC". */
export function utc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]!);

/**
 * "Will ADA/USD be at or above 0.1300 USD at 2026-12-31 00:00 UTC?" with the
 * pair, the price and the time each kept on one line, so no slash, point or
 * hyphen of the display face ends a line.
 */
export function questionHtml(q: string): string {
  return escapeHtml(q)
    .replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/g, (t) => `<span class="nowrap">${t.replace(/ /g, "&nbsp;")}</span>`)
    .replace(/(\d+(?:\.\d+)?) USD\b/g, '<span class="nowrap">$1&nbsp;USD</span>')
    .replace(/\b([A-Z]{2,5}\/[A-Z]{2,5})\b/g, '<span class="nowrap">$1</span>');
}

/** The "Live on preprod" docket, one row per market, laid out as the app's market list lays out its rows. */
export function featuredHtml(list: FeaturedMarket[], now: number): string {
  return list
    .map((m) => {
      const s = stampAt(m, now);
      const dates = [`Trading until ${utc(m.cutoff)}`];
      if (m.observeAt !== null) dates.push(`Observation ${utc(m.observeAt)}`);
      const attrs = [
        `data-cutoff="${m.cutoff}"`,
        m.claimDeadline !== null ? `data-claim="${m.claimDeadline}"` : "",
        m.result ? `data-result="${m.result}"` : "",
      ].filter(Boolean).join(" ");
      const title = `market-q-${m.id.slice(0, 12)}`;
      return [
        `<li class="market" data-reveal>`,
        `<a class="market-row" href="/app/#/market/${m.id}" aria-labelledby="${title}" aria-describedby="${title}-stamp ${title}-meta">`,
        `<span class="mr-ref"><span class="stamp stamp--${s.tone}" id="${title}-stamp" data-stamp ${attrs}>${escapeHtml(s.text)}</span>`,
        `<span class="mr-id" aria-hidden="true">${m.id.slice(0, 8)}</span></span>`,
        `<span class="mr-main"><h3 class="market-q" id="${title}">${questionHtml(m.question)}</h3>`,
        `<span class="mr-meta" id="${title}-meta">${dates.map((d) => `<span class="market-date">${escapeHtml(d)}</span>`).join("")}`,
        m.how ? `<span class="market-how">${escapeHtml(m.how)}.</span>` : "",
        `</span></span>`,
        `<span class="market-go" aria-hidden="true">Live price and phase<span class="arrow">→</span></span>`,
        `</a></li>`,
      ].join("");
    })
    .join("\n");
}

/** The values the HTML's {{ name }} placeholders take. */
export function templateValues(c: LandingContent, now: number): Record<string, string> {
  const n = (v: number | null, fallback = "—") => (v === null ? fallback : v.toLocaleString("en-US"));
  const group = c.attestorThreshold && c.attestorSize ? `${c.attestorThreshold}-of-${c.attestorSize}` : "t-of-n";
  return {
    marketCount: n(c.marketCount),
    validatorTests: n(c.validatorTests),
    validatorModules: n(c.validatorModules),
    refusedAttacks: n(c.refusedAttacks),
    disputeBond: escapeHtml(c.disputeBond ?? "a fixed"),
    attestorGroup: group,
    attestorThreshold: n(c.attestorThreshold, "t"),
    attestorSize: n(c.attestorSize, "n"),
    aikenVersion: escapeHtml(c.aikenVersion ?? ""),
    contractsLibraryVersion: escapeHtml(c.contractsLibraryVersion ?? ""),
    meshVersion: escapeHtml(c.meshVersion ?? ""),
    repo: REPO,
    featuredMarkets: featuredHtml(c.featured, now),
  };
}

/** Replace every {{ name }} in `html`. An unknown name is an error, so a typo never ships as braces. */
export function fillTemplate(html: string, c: LandingContent, now: number): string {
  const values = templateValues(c, now);
  return html.replace(/\{\{\s*([A-Za-z]+)\s*\}\}/g, (_, name: string) => {
    if (!(name in values)) throw new Error(`landing: unknown placeholder {{ ${name} }}`);
    return values[name]!;
  });
}
