// Derived markets (markets resolved by other markets) in the browser: the
// formula a market's creation states, kept only when it hashes to the
// resolver the market names, and each leg's result as the chain reads it, so
// a page can show which legs are final, which are pending, and what the
// market will resolve to. The rule is the SDK's `decide`, which is the
// `derived` validator's table. Pure: the caller reads the creation's CIP-20
// lines and the legs' datums.

import { decide, derivedScript, type Formula, formulaInLines, formulaToData } from "verdict-off-chain";

import { effective } from "./phase";
import type { Hex, Outcome, PosixMs, Resolver, Status } from "./types";

export type { Formula } from "verdict-off-chain";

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
