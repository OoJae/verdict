import { useState } from "react";

/**
 * Monospace value with a copy button. `label` names the value for screen
 * readers ("Copy market id"); without one the button names the value as
 * shown. `href` links the value, to an explorer say.
 */
export function Copy({ value, display, label, href }: { value: string; display?: string; label?: string; href?: string }) {
  const [done, setDone] = useState(false);
  if (!value) return <span className="muted">not set</span>;
  const shown = display ?? value;
  return (
    <span className="copy">
      {href ? (
        <a className="mono" href={href} target="_blank" rel="noreferrer" title={value}>
          {shown}
        </a>
      ) : (
        <span className="mono" title={value}>{shown}</span>
      )}
      <button
        type="button"
        className="icon-btn"
        aria-label={`Copy ${label ?? shown}`}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setDone(true);
            setTimeout(() => setDone(false), 1200);
          } catch {
            // clipboard may be unavailable; ignore
          }
        }}
      >
        {done ? "Copied" : "Copy"}
      </button>
      {/* The button's name stays "Copy …"; this says when it worked. */}
      <span className="sr-only" aria-live="polite">
        {done ? "Copied" : ""}
      </span>
    </span>
  );
}
