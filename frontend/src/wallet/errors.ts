// Turns CIP-30 / Mesh wallet errors into messages a person can act on.
// Mesh wraps wallet errors as "[BrowserWallet] ...: {json}", so the CIP-30
// error code is recovered from the text when it is not on the object.

export function walletErrorCode(e: unknown): number | null {
  if (e && typeof e === "object" && "code" in e && typeof (e as { code: unknown }).code === "number") {
    return (e as { code: number }).code;
  }
  const text = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  const m = /"code"\s*:\s*(-?\d+)/.exec(text);
  return m ? Number(m[1]) : null;
}

function rawText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  if (e && typeof e === "object" && "info" in e) return String((e as { info: unknown }).info);
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

export type WalletAction = "connect" | "sign" | "submit" | "read";

export function friendlyWalletError(e: unknown, action: WalletAction = "connect"): string {
  const code = walletErrorCode(e);
  const text = rawText(e);
  const declined = /declin|refus|reject|cancel|denied|user abort/i.test(text);

  if (action === "connect") {
    if (code === -3 || declined) return "Connection was declined in the wallet.";
    if (code === -4 || /account.?change/i.test(text)) return "The wallet account changed. Connect again.";
    if (/not (installed|found)|undefined/i.test(text)) return "That wallet is not available in this browser.";
  }
  if (action === "sign") {
    if (code === 2 || code === -3 || declined) return "Signing was declined in the wallet.";
    if (code === 1) return "The wallet cannot sign this transaction with the connected account.";
  }
  if (action === "submit") {
    if (/BadInputsUTxO|ValueNotConserved|already been included/i.test(text)) {
      return "Some inputs were already spent. Refresh and try again.";
    }
    if (/OutsideValidityInterval/i.test(text)) return "The transaction validity window has passed. Try again.";
  }
  if (code === -1) return "The wallet rejected the request as invalid.";
  if (code === -2) return "The wallet reported an internal error. Unlock it and try again.";
  const short = text.replace(/^\[BrowserWallet\]\s*/, "");
  return short.length > 220 ? short.slice(0, 220) + "…" : short || "Unknown wallet error.";
}
