// Minimal hash router: #/, #/market/<id>, #/create, #/portfolio, #/protocol
// (#/protocol/faucet scrolls to the tUSD faucet), #/attacks. #/markets/trading
// opens the market list showing one phase.

import { useEffect, useState } from "react";
import { PHASES, type Phase } from "../data/types";

export type Route =
  | { page: "markets"; phase?: Phase }
  | { page: "market"; id: string }
  | { page: "create" }
  | { page: "portfolio" }
  | { page: "protocol"; section?: "faucet" }
  | { page: "attacks" }
  | { page: "notfound" };

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, "").replace(/\/+$/, "") || "/";
  if (path === "/" || path === "/markets") return { page: "markets" };
  if (path === "/create") return { page: "create" };
  if (path === "/portfolio") return { page: "portfolio" };
  if (path === "/protocol") return { page: "protocol" };
  if (path === "/protocol/faucet") return { page: "protocol", section: "faucet" };
  if (path === "/attacks") return { page: "attacks" };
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
  return r.page;
}

const PAGE_TITLE: Record<Route["page"], string> = {
  markets: "Markets",
  market: "Market",
  create: "Create a market",
  portfolio: "Portfolio",
  protocol: "Protocol",
  attacks: "Attacks",
  notfound: "Page not found",
};

/** The document title of a page: "Portfolio · Verdict". `detail` (a market's question) replaces the page name. */
export function pageTitle(r: Route, detail?: string | null): string {
  const name = detail?.trim() || PAGE_TITLE[r.page];
  return `${name} · Verdict`;
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const on = () => {
      setRoute(parseRoute(window.location.hash));
      window.scrollTo(0, 0);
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
};
