// Minimal hash router: #/, #/market/<id>, #/portfolio, #/protocol, #/attacks.

import { useEffect, useState } from "react";

export type Route =
  | { page: "markets" }
  | { page: "market"; id: string }
  | { page: "portfolio" }
  | { page: "protocol" }
  | { page: "attacks" }
  | { page: "notfound" };

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, "").replace(/\/+$/, "") || "/";
  if (path === "/" || path === "/markets") return { page: "markets" };
  if (path === "/portfolio") return { page: "portfolio" };
  if (path === "/protocol") return { page: "protocol" };
  if (path === "/attacks") return { page: "attacks" };
  const m = /^\/market\/([0-9a-fA-F]{2,64})$/.exec(path);
  if (m) return { page: "market", id: m[1].toLowerCase() };
  return { page: "notfound" };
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
  portfolio: "#/portfolio",
  protocol: "#/protocol",
  attacks: "#/attacks",
};
