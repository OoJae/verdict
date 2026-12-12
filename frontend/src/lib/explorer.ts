// Explorer links for what this page reads from the chain. Demo data is not on
// any chain, so it gets none, and neither does practice mode's private ledger.

import { DATA_MODE, NETWORK } from "../env";
import { txUrl } from "./format";

/** True while practice mode is on (set by components/practice): its transactions are in this tab only. */
let offChain = false;

export function setOffChain(on: boolean): void {
  offChain = on;
}

/** The explorer page of a transaction, or undefined in the demo and in practice mode. */
export function explorerTx(txHash: string | null | undefined): string | undefined {
  return DATA_MODE === "chain" && !offChain && txHash && /^[0-9a-f]{64}$/i.test(txHash) ? txUrl(NETWORK, txHash) : undefined;
}
