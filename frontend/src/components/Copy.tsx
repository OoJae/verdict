import { useState } from "react";

/** Monospace value with a copy button. */
export function Copy({ value, display }: { value: string; display?: string }) {
  const [done, setDone] = useState(false);
  if (!value) return <span className="muted">not set</span>;
  return (
    <span className="copy">
      <span className="mono" title={value}>{display ?? value}</span>
      <button
        type="button"
        className="icon-btn"
        aria-label="Copy"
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
    </span>
  );
}
