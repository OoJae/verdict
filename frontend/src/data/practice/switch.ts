// Practice mode's state in the app, without React: which session is on, and
// which of its wallets acts. ClientProvider keeps one PracticeSwitch and
// renders again when it changes. Importing this module loads no engine: a
// session starts through `startPractice`, which loads it on demand.

import { type VerdictClient, VerdictError } from "../client";
import { type PracticeAccount, type PracticeOptions, type PracticeSession, startPractice } from "./index";

export interface PracticeState {
  session: PracticeSession | null;
  /** The wallet actions are signed with: one of `session.accounts`. */
  account: PracticeAccount | null;
}

export const PRACTICE_OFF: PracticeState = { session: null, account: null };

/** Why a session that finished opening was not switched on. */
export const PRACTICE_SUPERSEDED = "Practice mode was started again or left before this session finished opening.";

export class PracticeSwitch {
  private seq = 0;
  private current: PracticeState = PRACTICE_OFF;

  constructor(
    private readonly onChange: (next: PracticeState, prev: PracticeState) => void,
    private readonly start: (options: Partial<PracticeOptions>) => Promise<PracticeSession> = startPractice,
  ) {}

  get state(): PracticeState {
    return this.current;
  }

  /**
   * Start a session from the snapshot (its engine loads now) and switch to
   * it, acting as the wallet it starts with. A later `enter` or `leave` supersedes a
   * session still opening: that one is dropped, and this call throws.
   */
  async enter(options: Partial<PracticeOptions> = {}): Promise<PracticeSession> {
    const mine = ++this.seq;
    const session = await this.start(options);
    if (mine !== this.seq) throw new VerdictError(PRACTICE_SUPERSEDED);
    this.set({ session, account: session.account });
    return session;
  }

  /** Back to the chain (or the demo): everything done in practice is gone. */
  leave(): void {
    this.seq++;
    if (this.current !== PRACTICE_OFF) this.set(PRACTICE_OFF);
  }

  /** Act as another wallet of the session (a counterparty made with `newAccount`). */
  actAs(account: PracticeAccount): void {
    const s = this.current.session;
    if (!s || !s.accounts.includes(account)) throw new VerdictError("That wallet is not one of this practice session's.");
    this.set({ session: s, account });
  }

  private set(next: PracticeState): void {
    const prev = this.current;
    this.current = next;
    this.onChange(next, prev);
  }
}

/** The client the app reads and acts through: the practice session's while one is on. */
export function clientOf(state: PracticeState, chain: VerdictClient): VerdictClient {
  return state.session?.client ?? chain;
}
