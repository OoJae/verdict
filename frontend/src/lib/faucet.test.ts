import { describe, expect, it } from "vitest";
import { ADA_FAUCET_URL, TUSD_FAUCET_HREF, faucetHints } from "./faucet";
import { parseRoute } from "./router";

describe("faucet links for error messages", () => {
  it("points a lack of ADA to the testnet faucet", () => {
    for (const m of [
      "Your wallet does not hold enough to pay for this transaction (tUSD for the deposit, and ADA for fees and the minimum ADA on new outputs).",
      "An output would hold less ADA than the ledger requires. Add ADA to your wallet and try again.",
      "The wallet has no UTxO to seed the market with. Fund it with some ADA, then try again.",
      "No UTxO in your wallet can serve as collateral. Keep about 5 ADA in a plain ADA UTxO, or set collateral in the wallet.",
    ]) {
      expect(faucetHints(m).ada, m).toBe(true);
    }
    expect(ADA_FAUCET_URL).toBe("https://docs.cardano.org/cardano-testnets/tools/faucet");
  });

  it("points a lack of tUSD to the faucet section of the Protocol page", () => {
    expect(faucetHints("Not enough tUSD. Use the faucet on the Protocol page.")).toEqual({ ada: false, tusd: true });
    expect(parseRoute(TUSD_FAUCET_HREF)).toEqual({ page: "protocol", section: "faucet" });
  });

  it("points nowhere for other errors", () => {
    expect(faucetHints("Signing was declined in the wallet.")).toEqual({ ada: false, tusd: false });
    expect(faucetHints("Will ADA/USD be at or above 0.45? Not enough attestors.")).toEqual({ ada: false, tusd: false });
    expect(faucetHints(undefined)).toEqual({ ada: false, tusd: false });
  });
});
