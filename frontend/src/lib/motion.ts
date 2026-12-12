// Motion that needs a line of script: whether the visitor allows it, and the
// "strike" on a primary button. Everything else moves in CSS (styles.css),
// and all of it stops under prefers-reduced-motion.

const REDUCE = "(prefers-reduced-motion: reduce)";

/** False when the visitor asked for reduced motion (or the browser cannot say). */
export function motionAllowed(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && !window.matchMedia(REDUCE).matches;
}

const STRIKE_CLASS = "is-striking";

/**
 * A primary click runs one strike: a narrow band of light crosses the button
 * once (the ::after animation in styles.css). One listener on the document
 * serves every primary button, whichever component drew it.
 *
 * It listens in the capture phase, so it runs before React's own handler at
 * the root: a transaction button disables itself ("Working…") as it is
 * clicked, and a listener that ran after React would find it disabled and
 * skip it. A keyboard press (Enter, Space) fires the same click.
 */
export function installStrike(doc: Pick<Document, "addEventListener"> = document): void {
  doc.addEventListener("click", strikeOn, true);
  doc.addEventListener("animationend", (e) => {
    if (e.animationName === "strike" && e.target instanceof Element) e.target.classList.remove(STRIKE_CLASS);
  });
}

function strikeOn(e: Event): void {
  if (!motionAllowed()) return;
  const target = e.target instanceof Element ? e.target.closest(".btn.primary") : null;
  if (!(target instanceof HTMLElement) || target.matches(":disabled, [aria-disabled='true']")) return;
  target.classList.remove(STRIKE_CLASS);
  // Reading layout restarts the animation when the button is clicked again mid-strike.
  void target.offsetWidth;
  target.classList.add(STRIKE_CLASS);
}
