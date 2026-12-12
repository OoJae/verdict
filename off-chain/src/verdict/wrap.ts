// Wrapped ADA (`wrapped_ada`): ADA as the native token wADA, one for one, so a
// market can take ADA as its collateral (the market config lists native
// tokens only). Lock N lovelace at the vault to mint N wADA; burn N wADA to
// take N lovelace back. For a market priced in wADA the SDK wraps and unwraps
// inside the same transaction as the mint, buy, burn, redeem or sell, so a
// holder of ADA alone can trade (`inAda`).
//
// See `wrapped_ada` in spec/verdict.md §5.

import { type IFetcher, mConStr0, minCoin, mint, output, type PartEntry, spend, type UTxO } from "@meshsdk/core";

import { type Action, DEFAULT_COINS_PER_UTXO_SIZE, type VerdictContext } from "./parts.js";
import { isUnseen, quantityOf } from "./readers.js";
import { type ScriptInfo, WADA_NAME, wrappedAdaScript } from "./scripts.js";
import type { AssetClass } from "./types.js";

export type WrappedAda = ScriptInfo & { address: string; unit: string };

const instances = new Map<number, WrappedAda>();

/** The wADA policy and vault for a network (the hash is the same on every network; the address is not). */
export function wrappedAdaOf(networkId: 0 | 1): WrappedAda {
  let w = instances.get(networkId);
  if (!w) {
    w = wrappedAdaScript(networkId);
    instances.set(networkId, w);
  }
  return w;
}

/** wADA as an asset class. */
export function wadaClass(): AssetClass {
  return { policy: wrappedAdaOf(0).hash, name: WADA_NAME };
}

/** Whether a market's collateral is wADA. */
export function isWada(c: AssetClass): boolean {
  return c.policy.toLowerCase() === wrappedAdaOf(0).hash && c.name.toLowerCase() === WADA_NAME;
}

/** A vault output: anyone who burns wADA may spend it. */
export type VaultUtxo = { utxo: UTxO; lovelace: bigint };

/**
 * A UTxO as a vault output the SDK spends, or null: at the vault address
 * itself (no stake part), no datum, no reference script, only lovelace (WA2).
 * Anything else at the script was sent there by hand.
 */
export function asVault(u: UTxO, networkId: 0 | 1): VaultUtxo | null {
  const o = u.output;
  if (o.address !== wrappedAdaOf(networkId).address || o.plutusData || o.dataHash || o.scriptRef) return null;
  if (!o.amount.every((a) => a.unit === "lovelace")) return null;
  return { utxo: u, lovelace: quantityOf(u, "lovelace") };
}

/** Every vault output on the network, largest first. */
export async function listVault(fetcher: IFetcher, networkId: 0 | 1): Promise<VaultUtxo[]> {
  let utxos: UTxO[];
  try {
    utxos = await fetcher.fetchAddressUTxOs(wrappedAdaOf(networkId).address);
  } catch (e) {
    if (isUnseen(e)) return [];
    throw e;
  }
  return utxos
    .map((u) => asVault(u, networkId))
    .filter((v): v is VaultUtxo => v !== null)
    .sort((a, b) => (a.lovelace === b.lovelace ? 0 : a.lovelace > b.lovelace ? -1 : 1));
}

/** The total ADA in vault outputs: what backs every wADA in circulation, and any gift on top. */
export function vaultTotal(vault: VaultUtxo[]): bigint {
  return vault.reduce((s, v) => s + v.lovelace, 0n);
}

const net = (ctx: VerdictContext) => ctx.scripts.params.networkId;

const wrapSrc = (ctx: VerdictContext) => (ctx.refs?.wrappedAda ? { reference: ctx.refs.wrappedAda } : wrappedAdaOf(net(ctx)).script);

/** The least lovelace a vault output can hold: the ledger's minimum for the largest such output. */
export function vaultMinimum(ctx: VerdictContext): bigint {
  const largest = output({ address: wrappedAdaOf(net(ctx)).address, value: { lovelace: 2n ** 63n - 1n } });
  return minCoin(largest, { coinsPerUtxoSize: ctx.coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE });
}

const ANY: ReturnType<typeof mConStr0> = mConStr0([]);

const vaultOut = (ctx: VerdictContext, lovelace: bigint, label: string): PartEntry =>
  output({ label, address: wrappedAdaOf(net(ctx)).address, value: { lovelace } });

/** Label of a vault output's spend part (its redeemer, in failures). */
export const vaultInLabel = (u: UTxO) => `vaultIn:${u.input.txHash}#${u.input.outputIndex}`;

const spendVault = (ctx: VerdictContext, v: VaultUtxo): PartEntry =>
  spend.plutus({ utxo: v.utxo, script: wrapSrc(ctx), redeemer: { data: ANY }, datum: "none", label: vaultInLabel(v.utxo) });

const wadaMint = (ctx: VerdictContext, q: bigint): PartEntry =>
  mint.plutus({ script: wrapSrc(ctx), redeemer: { data: ANY }, assets: { [WADA_NAME]: q }, label: "wada" });

/**
 * Wrap (WA2): lock `amount` lovelace at the vault and mint `amount` wADA to
 * the payer, or to whatever output of the same transaction needs it. An
 * amount below the vault minimum tops up an existing vault output (the
 * smallest in `vault`) instead of opening one.
 */
export function wrapParts(ctx: VerdictContext, p: { amount: bigint; vault?: VaultUtxo[] }): Action & { toppedUp: VaultUtxo | null } {
  if (p.amount <= 0n) throw new Error("Wrap a positive amount");
  if (p.amount >= vaultMinimum(ctx)) {
    return { toppedUp: null, window: {}, parts: [wadaMint(ctx, p.amount), vaultOut(ctx, p.amount, "vault")] };
  }
  const smallest = [...(p.vault ?? [])].sort((a, b) => (a.lovelace < b.lovelace ? -1 : a.lovelace > b.lovelace ? 1 : 0))[0];
  if (!smallest) {
    throw new Error(`${p.amount} lovelace is below a vault output's minimum (${vaultMinimum(ctx)}) and there is no vault output to top up`);
  }
  return {
    toppedUp: smallest,
    window: {},
    parts: [spendVault(ctx, smallest), wadaMint(ctx, p.amount), vaultOut(ctx, smallest.lovelace + p.amount, "vault")],
  };
}

/**
 * The vault outputs an unwrap of `amount` spends: largest first, until they
 * cover it and leave either nothing or at least the vault minimum behind.
 */
export function selectVault(vault: VaultUtxo[], amount: bigint, minimum: bigint): { spent: VaultUtxo[]; remainder: bigint } {
  const sorted = [...vault].sort((a, b) => (a.lovelace === b.lovelace ? 0 : a.lovelace > b.lovelace ? -1 : 1));
  const spent: VaultUtxo[] = [];
  let sum = 0n;
  for (const v of sorted) {
    spent.push(v);
    sum += v.lovelace;
    const rest = sum - amount;
    if (rest === 0n || rest >= minimum) return { spent, remainder: rest };
  }
  // Largest first may overshoot by less than the minimum; an exact match among the rest still pays out.
  const exact = sorted.find((v) => v.lovelace === amount);
  if (exact) return { spent: [exact], remainder: 0n };
  const total = vaultTotal(vault);
  throw new Error(
    total < amount
      ? `The vault holds ${total} lovelace, short of the ${amount} to unwrap`
      : `The vault cannot pay out ${amount} lovelace and keep its minimum (${minimum}) in what is left; unwrap a different amount`,
  );
}

/**
 * Unwrap (WA2, WA3): burn `amount` wADA and take `amount` lovelace out of the
 * vault, into the payer's change. What the spent vault outputs hold beyond it
 * goes back to the vault in one output.
 */
export function unwrapParts(ctx: VerdictContext, p: { amount: bigint; vault: VaultUtxo[] }): Action & { spent: VaultUtxo[]; remainder: bigint } {
  if (p.amount <= 0n) throw new Error("Unwrap a positive amount");
  const { spent, remainder } = selectVault(p.vault, p.amount, vaultMinimum(ctx));
  return {
    spent,
    remainder,
    window: {},
    parts: [...spent.map((v) => spendVault(ctx, v)), wadaMint(ctx, -p.amount), remainder > 0n && vaultOut(ctx, remainder, "vault")],
  };
}

/**
 * For a market priced in wADA: wrap what an action pays in and unwrap what it
 * pays out, as one net wrap or unwrap in the same transaction (WR1). `pay`
 * and `receive` are in collateral base units (lovelace for wADA). Nothing for
 * any other collateral, or when the two cancel out.
 */
export function inAda(
  ctx: VerdictContext,
  collateral: AssetClass,
  p: { pay?: bigint; receive?: bigint; vault?: VaultUtxo[] },
): Action[] {
  if (!isWada(collateral)) return [];
  const n = (p.pay ?? 0n) - (p.receive ?? 0n);
  if (n > 0n) return [wrapParts(ctx, { amount: n, vault: p.vault })];
  if (n < 0n) return [unwrapParts(ctx, { amount: -n, vault: p.vault ?? [] })];
  return [];
}
