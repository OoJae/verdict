// Turning practice mode on and off from any screen: the header's link, the
// #/practice page, the banner's Reset and Leave. Opening a session loads its
// chunk (the engine, Scalus's ledger and the snapshot) and funds a wallet, so
// it takes a moment; every caller shares one busy flag and one error, kept
// here outside React so the header and the page agree.

import { useCallback, useSyncExternalStore } from "react";

import { useClient } from "../../data/ClientContext";
import { VerdictError } from "../../data/client";
import { PRACTICE_SUPERSEDED } from "../../data/practice/switch";

export interface EntryState {
  /** A session is opening (its chunk loading, or the ledger and wallet being set up). */
  busy: boolean;
  /** Why the last attempt failed, worded for the page. */
  error: string | null;
}

let state: EntryState = { busy: false, error: null };
const listeners = new Set<() => void>();

function set(next: EntryState): void {
  state = next;
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** What a failed start says: a VerdictError's own message (it names what is missing), else the cause. */
export function entryError(e: unknown): string | null {
  if (e instanceof VerdictError) return e.message === PRACTICE_SUPERSEDED ? null : e.message;
  const why = e instanceof Error ? e.message : String(e);
  return `Practice mode could not start: ${why}`;
}

export function usePracticeEntry() {
  const { practice, enterPractice, leavePractice } = useClient();
  const s = useSyncExternalStore(subscribe, () => state);

  /** Start practice mode, or start it again from the snapshot (Reset), the keeper's switch as it was. */
  const enter = useCallback(async (): Promise<boolean> => {
    set({ busy: true, error: null });
    try {
      await enterPractice(practice ? { keeper: { enabled: practice.keeper.enabled } } : {});
      set({ busy: false, error: null });
      return true;
    } catch (e) {
      const error = entryError(e);
      // Superseded: a later click (or Leave) won, and it settles the flag itself.
      if (error !== null) set({ busy: false, error });
      return false;
    }
  }, [enterPractice, practice]);

  /** Back to the chain: everything done in practice is gone. */
  const leave = useCallback(() => {
    set({ busy: false, error: null });
    leavePractice();
  }, [leavePractice]);

  return { practice, busy: s.busy, error: s.error, enter, leave };
}
