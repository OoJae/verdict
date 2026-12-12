// A table too wide for a phone scrolls sideways inside its wrapper
// (.table-wrap). A keyboard can scroll it only when the wrapper takes focus,
// so a wrapper that overflows gets tabindex 0, the region role and a name
// from its section's heading, and styles.css shows a scroll hint on it
// ([data-scrolls]). A wrapper that fits gets none of these, so a wide screen
// gains no Tab stop that does nothing.

const WRAP = ".table-wrap";

/** The region's name: its section's heading, else the table's own caption. */
function nameOf(el: HTMLElement): string {
  const heading =
    el.querySelector("h2, caption") ?? el.closest(".card, section, details")?.querySelector("h2, summary .mono, summary");
  const text = heading?.textContent?.replace(/\s+/g, " ").trim();
  return text ? `${text}, table` : "Table";
}

/** Marks the wrappers under `root` that overflow, and unmarks those that no longer do. */
export function markScrollRegions(root: ParentNode): void {
  for (const el of root.querySelectorAll<HTMLElement>(WRAP)) {
    const scrolls = el.scrollWidth > el.clientWidth + 1;
    if (scrolls === el.hasAttribute("data-scrolls")) continue;
    if (scrolls) {
      el.setAttribute("data-scrolls", "");
      el.setAttribute("tabindex", "0");
      el.setAttribute("role", "region");
      el.setAttribute("aria-label", nameOf(el));
    } else {
      for (const a of ["data-scrolls", "tabindex", "role", "aria-label"]) el.removeAttribute(a);
    }
  }
}

/**
 * Keeps `root`'s wide tables reachable from the keyboard as pages render and
 * the window changes size, checking at most once a frame. Returns a cleanup.
 */
export function watchScrollRegions(root: HTMLElement): () => void {
  let frame = 0;
  const check = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      markScrollRegions(root);
    });
  };
  const obs = new MutationObserver(check);
  obs.observe(root, { childList: true, subtree: true });
  window.addEventListener("resize", check);
  check();
  return () => {
    obs.disconnect();
    window.removeEventListener("resize", check);
    if (frame) cancelAnimationFrame(frame);
  };
}
