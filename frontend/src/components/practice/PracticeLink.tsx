// The header's way into practice mode: a link to #/practice, which turns it on.
// While a session opens, or is on, the link says so.

import { usePracticeEntry } from "./entry";

export function PracticeLink({ current }: { current: boolean }) {
  const { practice, busy } = usePracticeEntry();
  const state = practice ? "on" : busy ? "opening" : null;
  return (
    <a
      href="#/practice"
      className={`practice-link${current ? " active" : ""}`}
      aria-current={current ? "page" : undefined}
      title="Try every step on a private copy of preprod, in this tab: nothing reaches the chain"
    >
      Practice
      {state && (
        <span className={`practice-link-state ${state}`}>
          <span className="sr-only">{state === "on" ? " (on)" : " (opening)"}</span>
        </span>
      )}
    </a>
  );
}
