// Which account the page acts for, against what the wallet reports now.

/** True when the wallet now speaks for another account (change address) or network than the page knows. */
export function accountMoved(
  known: { address: string | null; networkId: number | null },
  now: { address: string; networkId: number },
): boolean {
  return known.address !== now.address || known.networkId !== now.networkId;
}
