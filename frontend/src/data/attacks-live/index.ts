// The live attack checks' entry point. The runner (./run.ts) loads with a
// call to `loadLiveAttacks()`; the committed reports parse here, and any run
// compares with the attack report here (./compare.ts).

export type { LiveAttackRun, RunScope } from "./run";
export { type ComparedRow, compareWithReport } from "./compare";
export { type LiveReport, type LiveReportRow, parseLiveReport, parseProof, type ProofCase, type ProofReport } from "./report";

/** The runner: `runAppChainAttacks` (or `runChainAttacks`), `runPracticeAttacks`, `compareWithReport`. */
export const loadLiveAttacks = () => import("./run");
