// Minimal hash router: #/, #/market/<id>, #/create, #/portfolio, #/protocol
// (#/protocol/faucet scrolls to the tUSD faucet), #/attacks.

import { useEffect, useState } from "react";

export type Route =
  | { page: "markets" }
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
  const m = /^\/market\/([0-9a-fA-F]{2,64})$/.exec(path);
  if (m) return { page: "market", id: m[1].toLowerCase() };
  return { page: "notfound" };
}

/** A string that changes when the page shown changes. */
export function routeKey(r: Route): string {
  return r.page === "market" ? `market:${r.id}` : r.page === "protocol" && r.section ? `protocol:${r.section}` : r.page;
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
  market: (id: string) => `#/market/${id}`,
  create: "#/create",
  portfolio: "#/portfolio",
  protocol: "#/protocol",
  protocolFaucet: "#/protocol/faucet",
  attacks: "#/attacks",
};
