// Where to get test funds: ADA from the Cardano testnet faucet, tUSD from the
// app's own faucet on the Protocol page.

import { href } from "./router";

/** The Cardano testnet faucet (preprod and preview test ADA). */
export const ADA_FAUCET_URL = "https://docs.cardano.org/cardano-testnets/tools/faucet";

/** The tUSD faucet section of the Protocol page. */
export const TUSD_FAUCET_HREF = href.protocolFaucet;

export interface FaucetHints {
  /** The message is about too little ADA. */
  ada: boolean;
  /** The message is about too little tUSD. */
  tusd: boolean;
}

/**
 * Which faucets an error message points to. The wallet and chain messages
 * that mean "not enough ADA" or "not enough tUSD" are matched; anything else
 * points nowhere.
 */
export function faucetHints(message: string | undefined | null): FaucetHints {
  const m = message ?? "";
  const ada =
    /\bADA\b/.test(m) &&
    /(not hold enough|not enough|insufficient|Add ADA|Fund it|Keep about|no ADA|holds no)/i.test(m) &&
    !/ADA\/USD/.test(m);
  const tusd = /\btUSD\b/.test(m) && /(not hold enough|not enough|insufficient|faucet|lower than)/i.test(m);
  return { ada, tusd };
}
