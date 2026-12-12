// Which VerdictClient serves the app.

export type DataMode = "mock" | "chain";

/**
 * `VITE_DATA=mock` or `VITE_DATA=chain` decides. Unset (or anything else),
 * the app reads the chain when a deployment record is bundled and serves demo
 * fixtures otherwise.
 */
export function resolveDataMode(value: string | undefined, deployed: boolean): DataMode {
  const v = value?.trim().toLowerCase();
  if (v === "mock" || v === "chain") return v;
  return deployed ? "chain" : "mock";
}

/** Where a tab remembers that it is in the demo (sessionStorage: this tab only). */
export const DEMO_KEY = "verdict.demo";

/** The URL parameter that turns the demo on (`?demo=1`) or off (`?demo=0`). */
export const DEMO_PARAM = "demo";

/** The part of Storage the demo switch uses. */
export type DemoStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** What `?demo=` asks for: true, false, or null when it is absent or unclear. */
export function demoParam(search: string | undefined): boolean | null {
  const v = new URLSearchParams(search ?? "").get(DEMO_PARAM)?.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on" || v === "") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return null;
}

/**
 * The data mode for this page load. A build that reads the chain serves demo
 * data instead when the URL asks for it (`?demo=1`) or, without the
 * parameter, when this tab asked for it earlier; `?demo=0` goes back to the
 * chain. The URL's answer is remembered in `store`. A build that serves demo
 * data already has nothing to switch.
 */
export function pageDataMode(build: DataMode, search: string | undefined, store: DemoStore | null): DataMode {
  if (build !== "chain") return build;
  const asked = demoParam(search);
  try {
    if (asked === true) store?.setItem(DEMO_KEY, "1");
    else if (asked === false) store?.removeItem(DEMO_KEY);
    else return store?.getItem(DEMO_KEY) === "1" ? "mock" : "chain";
  } catch {
    // Storage can be blocked; the URL still decides this page load.
  }
  return asked ? "mock" : "chain";
}

/**
 * `href` asking for the demo (`demo=1`), for the chain (`demo=0`), or for
 * neither (null), on the same page, except that a market's page becomes the
 * market list: the demo's markets are not the chain's.
 */
export function demoHref(href: string, demo: boolean | null): string {
  const u = new URL(href);
  if (demo === null) u.searchParams.delete(DEMO_PARAM);
  else u.searchParams.set(DEMO_PARAM, demo ? "1" : "0");
  if (u.hash.startsWith("#/market/")) u.hash = "#/";
  return u.href;
}
