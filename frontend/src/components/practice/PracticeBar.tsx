// Practice mode's banner, under the header on every page while practice is
// on: what this is (PRACTICE_NOTE), when the snapshot was taken, the practice
// clock with a way to move it forward, and Reset and Leave. Always mounted:
// it also points the app's clock (`useNow`) at the ledger's while practice is
// on, and turns explorer links off, since nothing here is on chain.

import { type FormEvent, useLayoutEffect, useState } from "react";

import { useClient } from "../../data/ClientContext";
import { setOffChain } from "../../lib/explorer";
import { clockMoved, setClock, useNow } from "../../lib/hooks";
import { PRACTICE_NOTE } from "../../wallet/actor";
import "../../practice.css";
import { usePracticeEntry } from "./entry";
import { fromInput, inputValue, utcMinute, utcSecond } from "./time";

/** Leave practice; from the practice page, go to the market list, which then reads the chain. */
export function leaveTo(leave: () => void): void {
  leave();
  if (window.location.hash.startsWith("#/practice")) window.location.hash = "#/";
}

export function PracticeBar() {
  const { practice, invalidate } = useClient();
  const { busy, error, enter, leave } = usePracticeEntry();
  const now = useNow(1000);
  const [when, setWhen] = useState("");
  const [jumpError, setJumpError] = useState<string | null>(null);
  const [jumping, setJumping] = useState(false);

  // While practice is on, every page reads the ledger's clock, and links to no explorer.
  useLayoutEffect(() => {
    setOffChain(practice !== null);
    setClock(practice ? () => practice.now() : null);
    setJumpError(null);
    return () => {
      setOffChain(false);
      setClock(null);
    };
  }, [practice]);

  if (!practice) return null;

  const jump = async (e: FormEvent) => {
    e.preventDefault();
    const t = fromInput(when);
    if (t === null) {
      setJumpError("Enter a date and a time (UTC).");
      return;
    }
    setJumping(true);
    try {
      await practice.jumpTo(t);
      setJumpError(null);
      setWhen("");
      clockMoved();
      invalidate();
    } catch (err) {
      setJumpError(err instanceof Error ? err.message : String(err));
    } finally {
      setJumping(false);
    }
  };

  return (
    <section className="practice-bar" aria-label="Practice mode">
      <div className="practice-bar-inner">
        <p className="practice-note">{PRACTICE_NOTE}</p>
        <dl className="practice-times">
          <div>
            <dt className="label">Snapshot of preprod</dt>
            <dd className="mono">{utcMinute(practice.snapshot.tip.time)}</dd>
          </div>
          <div>
            <dt className="label">Practice clock</dt>
            <dd className="mono">{utcSecond(now)}</dd>
          </div>
        </dl>
        <form className="practice-jump" onSubmit={jump} noValidate>
          <label>
            <span className="label">Jump to (UTC)</span>
            <input
              type="datetime-local"
              step={60}
              min={inputValue(now)}
              value={when}
              onChange={(e) => setWhen(e.target.value)}
              aria-describedby={jumpError ? "practice-jump-error" : undefined}
            />
          </label>
          <button type="submit" className="btn small" disabled={jumping || when === ""}>
            {jumping ? "Moving…" : "Jump"}
          </button>
        </form>
        <div className="practice-actions">
          <button type="button" className="btn small" onClick={() => void enter()} disabled={busy}>
            {busy ? "Starting again…" : "Reset"}
          </button>
          <button type="button" className="btn small" onClick={() => leaveTo(leave)}>
            Leave
          </button>
        </div>
      </div>
      {(jumpError || error) && (
        <p className="practice-bar-error err small" id="practice-jump-error" role="alert">
          {jumpError ?? error}
        </p>
      )}
    </section>
  );
}
