// Checking an attestor group's signature on a market's proposal (L3) in the
// browser. The message is rebuilt from the group's network tag, the
// deployment's outcome policy, the market id and the proposed outcome (the
// SDK's `attestationMessage`), and the signature the proposing transaction
// carries is verified against the group key (`verifyAttestation`: one pairing,
// whatever the group's size). Pure: the caller reads the transaction
// (client.attestationOf) and passes what it found.

import { attestationMessage, verifyAttestation } from "verdict-off-chain";

import type { AttestationCheck, AttestationEvidence, AttestorInfo, Hex, Outcome, Status } from "./types";

/** "3 of 5". */
export const groupLabel = (a: Pick<AttestorInfo, "threshold" | "size">): string => `${a.threshold} of ${a.size}`;

/**
 * The outcome the market's status says was proposed, or null: nothing was
 * proposed, or the guardian decided after a veto (the datum then keeps only
 * the decision; the proposal is read from the proposing transaction).
 */
export function proposedOutcomeOf(status: Status): Outcome | null {
  switch (status.type) {
    case "Proposed":
      return status.outcome;
    case "Disputed":
      return status.proposed;
    case "Open":
    case "Decided":
      return null;
  }
}

const toHex = (b: Uint8Array): Hex => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/**
 * Check the signature in `ev` against the group key, for the outcome the
 * market's status states was proposed (the proposing transaction's own
 * outcome when the status no longer says).
 */
export function checkAttestation(
  info: Pick<AttestorInfo, "groupKey" | "networkTag" | "outcomePolicy">,
  marketId: Hex,
  status: Status,
  ev: AttestationEvidence | null,
): AttestationCheck {
  if (status.type === "Open") {
    return { status: "unproposed", outcome: null, txHash: null, signature: null, message: null, reason: null };
  }
  const outcome = proposedOutcomeOf(status) ?? ev?.outcome ?? null;
  const base = { outcome, txHash: ev?.txHash ?? null, signature: ev?.signature ?? null };
  const unchecked = (reason: string, message: Hex | null = null): AttestationCheck => ({
    ...base,
    status: "unchecked",
    message,
    reason,
  });
  if (!outcome) return unchecked(ev?.reason ?? "the proposed outcome is not known");
  let msg: Uint8Array;
  try {
    msg = attestationMessage(info.networkTag, info.outcomePolicy, marketId, outcome);
  } catch (e) {
    return unchecked(`the message could not be rebuilt: ${e instanceof Error ? e.message : String(e)}`);
  }
  const message = toHex(msg);
  if (!ev?.signature) return unchecked(ev?.reason ?? "no signature was read", message);
  // verifyAttestation is false for a malformed key or signature, as for a wrong one.
  const ok = verifyAttestation(info.groupKey, msg, ev.signature);
  return { ...base, status: ok ? "valid" : "invalid", message, reason: null };
}
