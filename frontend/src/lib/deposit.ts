// The ADA a mint leaves in a new pool. Minting into a market with no pool
// opens one, and the ledger makes every output hold a minimum of ADA: the
// minter pays it on top of the collateral. A merge or a sweep frees it later.

import { minCoin, output } from "@meshsdk/core";
import {
  DEFAULT_COINS_PER_UTXO_SIZE,
  type PlutusAddress,
  plutusAddressFromBech32,
  plutusAddressToBech32,
  poolDatumToData,
} from "verdict-off-chain";

import type { PoolDatum } from "../data/types";

// Stand-ins of the largest usual size (a key with a stake key), for an
// address that cannot be read: the result is then an upper estimate.
const KEY_WITH_STAKE: PlutusAddress = { payment: { kind: "key", hash: "00".repeat(28) }, stake: { kind: "key", hash: "00".repeat(28) } };
const POOL_SCRIPT: PlutusAddress = { payment: { kind: "script", hash: "00".repeat(28) }, stake: null };

function plutus(bech32: string): PlutusAddress {
  try {
    return plutusAddressFromBech32(bech32);
  } catch {
    return KEY_WITH_STAKE;
  }
}

/**
 * Lovelace a new pool output holding `collateral` must carry: the ledger
 * minimum for its address, value and inline PoolDatum. `poolAddress` is the
 * pool script's address (a stand-in is used without one), `networkId` 0 for
 * the test networks. Null when it cannot be worked out.
 */
export function freshPoolLovelace(
  pd: PoolDatum,
  collateral: bigint,
  poolAddress: string | null | undefined,
  networkId: 0 | 1 = 0,
  coinsPerUtxoSize = DEFAULT_COINS_PER_UTXO_SIZE,
): bigint | null {
  try {
    let address = poolAddress ?? "";
    try {
      plutusAddressFromBech32(address);
    } catch {
      address = plutusAddressToBech32(POOL_SCRIPT, networkId);
    }
    const datum = poolDatumToData({
      marketId: pd.marketId,
      collateral: pd.collateral,
      claimDeadline: pd.claimDeadline,
      feeAddress: plutus(pd.feeAddress),
      creator: plutus(pd.creator),
      creatorShareBps: pd.creatorShareBps,
    });
    const unit = pd.collateral.policy + pd.collateral.name;
    return minCoin(
      output({
        address,
        value: collateral > 0n ? { [unit]: collateral } : {},
        datum: { type: "inline", data: datum },
      }),
      { coinsPerUtxoSize },
    );
  } catch {
    return null;
  }
}
