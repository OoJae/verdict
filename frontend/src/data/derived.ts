// Derived markets (markets resolved by other markets) in the browser: the
// formula a market's creation states, kept only when it hashes to the
// resolver the market names, and each leg's result as the chain reads it, so
// a page can show which legs are final, which are pending, and what the
// market will resolve to. The rule is the SDK's `decide`, which is the
// `derived` validator's table. Pure: the caller reads the creation's CIP-20
// lines and the legs' datums.

import { checkFormula, decide, derivedScript, type Formula, formulaInLines, formulaMarketIds, formulaToData } from "verdict-off-chain";

import { effective } from "./phase";
import type { DerivedLeg, Hex, Outcome, PosixMs, Resolver, Status } from "./types";

export type { Formula } from "verdict-off-chain";

/** A market's formula as deployments/<network>.derived.json records it (the CLI writes it when it creates the market). */
export type DerivedRecordEntry = { marketId: Hex; formula: Formula };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const HEX32 = /^[0-9a-f]{64}$/;
const sideOf = (v: unknown): "Yes" | "No" | null => (v === "Yes" || v === "No" ? v : null);
const legOf = (v: unknown) => (isObj(v) && typeof v.marketId === "string" && HEX32.test(v.marketId) && sideOf(v.side) ? { marketId: v.marketId, side: sideOf(v.side)! } : null);

/**
 * The formulas a derived record names. Lenient: an entry that is not a
 * well-formed formula (DV4) is skipped. The record carries no authority: a
 * formula is used only when its instance hashes to the market's resolver.
 */
export function parseDerivedRecord(raw: unknown): DerivedRecordEntry[] {
  if (!isObj(raw) || !Array.isArray(raw.markets)) return [];
  const out: DerivedRecordEntry[] = [];
  for (const e of raw.markets) {
    if (!isObj(e) || typeof e.marketId !== "string" || !HEX32.test(e.marketId) || !isObj(e.formula)) continue;
    const f = e.formula;
    let formula: Formula | null = null;
    if (f.kind === "allOf" && Array.isArray(f.legs)) {
      const legs = f.legs.map(legOf);
      if (legs.every((l) => l !== null)) formula = { kind: "allOf", legs: legs as { marketId: string; side: "Yes" | "No" }[] };
    } else if (f.kind === "given" && typeof f.market === "string" && HEX32.test(f.market)) {
      const condition = legOf(f.condition);
      if (condition) formula = { kind: "given", condition, market: f.market };
    }
    if (!formula) continue;
    try {
      checkFormula(formula);
    } catch {
      continue;
    }
    out.push({ marketId: e.marketId, formula });
  }
  return out;
}

/** The resolver label of a derived market: "other markets: a combo of 2 legs", or "other markets: a conditional". */
export function derivedLabel(formula: Formula): string {
  if (formula.kind === "given") return "other markets: a conditional";
  const n = formula.legs.length;
  return `other markets: a combo of ${n} leg${n === 1 ? "" : "s"}`;
}

/**
 * A derived market's legs found among `markets`, in the formula's order; a
 * leg not found (retired, or no market of this deployment) is left out.
 */
export function legsOf<M extends Omit<DerivedLeg, "title"> & { questionHash: Hex }>(
  formula: Formula,
  markets: readonly M[],
  titleOf: (questionHash: Hex) => string | null,
): DerivedLeg[] {
  return formulaMarketIds(formula).flatMap((id) => {
    const l = markets.find((m) => m.marketId === id);
    return l ? [{ marketId: id, cutoff: l.cutoff, resolutionTimeout: l.resolutionTimeout, status: l.status, title: titleOf(l.questionHash) }] : [];
  });
}

/** What a page needs of a leg: its status and timeout, and its question's title when known. */
export type LegMarket = { status: Status; resolutionTimeout: PosixMs; title?: string | null };

export type LegView = {
  marketId: Hex;
  /** "leg" of a combo; "condition" or "market" of a conditional. */
  role: "leg" | "condition" | "market";
  /** The side the formula asks of it; null for a conditional's market, whose outcome is taken as it is. */
  side: "Yes" | "No" | null;
  title: string | null;
  /** final, timed out (counts as Void), pending, or missing (retired or of no market here: it never gives a result). */
  state: "final" | "timed out" | "pending" | "missing";
  result: Outcome | null;
};

export type DerivedView = {
  kind: "combo" | "conditional";
  legs: LegView[];
  /** The outcome the legs give now, which anyone may propose; null while they do not decide it. */
  outcome: Outcome | null;
};

/** The instance hash a formula gives in a deployment (the market's resolver when the formula is its own). */
export function formulaHash(formula: Formula, outcomePolicy: Hex, networkId: 0 | 1 = 0): Hex {
  return derivedScript(outcomePolicy, formulaToData(formula), networkId).hash;
}

/**
 * The formula a market's creation states (its CIP-20 lines), or null: the
 * lines state none, name another market, or state one whose instance is not
 * the market's resolver.
 */
export function formulaOf(lines: string[] | null, marketId: Hex, resolver: Resolver, outcomePolicy: Hex, networkId: 0 | 1 = 0): Formula | null {
  const found = lines ? formulaInLines(lines) : null;
  if (!found || found.marketId !== marketId.toLowerCase()) return null;
  if (resolver.type !== "Single" || resolver.credential.type !== "Script") return null;
  try {
    return formulaHash(found.formula, outcomePolicy, networkId) === resolver.credential.hash.toLowerCase() ? found.formula : null;
  } catch {
    return null;
  }
}

/** A leg's result at `at`: its effective resolution, final gives its outcome and timed out gives Void. */
export function legResultAt(m: LegMarket, at: PosixMs): Outcome | null {
  const e = effective(m.status, m.resolutionTimeout, at);
  return e.type === "Final" ? e.outcome : e.type === "TimedOut" ? "Void" : null;
}

/** Each leg's state and result now, and the outcome the formula gives from them. */
export function derivedView(formula: Formula, legs: ReadonlyMap<Hex, LegMarket>, now: PosixMs): DerivedView {
  const result = (id: Hex) => {
    const m = legs.get(id);
    return m ? legResultAt(m, now) : null;
  };
  const view = (marketId: Hex, role: LegView["role"], side: LegView["side"]): LegView => {
    const m = legs.get(marketId);
    const r = m ? legResultAt(m, now) : null;
    const timedOut = m !== undefined && effective(m.status, m.resolutionTimeout, now).type === "TimedOut";
    return {
      marketId,
      role,
      side,
      title: m?.title ?? null,
      state: !m ? "missing" : timedOut ? "timed out" : r !== null ? "final" : "pending",
      result: r,
    };
  };
  const rows =
    formula.kind === "allOf"
      ? formula.legs.map((l) => view(l.marketId, "leg", l.side))
      : [view(formula.condition.marketId, "condition", formula.condition.side), view(formula.market, "market", null)];
  return { kind: formula.kind === "allOf" ? "combo" : "conditional", legs: rows, outcome: decide(formula, result) };
}
