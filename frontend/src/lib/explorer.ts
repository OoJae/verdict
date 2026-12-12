// Explorer links for what this page reads from the chain. Demo data is not on
// any chain, so it gets none.

import { DATA_MODE, NETWORK } from "../env";
import { txUrl } from "./format";

/** The explorer page of a transaction, or undefined in the demo. */
export function explorerTx(txHash: string | null | undefined): string | undefined {
  return DATA_MODE === "chain" && txHash && /^[0-9a-f]{64}$/i.test(txHash) ? txUrl(NETWORK, txHash) : undefined;
}
