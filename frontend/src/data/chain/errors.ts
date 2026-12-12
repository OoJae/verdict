// Turns what building, signing and submitting a transaction can throw into a
// VerdictError a person can act on. Mesh's TxBuilder throws `TxBuildError`
// (with a `code` and `details`) while building and `TxPlanError` while
// signing and submitting; the SDK's builders throw plain Errors for actions
// that are not valid at this time. Matched by name and code so the mapping
// is testable without Mesh.

import { type DescribeOptions, describeProviderError } from "../../provider/mesh";
import { httpErrorInfo, shortHttpError } from "../../provider/httpError";
import { friendlyWalletError } from "../../wallet/errors";
import { VerdictError } from "../client";

interface MeshError {
  name: string;
  code: string;
  message: string;
  details?: unknown;
  cause?: unknown;
  part?: string;
  label?: string;
}

function meshError(e: unknown): MeshError | null {
  if (!(e instanceof Error)) return null;
  const x = e as Error & { code?: unknown };
  if ((x.name === "TxBuildError" || x.name === "TxPlanError" || x.name === "TxPartError") && typeof x.code === "string") {
    return x as unknown as MeshError;
  }
  return null;
}

/** One script failure as Mesh reports it (`PartFailure`). */
export interface ScriptFailureInfo {
  tag: string;
  index: number;
  message?: string;
  logs?: string[];
  part?: string;
  label?: string;
}

// Labels the SDK's builders put on the parts whose redeemers run scripts.
const LABELS: Record<string, string> = {
  accountant: "pool accountant",
  positions: "YES/NO token policy",
  poolIn: "pool vault",
  faucet: "tUSD faucet policy",
  beacon: "market beacon policy",
  market: "market validator",
};

const TAGS: Record<string, string> = {
  SPEND: "spend",
  MINT: "mint",
  REWARD: "withdrawal",
  CERT: "certificate",
  VOTE: "vote",
  PROPOSE: "proposal",
};

/** "the pool accountant (withdrawal redeemer 0): <opening log line>" */
export function describeFailure(f: ScriptFailureInfo): string {
  // The venue labels each order spend `order:<txHash>#<ix>` (see the SDK's orderLabel).
  const order = f.label ? /^order:([0-9a-f]{8})[0-9a-f]*#(\d+)$/.exec(f.label) : null;
  const who = order ? `limit order ${order[1]}…#${order[2]}` : ((f.label && LABELS[f.label]) ?? f.label ?? f.part ?? "a script");
  const tag = TAGS[String(f.tag).toUpperCase()] ?? String(f.tag).toLowerCase();
  const rule = f.logs?.find((l) => l.trim().length > 0)?.trim();
  const why = rule ?? (f.message ? f.message.split("\n")[0]!.slice(0, 160) : null);
  return `the ${who} (${tag} redeemer ${f.index})${why ? `: ${why}` : ""}`;
}

/** A provider error serialised with its HTTP headers (Mesh's `{"data":…,"headers":…}`). */
const HEADERS = /"headers"\s*:/;

function cut(s: string, n = 220): string {
  return s.length > n ? s.slice(0, n) + "…" : s;
}

function timeOf(msg: string): string {
  const m = /(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/.exec(msg);
  return m ? new Date(m[1]!).toLocaleString() : "";
}

/** Errors the SDK's builders throw before anything is built. */
function fromSdk(msg: string): string | null {
  if (/^Not valid yet/i.test(msg)) {
    const t = timeOf(msg);
    return `The chain has not reached the time this action needs yet${t ? ` (${t})` : ""}. Try again in a minute.`;
  }
  if (/^Window closed/i.test(msg)) return "The window for this action has closed.";
  if (/^Pools hold/i.test(msg)) return "The market's pools hold less collateral than this payout. Refresh and try again.";
  if (/outcome is not final yet/i.test(msg)) {
    return "The outcome is not final yet: unpaired tokens pay out once it is. Burn complete sets instead.";
  }
  if (/Minting is closed/i.test(msg)) return "Minting is closed: the market is no longer open.";
  if (/merge needs at least two pools/i.test(msg)) return "A merge needs at least two pools.";
  if (/k must be positive|Burn a positive amount/i.test(msg)) return "Enter a positive amount.";
  if (/^The order would expire at/i.test(msg)) return "That expiry has already passed (an order expires at the market's cutoff at the latest).";
  if (/^min_fill must be within/i.test(msg)) return "The minimum fill must be between 1 and the order's quantity.";
  if (/^The price must be positive|^The amount must be positive/i.test(msg)) return "Enter a positive quantity and price.";
  if (/^(Take must be within|A fill takes at least min_fill|The payment is below the order's price)/i.test(msg)) {
    return "An order in the book changed since it was read. Refresh the quote and try again.";
  }
  if (/No blueprint was bundled/i.test(msg)) {
    return "This build has no script blueprint and the chain has no reference script for this action.";
  }
  return null;
}

export type Stage = "build" | "sign" | "submit";

/**
 * A failed submission in practice mode, where the "network" is the practice
 * ledger in this tab: its refusal (a PracticeRejection, which Mesh wraps)
 * names the ledger rule, and nothing was sent anywhere.
 */
export function practiceSubmitError(e: unknown): VerdictError {
  if (e instanceof VerdictError) return e;
  // Mesh wraps what the ledger threw: read the innermost error.
  let x: unknown = e;
  let inner: unknown = e;
  for (let i = 0; i < 5 && x instanceof Error; i++) {
    if (x.name === "PracticeRejection") return new VerdictError(`The practice ledger refused the transaction: ${cut(x.message, 300)}`);
    inner = x;
    x = (x as { cause?: unknown }).cause;
  }
  if (x !== undefined && !(x instanceof Error)) inner = x;
  const msg = inner instanceof Error ? inner.message : String(inner);
  return new VerdictError(`The practice ledger could not apply the transaction: ${cut(msg, 300)}`);
}

/** `opts` says how to word provider failures (see `describeProviderError`). */
export function friendlyChainError(e: unknown, stage: Stage = "build", opts: DescribeOptions = {}): VerdictError {
  if (e instanceof VerdictError) return e;
  const m = meshError(e);
  if (m) {
    switch (m.code) {
      case "EVALUATION_FAILED": {
        const failures = ((m.details as { failures?: ScriptFailureInfo[] } | undefined)?.failures ?? []).slice(0, 3);
        const what = failures.length ? failures.map(describeFailure).join("; ") : cut(m.message);
        return new VerdictError(`A Verdict script rejected this transaction, so nothing was signed or sent. Failed: ${what}.`);
      }
      case "EXUNITS_EXCEEDED":
      case "TX_TOO_LARGE":
        return new VerdictError("This transaction is too large for one block. Try a smaller amount or fewer pools.");
      case "INSUFFICIENT_FUNDS":
        return new VerdictError(
          "Your wallet does not hold enough to pay for this transaction (tUSD for the deposit, and ADA for fees and the minimum ADA on new outputs).",
        );
      case "INSUFFICIENT_COLLATERAL":
      case "INVALID_COLLATERAL":
        return new VerdictError(
          "No UTxO in your wallet can serve as collateral. Keep about 5 ADA in a plain ADA UTxO, or set collateral in the wallet.",
        );
      case "OUTPUT_BELOW_MIN_COIN":
        return new VerdictError("An output would hold less ADA than the ledger requires. Add ADA to your wallet and try again.");
      case "UTXO_NOT_FOUND":
        return new VerdictError("Chain data changed since it was read (an input was spent). Refresh and try again.");
      case "NETWORK_MISMATCH":
        return new VerdictError("Your wallet and this app are on different networks. Switch the wallet's network and reconnect.");
      case "MISSING_PAYER":
        return new VerdictError("Connect a wallet to continue.");
      case "PROVIDER_FAILED":
      case "MISSING_PARAMETER":
        return new VerdictError(`The chain provider could not be read: ${describeProviderError(m.cause ?? m.message, opts)}`);
      case "SIGN_DECLINED":
        return new VerdictError("Signing was declined in the wallet.");
      case "SIGNER_FAILED":
        return new VerdictError(friendlyWalletError(m.cause ?? e, "sign"));
      case "MISSING_SIGNATURES":
        return new VerdictError("The wallet did not sign for every key this transaction needs. Check the connected account.");
      case "REJECTED":
        return new VerdictError(`The network rejected the transaction: ${friendlyWalletError(m.cause ?? e, "submit")}`);
      case "SUBMIT_FAILED":
        return new VerdictError(
          "The transaction was sent but the provider did not confirm it. Check the explorer before trying again.",
        );
      case "EXPIRED":
      case "NOT_YET_VALID":
        return new VerdictError("The transaction's validity window does not match the chain's time. Try again.");
      default:
        return new VerdictError(cut(HEADERS.test(m.message) ? shortHttpError(m.message) : m.message));
    }
  }
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  const sdk = msg ? fromSdk(msg) : null;
  if (sdk) return new VerdictError(sdk);
  if (stage === "build" && (httpErrorInfo(e).status !== null || /fetch|network/i.test(msg))) {
    return new VerdictError(describeProviderError(e, opts));
  }
  return new VerdictError(friendlyWalletError(e, stage === "build" ? "read" : stage));
}
