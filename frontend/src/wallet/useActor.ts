// Who performs an action: practice mode's acting wallet while practice is on,
// else the connected wallet, or, with demo data and no wallet, a local demo
// account (see ./actor.ts).

import { useClient } from "../data/ClientContext";
import { DATA_MODE, NETWORK } from "../env";
import { type Actor, actorFor } from "./actor";
import { useWallet } from "./WalletContext";

export { type Actor, DEMO_ADDRESS, PRACTICE_NOTE } from "./actor";

export function useActor(): Actor {
  const w = useWallet();
  const { practiceAccount } = useClient();
  return actorFor({ status: w.status, address: w.address, wallet: w.wallet, wrongNetwork: w.wrongNetwork }, practiceAccount, DATA_MODE, NETWORK);
}
