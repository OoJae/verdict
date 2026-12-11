// Market-level helpers on top of emulator.testkit: create a market, mint,
// read state. Test-only.

import { createHash } from "node:crypto";

import type { UTxO } from "@meshsdk/core";

import type { Key, World } from "./emulator.testkit.js";
import {
  createMarketParts,
  faucetParts,
  guardianAuth,
  marketTimeline,
  mintSetParts,
  type MarketTerms,
} from "./parts.js";
import {
  getMarket,
  isCanonicalPool,
  listOrders,
  listPools,
  type MarketUtxo,
  type OrderUtxo,
  type PoolUtxo,
  positionsOf,
  quantityOf,
} from "./readers.js";
import { noName, yesName } from "./scripts.js";
import type { AssetClass, Credential, Resolver } from "./types.js";

export const UNIT = 2_000_000n;
export const TTL = 60_000;

export function questionHash(q: string): string {
  return createHash("sha256").update(q).digest("hex");
}

export async function faucet(w: World, who: Key, amount: bigint): Promise<void> {
  await w.send(who, faucetParts(w.ctx, { amount }));
}

export function walletUtxos(w: World, who: Key): UTxO[] {
  return w.em.utxos({ address: who.address });
}

export function tusdOf(w: World, who: Key): bigint {
  return walletUtxos(w, who).reduce((s, u) => s + quantityOf(u, w.scripts.testUsd.unit), 0n);
}

export function positions(w: World, who: Key, marketId: string) {
  return positionsOf(walletUtxos(w, who), w.scripts, marketId);
}

export async function market(w: World, marketId: string): Promise<MarketUtxo> {
  const m = await getMarket(w.em, w.scripts, marketId);
  if (!m) throw new Error(`market ${marketId} not found`);
  return m;
}

export async function pools(w: World, marketId: string): Promise<PoolUtxo[]> {
  const m = await market(w, marketId).catch(() => null);
  const all = await listPools(w.em, w.scripts, marketId);
  return m ? all.filter((p) => isCanonicalPool(p, m.datum, w.scripts)) : all;
}

export async function poolTotal(w: World, marketId: string): Promise<bigint> {
  return (await pools(w, marketId)).reduce((s, p) => s + p.collateral, 0n);
}

export type CreateOpts = {
  resolver?: Resolver;
  creator?: Key;
  unit?: bigint;
  terms?: Partial<MarketTerms>;
  allowUnverifiedResolver?: boolean;
};

export async function createMarket(w: World, opts: CreateOpts = {}): Promise<{ marketId: string; terms: MarketTerms }> {
  const creator = opts.creator ?? w.creator;
  const settings = await w.config();
  const now = w.now();
  const timeline = marketTimeline(settings.datum.current, now, { ttlMs: TTL, tradingMs: 120_000 });
  const terms: MarketTerms = {
    questionHash: questionHash(`q-${now}-${Math.random()}`),
    collateral: w.tusd,
    unit: opts.unit ?? UNIT,
    ...timeline,
    resolver: opts.resolver ?? { kind: "single", credential: { kind: "key", hash: w.resolver.pkh } },
    creator: creator.address,
    ...opts.terms,
  };
  const seed = walletUtxos(w, creator).find((u) => u.output.amount.length === 1)!;
  const action = createMarketParts(w.ctx, {
    seed,
    settings,
    terms,
    now,
    ttlMs: TTL,
    allowUnverifiedResolver: opts.allowUnverifiedResolver,
  });
  await w.send(creator, action);
  return { marketId: action.marketId, terms };
}

export async function mintSets(w: World, who: Key, marketId: string, k: bigint): Promise<void> {
  const m = await market(w, marketId);
  const settings = await w.config();
  await w.send(
    who,
    mintSetParts(w.ctx, { market: m, settings: settings.utxo, pools: await pools(w, marketId), k, now: w.now(), ttlMs: TTL }),
  );
}

export function guardians(w: World) {
  return guardianAuth(w.ctx, w.guardians.slice(0, 2).map((g) => g.pkh));
}

/** A market's book: well-formed orders on its exact YES/NO against tUSD. */
export async function orders(w: World, marketId: string): Promise<OrderUtxo[]> {
  return listOrders(w.em, w.scripts, { marketId, collateral: w.tusd });
}

/** The exact YES and NO asset classes of a market. */
export function sides(w: World, marketId: string): { yes: AssetClass; no: AssetClass } {
  return {
    yes: { policy: w.scripts.pool.hash, name: yesName(marketId) },
    no: { policy: w.scripts.pool.hash, name: noName(marketId) },
  };
}

export const keyCred = (k: Key): Credential => ({ kind: "key", hash: k.pkh });
