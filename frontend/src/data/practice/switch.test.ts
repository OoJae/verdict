// Practice mode's switch, as ClientProvider uses it: on and off, the client
// the app reads through, the acting wallet, and a session started twice or
// left while it was still opening.

import { describe, expect, it } from "vitest";

import type { VerdictClient } from "../client";
import type { PracticeAccount, PracticeSession } from "./index";
import { clientOf, PRACTICE_OFF, PRACTICE_SUPERSEDED, type PracticeState, PracticeSwitch } from "./switch";

const chain = { mode: "chain" } as unknown as VerdictClient;

/** A stand-in session: what the switch reads of one. */
function session(name: string): PracticeSession & { other: PracticeAccount } {
  const account = { ctx: { address: `addr_test1${name}a`, wallet: null } } as unknown as PracticeAccount;
  const other = { ctx: { address: `addr_test1${name}b`, wallet: null } } as unknown as PracticeAccount;
  return { client: { mode: "practice", name } as unknown as VerdictClient, account, accounts: [account, other], other } as unknown as PracticeSession & { other: PracticeAccount };
}

/** A start function whose sessions open when the test says so. */
function gated() {
  const pending: { name: string; open: () => void }[] = [];
  const start = () =>
    new Promise<PracticeSession>((resolve) => {
      const name = `s${pending.length}`;
      pending.push({ name, open: () => resolve(session(name)) });
    });
  return { start, pending };
}

describe("practice mode's switch", () => {
  it("switches the app's client to the session's and back, acting as the wallet the session starts with", async () => {
    const changes: [PracticeState, PracticeState][] = [];
    const sw = new PracticeSwitch((next, prev) => changes.push([next, prev]), async () => session("x"));
    expect(clientOf(sw.state, chain)).toBe(chain);
    const s = await sw.enter();
    expect(sw.state.session).toBe(s);
    expect(sw.state.account).toBe(s.account);
    expect(clientOf(sw.state, chain)).toBe(s.client);
    expect(clientOf(sw.state, chain).mode).toBe("practice");
    sw.leave();
    expect(sw.state).toBe(PRACTICE_OFF);
    expect(clientOf(sw.state, chain)).toBe(chain);
    // Each change names the state before it: a new session, then none.
    expect(changes.map(([n, p]) => [n.session === s, p.session === s])).toEqual([
      [true, false],
      [false, true],
    ]);
    // Leaving when off changes nothing.
    sw.leave();
    expect(changes).toHaveLength(2);
  });

  it("replaces a session started again, and drops one still opening when a later one is asked for", async () => {
    const { start, pending } = gated();
    const sw = new PracticeSwitch(() => undefined, start);
    const earlier = sw.enter();
    const second = sw.enter();
    // The earlier finishes opening after the later was asked for: it is dropped.
    pending[0]!.open();
    await expect(earlier).rejects.toThrow(PRACTICE_SUPERSEDED);
    expect(sw.state).toBe(PRACTICE_OFF);
    pending[1]!.open();
    const s = await second;
    expect(sw.state.session).toBe(s);
    // Started again from the snapshot: the new session replaces the one on.
    const third = sw.enter();
    pending[2]!.open();
    const s3 = await third;
    expect(sw.state.session).toBe(s3);
    expect(s3).not.toBe(s);
  });

  it("stays off when left while a session was opening", async () => {
    const { start, pending } = gated();
    const sw = new PracticeSwitch(() => undefined, start);
    const opening = sw.enter();
    sw.leave();
    pending[0]!.open();
    await expect(opening).rejects.toThrow(PRACTICE_SUPERSEDED);
    expect(sw.state).toBe(PRACTICE_OFF);
  });

  it("acts as another wallet of the session only", async () => {
    const sw = new PracticeSwitch(() => undefined, async () => session("y"));
    expect(() => sw.actAs(session("z").account)).toThrow(/not one of this practice session's/);
    const s = (await sw.enter()) as ReturnType<typeof session>;
    sw.actAs(s.other);
    expect(sw.state.account).toBe(s.other);
    expect(sw.state.session).toBe(s);
    expect(() => sw.actAs(session("z").account)).toThrow(/not one of this practice session's/);
    expect(sw.state.account).toBe(s.other);
  });
});
