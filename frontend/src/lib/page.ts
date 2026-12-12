// Page-level behaviour for keyboard and screen-reader users, and the sticky
// side column.

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

/** Sets `document.title` while mounted, and whenever `title` changes. */
export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = title;
  }, [title]);
}

/** How long to wait for a page's heading to appear (its data may still be loading). */
const HEADING_WAIT_MS = 10_000;

function focusHeading(root: HTMLElement): boolean {
  const h = root.querySelector<HTMLElement>("h1");
  if (!h) return false;
  if (!h.hasAttribute("tabindex")) h.setAttribute("tabindex", "-1");
  h.focus({ preventScroll: true });
  return true;
}

/** Whether focus is still where the navigation left it (or nowhere), so moving it takes nothing from the user. */
function untouched(from: Element | null): boolean {
  const a = document.activeElement;
  return a === null || a === document.body || a === from;
}

/**
 * After a navigation (a change of `key`, not the initial render), moves focus to
 * the main heading inside `main`, so a screen reader announces the new page
 * and Tab continues from there. A page that is still loading gets focus on its
 * heading when the heading appears.
 */
export function useHeadingFocus(main: RefObject<HTMLElement | null>, key: string): void {
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const root = main.current;
    if (!root) return;
    const from = document.activeElement;
    // The new page already put focus somewhere of its own (a section it was opened at).
    if (from && from !== document.body && root.contains(from)) return;
    if (focusHeading(root)) return;
    const obs = new MutationObserver(() => {
      if (!untouched(from) || focusHeading(root)) obs.disconnect();
    });
    obs.observe(root, { childList: true, subtree: true });
    const t = setTimeout(() => obs.disconnect(), HEADING_WAIT_MS);
    return () => {
      obs.disconnect();
      clearTimeout(t);
    };
  }, [main, key]);
}

/** Whether an element `height` px tall fits below a sticky offset of `top` px in a viewport `viewport` px tall. */
export function fitsBelow(height: number, top: number, viewport: number): boolean {
  return height > 0 && height + top <= viewport;
}

/**
 * The sticky offset of a side column `height` px tall: `top` (below the
 * header) when it fits in the viewport, else a negative offset that keeps its
 * bottom `margin` px above the viewport's bottom. A tall column then scrolls
 * with the page until its end is in view and stays there, so all of it can be
 * reached without a scroll box of its own.
 */
export function stickyTop(height: number, viewport: number, top: number, margin = 16): number {
  return fitsBelow(height, top + margin, viewport) ? top : Math.round(viewport - height - margin);
}

/** stickyTop for `el`, kept up to date as it or the window changes size. Pass the element from a callback ref. */
export function useStickyTop(el: HTMLElement | null, top: number): number {
  const [offset, setOffset] = useState(top);
  useLayoutEffect(() => {
    if (!el) return;
    const check = () => setOffset(stickyTop(el.getBoundingClientRect().height, window.innerHeight, top));
    check();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(check);
    ro?.observe(el);
    window.addEventListener("resize", check);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", check);
    };
  }, [el, top]);
  return offset;
}
