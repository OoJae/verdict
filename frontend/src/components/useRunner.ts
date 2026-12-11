// Runs one action (build, sign once, submit) and reports it: a notice with the
// transaction, a refetch of every reader, and a wallet balance refresh.

import { useState } from "react";
import { useClient } from "../data/ClientContext";
import { VerdictError } from "../data/client";
import { friendlyWalletError } from "../wallet/errors";
import { useWallet } from "../wallet/WalletContext";
import { useNotices } from "./Notices";

export function useRunner() {
  const { client, invalidate } = useClient();
  const { notify } = useNotices();
  const wallet = useWallet();
  const [busy, setBusy] = useState(false);
  const run = async (title: string, fn: () => Promise<string>) => {
    setBusy(true);
    try {
      const txHash = await fn();
      notify({ kind: "success", title, txHash, simulated: client.mode === "mock" });
      invalidate();
      void wallet.refresh();
      return true;
    } catch (e) {
      notify({
        kind: "error",
        title: `${title} failed`,
        detail: e instanceof VerdictError ? e.message : friendlyWalletError(e, "sign"),
      });
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { run, busy };
}
