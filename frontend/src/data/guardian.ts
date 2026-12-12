// What a guardian credential is, as far as this build can tell: the
// deployment's guardian multisig, which vetoes a wrong proposal; the dispute
// script, with which anyone can dispute a proposal by locking a bond and an
// arbiter decides; or a credential this build does not know. The Create page
// words its text, and the question a new market commits to, from the live
// config's guardian, so the market says how it can really be challenged.

import type { Challenge } from "verdict-off-chain";

import { formatAda } from "../lib/format";
import type { Credential, DisputeInfo } from "./types";

export type Guardian =
  | { kind: "multisig"; label: string }
  | { kind: "dispute"; bond: bigint; arbiterLabel: string | null }
  | { kind: "unknown" };

/** What this build knows about guardians: the deployment's multisig and its dispute script. */
export interface KnownGuardians {
  /** The guardian multisig's script hash (the record's `gNs`). */
  multisig?: { hash: string; threshold: number; size: number } | null;
  dispute?: DisputeInfo | null;
}

export function guardianOf(c: Credential, known: KnownGuardians): Guardian {
  const hash = c.hash.toLowerCase();
  if (c.type === "Script" && known.dispute && hash === known.dispute.hash.toLowerCase()) {
    return { kind: "dispute", bond: known.dispute.bond, arbiterLabel: known.dispute.arbiterLabel };
  }
  if (c.type === "Script" && known.multisig && hash === known.multisig.hash.toLowerCase()) {
    return { kind: "multisig", label: `${known.multisig.threshold}-of-${known.multisig.size} guardian multisig` };
  }
  return { kind: "unknown" };
}

/** The version of the ADA/USD question a market under this guardian commits to. */
export function challengeOf(g: Guardian): Challenge {
  return g.kind === "dispute" ? "dispute" : "veto";
}

/** A guardian in a few words, for a terms row or a configuration table. */
export function guardianLabel(g: Guardian): string {
  switch (g.kind) {
    case "dispute":
      return `open disputes, ${formatAda(g.bond)} bond`;
    case "multisig":
      return g.label;
    case "unknown":
      return "a credential this app does not know";
  }
}

/** How a proposal becomes final under this guardian, in a sentence. */
export function finalityText(g: Guardian): string {
  switch (g.kind) {
    case "dispute":
      return (
        `A proposal becomes final after the challenge window unless someone disputes it by locking ${formatAda(g.bond)}; ` +
        `${g.arbiterLabel ? `the arbiter (${g.arbiterLabel})` : "the arbiter"} then decides.`
      );
    case "multisig":
      return `A proposal becomes final after the challenge window unless the guardian (${g.label}) vetoes it.`;
    case "unknown":
      return "A proposal becomes final after the challenge window unless the guardian vetoes it.";
  }
}
