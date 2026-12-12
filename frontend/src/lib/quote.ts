// How the trade panel words a quote that no route can fill.

import type { QuoteSummary } from "../data/venue";

export interface RouteNotice {
  /** The warning line. */
  warning: string;
  /** Each route and why it cannot fill the trade, shown once each. */
  reasons: string[];
}

/**
 * The warning for a quote no route fills, or null when one does. When the
 * quote lists its routes, each reason is shown once, in that list, rather than
 * also joined into the warning.
 */
export function routeNotice(summary: QuoteSummary, filled: boolean): RouteNotice | null {
  if (filled || !summary.error) return null;
  if (summary.alternatives.length > 0) {
    return { warning: "No route can fill this now.", reasons: summary.alternatives };
  }
  return { warning: `No route can fill this now: ${summary.error.replace(/\.$/, "")}.`, reasons: [] };
}
