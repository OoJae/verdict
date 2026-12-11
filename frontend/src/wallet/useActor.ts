// Who performs an action: the connected wallet, or, with demo data and no
// wallet, a local demo account.

import { DATA_MODE, NETWORK } from "../env";
import type { ActionContext } from "../data/client";
import { useWallet } from "./WalletContext";

export const DEMO_ADDRESS = "addr_test1_demo_account";

export interface Actor {
  ctx: ActionContext | null;
  /** Why actions are unavailable, when `ctx` is null. */
  blocked: string | null;
  /** Non-blocking caveat to show next to action buttons. */
  note: string | null;
  isDemoAccount: boolean;
}

export function useActor(): Actor {
  const w = useWallet();
  if (w.status === "connected" && w.address) {
    if (w.wrongNetwork) {
      return { ctx: null, blocked: `Switch your wallet to ${NETWORK}.`, note: null, isDemoAccount: false };
    }
    if (DATA_MODE === "chain" && w.hasCollateral === false) {
      return {
        ctx: null,
        blocked: "Set collateral in your wallet (about 5 ADA) to sign script transactions.",
        note: null,
        isDemoAccount: false,
      };
    }
    return {
      ctx: { address: w.address, wallet: w.wallet },
      blocked: null,
      note: DATA_MODE === "mock" ? "Demo data: transactions are simulated and nothing is signed." : null,
      isDemoAccount: false,
    };
  }
  if (DATA_MODE === "mock") {
    return {
      ctx: { address: DEMO_ADDRESS, wallet: null },
      blocked: null,
      note: "Demo account (no wallet connected). Transactions are simulated.",
      isDemoAccount: true,
    };
  }
  return { ctx: null, blocked: "Connect a wallet to continue.", note: null, isDemoAccount: false };
}
