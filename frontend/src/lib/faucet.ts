// Where to get test funds: ADA from the Cardano testnet faucet, tUSD from the
// app's own faucet on the Protocol page.

import { USDCX } from "verdict-off-chain";

import type { AssetClass } from "../data/types";
import { collateralSymbol, isFaucetAsset } from "./format";
import { href } from "./router";

/** The Cardano testnet faucet (preprod and preview test ADA). */
export const ADA_FAUCET_URL = "https://docs.cardano.org/cardano-testnets/tools/faucet";

/** The tUSD faucet section of the Protocol page. */
export const TUSD_FAUCET_HREF = href.protocolFaucet;

/** Circle's list of the networks USDCx is on, Cardano Preprod among them. */
export const USDCX_INFO_URL = "https://developers.circle.com/xreserve/references/supported-blockchains-and-domains";

/**
 * Where a market's collateral comes from, when it is not tUSD: the tUSD
 * faucet cannot help with it. USDCx is named; any other allowed asset is
 * named by its symbol. Null for tUSD.
 */
export function collateralSource(asset: AssetClass, network: string): { text: string; link: string | null } | null {
  if (isFaucetAsset(asset)) return null;
  const sym = collateralSymbol(asset);
  if (USDCX[network] === asset.policy + asset.name) {
    return {
      text:
        `This market's collateral is USDCx, Circle's USDC on Cardano, not tUSD: the faucet on the Protocol page does not ` +
        `give it. Only a wallet that already holds ${network} USDCx from Circle can mint here.`,
      link: USDCX_INFO_URL,
    };
  }
  return { text: `This market's collateral is ${sym}, not tUSD: the faucet on the Protocol page does not give it.`, link: null };
}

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
