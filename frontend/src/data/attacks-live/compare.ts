// Each live attack set next to what the attack report recorded for it. Pure,
// and in the app's own chunk, so the committed run can be compared without
// loading the runner (./run.ts re-exports it for the runs it makes).

import type { LiveAttackRow } from "verdict-off-chain";

import { type AttackReport, findRejection, type Rejection } from "../attacks";

/** A row next to the attack report's row for the same attack. */
export interface ComparedRow {
  row: LiveAttackRow;
  /** The attack report's row, when the report has it. */
  recorded: Rejection | null;
  /**
   * agrees: the honest twin was accepted, and the attack refused by exactly
   * the scripts the report names. differs: accepted, or refused by other
   * scripts (or not by all of them). open: not evaluated (skipped, not
   * built, the evaluator could not judge it, or its twin was not accepted).
   */
  agreement: "agrees" | "differs" | "open";
}

/** The same scripts, in any order. */
export const sameSet = (a: readonly string[], b: readonly string[]) => [...new Set(a)].sort().join("|") === [...new Set(b)].sort().join("|");

export function compareWithReport(rows: LiveAttackRow[], report: AttackReport): ComparedRow[] {
  return rows.map((row) => {
    const recorded = findRejection(report, row.report) ?? null;
    const named = recorded?.rejectedBy ?? row.recorded;
    let agreement: ComparedRow["agreement"] = "open";
    // Without an accepted twin, neither an acceptance nor a refusal says anything about the attacked rule.
    if (row.control?.verdict === "accepted") {
      if (row.verdict === "accepted") agreement = "differs";
      else if (row.verdict === "refused") agreement = sameSet(named, row.refusedBy) ? "agrees" : "differs";
    }
    return { row, recorded, agreement };
  });
}
