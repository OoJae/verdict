// Who performs an action, decided from what the page knows: practice mode's
// acting wallet, the connected wallet, or (demo data, no wallet) a local demo
// account. Pure, so it is testable without React; `useActor` feeds it.

import type { ActionContext } from "../data/client";
import type { PracticeAccount } from "../data/practice";

export const DEMO_ADDRESS = "addr_test1_demo_account";

/** The practice banner's line, also shown next to action buttons. */
export const PRACTICE_NOTE = "Practice: a private copy of preprod in this tab. Nothing here is on chain.";

export interface Actor {
  ctx: ActionContext | null;
  /** Why actions are unavailable, when `ctx` is null. */
  blocked: string | null;
  /** Non-blocking caveat to show next to action buttons. */
  note: string | null;
  isDemoAccount: boolean;
}

/** What the wallet context says about the connected wallet. */
export interface WalletView {
  status: string;
  address: string | null;
  wallet: ActionContext["wallet"];
  wrongNetwork: boolean;
}

export function actorFor(w: WalletView, practice: PracticeAccount | null, dataMode: string, network: string): Actor {
  // In practice mode the session's wallet acts, whatever wallet is connected: a
  // connected wallet is never asked to sign a transaction built on practice state.
  if (practice) return { ctx: practice.ctx, blocked: null, note: PRACTICE_NOTE, isDemoAccount: false };
  if (w.status === "connected" && w.address) {
    if (w.wrongNetwork) {
      return { ctx: null, blocked: `Switch your wallet to ${network}.`, note: null, isDemoAccount: false };
    }
    return {
      ctx: { address: w.address, wallet: w.wallet },
      blocked: null,
      note: dataMode === "mock" ? "Demo data: transactions are simulated and nothing is signed." : null,
      isDemoAccount: false,
    };
  }
  if (dataMode === "mock") {
    return {
      ctx: { address: DEMO_ADDRESS, wallet: null },
      blocked: null,
      note: "Demo account (no wallet connected). Transactions are simulated.",
      isDemoAccount: true,
    };
  }
  return { ctx: null, blocked: "Connect a wallet to continue.", note: null, isDemoAccount: false };
}
