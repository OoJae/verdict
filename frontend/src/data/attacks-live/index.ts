// The live attack checks' entry point. The runner (./run.ts) loads with a
// call to `loadLiveAttacks()`; the committed reports parse here.

export type { ComparedRow, LiveAttackRun, RunScope } from "./run";
export { type LiveReport, type LiveReportRow, parseLiveReport, parseProof, type ProofCase, type ProofReport } from "./report";

/** The runner: `runAppChainAttacks` (or `runChainAttacks`), `runPracticeAttacks`, `compareWithReport`. */
export const loadLiveAttacks = () => import("./run");
