// Which keeper keys are practice keepers' (./keeper.ts), so the app's screens
// can say "the practice keeper" without loading practice mode's chunk. A
// session marks its keeper's key when it starts. A practice key is fresh
// each session and never leaves the tab, so no market on a chain names one.

const practiceKeys = new Set<string>();

/** Note `keyHash` as a practice keeper's key. */
export function markPracticeKeeper(keyHash: string): void {
  practiceKeys.add(keyHash);
}

/** Whether `keyHash` is a practice keeper's key. */
export function isPracticeKeeper(keyHash: string): boolean {
  return practiceKeys.has(keyHash);
}
