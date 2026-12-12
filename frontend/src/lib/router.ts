// Minimal hash router: #/, #/market/<id>, #/create, #/portfolio, #/protocol
// (#/protocol/faucet scrolls to the tUSD faucet), #/attacks, #/practice (turns
// practice mode on), #/cover (price cover; #/cover/<id> starts from a market).
// #/markets/trading opens the market list showing one phase.
//
// A change of page runs inside a view transition where the browser has them
// and the visitor allows motion: the old main fades out, the new one rises
// into place, and a market's question travels from its row in the list to
// the title of its page (styles.css, "Route transitions").

import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { PHASES, type Phase } from "../data/types";
import { motionAllowed } from "./motion";

export type Route =
  | { page: "markets"; phase?: Phase }
  | { page: "market"; id: string }
  | { page: "create" }
  | { page: "portfolio" }
  | { page: "protocol"; section?: "faucet" }
  | { page: "attacks" }
  | { page: "practice" }
  | { page: "cover"; market?: string }
  | { page: "notfound" };

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, "").replace(/\/+$/, "") || "/";
  if (path === "/" || path === "/markets") return { page: "markets" };
  if (path === "/create") return { page: "create" };
  if (path === "/portfolio") return { page: "portfolio" };
  if (path === "/protocol") return { page: "protocol" };
  if (path === "/protocol/faucet") return { page: "protocol", section: "faucet" };
  if (path === "/attacks") return { page: "attacks" };
  if (path === "/practice") return { page: "practice" };
  if (path === "/cover") return { page: "cover" };
  const cover = /^\/cover\/([0-9a-fA-F]{2,64})$/.exec(path);
  if (cover) return { page: "cover", market: cover[1].toLowerCase() };
  const list = /^\/markets\/([a-z]+)$/i.exec(path);
  const phase = list && PHASES.find((p) => p.toLowerCase() === list[1].toLowerCase());
  if (phase) return { page: "markets", phase };
  const m = /^\/market\/([0-9a-fA-F]{2,64})$/.exec(path);
  if (m) return { page: "market", id: m[1].toLowerCase() };
  return { page: "notfound" };
}

/** A string that changes when the page shown changes. */
export function routeKey(r: Route): string {
  if (r.page === "market") return `market:${r.id}`;
  if (r.page === "protocol" && r.section) return `protocol:${r.section}`;
  if (r.page === "markets" && r.phase) return `markets:${r.phase}`;
  if (r.page === "cover" && r.market) return `cover:${r.market}`;
  return r.page;
}

const PAGE_TITLE: Record<Route["page"], string> = {
  markets: "Markets",
  market: "Market",
  create: "Create a market",
  portfolio: "Portfolio",
  protocol: "Protocol",
  attacks: "Attacks",
  practice: "Practice",
  cover: "Price cover",
  notfound: "Page not found",
};

/** The document title of a page: "Portfolio · Verdict". `detail` (a market's question) replaces the page name. */
export function pageTitle(r: Route, detail?: string | null): string {
  const name = detail?.trim() || PAGE_TITLE[r.page];
  return `${name} · Verdict`;
}

/** The view-transition name a market's question carries, on its list row and on its page's title. */
export const QUESTION_TRANSITION = "market-question";

/**
 * The market whose question last travelled between the list and its page,
 * and that question. The list names only that market's row, so the name is
 * unique on the page; the market page shows the question at once while the
 * rest of the market is read.
 */
let lastMarket: { id: string; title: string | null } | null = null;

/** Called as a market's row is opened, before the hash changes. */
export function rememberMarket(id: string, title: string | null): void {
  lastMarket = { id, title };
}

/** The question remembered for market `id`, if its row was the last one opened. */
export function rememberedTitle(id: string): string | null {
  return lastMarket?.id === id ? lastMarket.title : null;
}

/** Whether market `id` is the one whose question travels back to its row. */
export function isLastMarket(id: string): boolean {
  return lastMarket?.id === id;
}

/** The class on <html> while a page change is animating (styles.css scopes the route animation to it). */
const ROUTE_CLASS = "route-transition";
let transitions = 0;

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const apply = () => {
      setRoute(parseRoute(window.location.hash));
      window.scrollTo(0, 0);
    };
    const on = () => {
      if (typeof document.startViewTransition !== "function" || !motionAllowed() || document.hidden) {
        apply();
        return;
      }
      const root = document.documentElement;
      const mine = ++transitions;
      root.classList.add(ROUTE_CLASS);
      const vt = document.startViewTransition(() => flushSync(apply));
      const done = () => {
        if (mine === transitions) root.classList.remove(ROUTE_CLASS);
      };
      // A transition cut short (another page change, a hidden tab) rejects `ready`; the page still changes.
      vt.ready.catch(() => undefined);
      vt.finished.then(done, done);
    };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return route;
}

export const href = {
  markets: "#/",
  /** The market list showing one phase. */
  marketsIn: (phase: Phase) => `#/markets/${phase.toLowerCase()}`,
  market: (id: string) => `#/market/${id}`,
  create: "#/create",
  portfolio: "#/portfolio",
  protocol: "#/protocol",
  protocolFaucet: "#/protocol/faucet",
  attacks: "#/attacks",
  practice: "#/practice",
  cover: "#/cover",
  /** Price cover, starting from one market's threshold and day. */
  coverFor: (id: string) => `#/cover/${id}`,
};
