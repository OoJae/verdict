// Practice mode's entry point. Importing this module costs nothing: the
// engine (./session.ts, the SDK's practice ledger) and the snapshot load with
// a call to `startPractice()`, as a chunk of their own.

import type { PracticeOptions, PracticeSession } from "./session";

export type { PracticeAccount, PracticeMoments, PracticeOptions, PracticeRecords, PracticeResolver, PracticeSession } from "./session";
export type { KeeperAction, KeeperRun, KeeperTrigger, PracticeKeeper } from "./keeper";
export { MOMENT_LABEL, MOMENTS, type PracticeMoment } from "./labels";
export { isPracticeKeeper, markPracticeKeeper } from "./marks";

/**
 * Start practice mode on the committed preprod snapshot: a private ledger in
 * this tab, a throwaway wallet with test ADA and tUSD, a clock that moves on
 * request. `options` overrides the snapshot, the records or the wallet's funds.
 */
export async function startPractice(options: Partial<PracticeOptions> = {}): Promise<PracticeSession> {
  const [{ PracticeSession: Session }, data] = await Promise.all([import("./session"), import("./records")]);
  return Session.start({ snapshot: data.practiceSnapshot, records: data.practiceRecords, ...options });
}
