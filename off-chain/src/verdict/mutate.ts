// Mutations of well-formed actions: swap or drop labelled parts, and the
// labelled parts the builders make, without their checks. The must-reject
// suites use them on the TxEmulator and the devnet, and the live attack runner
// (./live-attacks.ts) on preprod and in practice mode. Browser-safe.

import { mConStr0, mint, output, type PartEntry, spend, type TxPart } from "@meshsdk/core";

import { orderDatumToData, orderRedeemerToData, poolDatumToData } from "./codec.js";
import { type Action, orderLabel, orderNextLabel, type VerdictContext } from "./parts.js";
import { assetUnit, canonical, collateralUnit, type OrderUtxo } from "./readers.js";
import { noName, yesName } from "./scripts.js";
import type { MarketDatum } from "./types.js";

/** Every part of an action, flattened. */
export function flat(a: Action): TxPart[] {
  const out: TxPart[] = [];
  const walk = (e: PartEntry) => {
    if (!e) return;
    if (Array.isArray(e)) e.forEach(walk);
    else out.push(e as TxPart);
  };
  a.parts.forEach(walk);
  return out;
}

/** The action with parts labelled `label` replaced (or dropped when `by` is empty). */
export function swap(a: Action, label: string, by: PartEntry[]): Action {
  let done = false;
  const parts: PartEntry[] = [];
  for (const p of flat(a)) {
    if (p.label === label && !done) {
      parts.push(...by);
      done = true;
    } else if (p.label !== label) {
      parts.push(p);
    }
  }
  if (!done) throw new Error(`no part labelled ${label}`);
  return { ...a, parts };
}

/** A position mint of any amounts (negative burns), labelled like the builders' own. */
export function positionsPart(ctx: VerdictContext, m: string, yes: bigint, no: bigint): TxPart {
  const assets: Record<string, bigint> = {};
  if (yes !== 0n) assets[yesName(m)] = yes;
  if (no !== 0n) assets[noName(m)] = no;
  return mint.plutus({
    script: ctx.refs?.pool ? { reference: ctx.refs.pool } : ctx.scripts.pool.script,
    redeemer: { data: mConStr0([]) },
    assets,
    label: "positions",
  });
}

/** A canonical pool output holding `collateral`, labelled like the builders' own. */
export function poolOut(ctx: VerdictContext, md: MarketDatum, collateral: bigint): TxPart {
  return output({
    label: "pool",
    address: ctx.scripts.pool.address,
    value: collateral > 0n ? { [collateralUnit(md.collateral)]: collateral } : {},
    datum: { type: "inline", data: poolDatumToData(canonical(md)) },
  });
}

/** A Fill of `order` whose redeemer names the output labelled `target`, labelled like the builder's own spend. */
export function fillSpendTo(ctx: VerdictContext, order: OrderUtxo, target: string): TxPart {
  return spend.plutus({
    utxo: order.utxo,
    script: ctx.refs?.order ? { reference: ctx.refs.order } : ctx.scripts.order.script,
    redeemer: { data: (tx) => orderRedeemerToData({ kind: "Fill", outIx: tx.output(target) }) },
    datum: "inline",
    label: orderLabel(order.utxo),
  });
}

/**
 * The continuation of `order` after `take` of its offer for `give` of its ask,
 * with no checks, labelled like the builder's own (so `swap` can replace it).
 */
export function orderNext(order: OrderUtxo, take: bigint, give: bigint): TxPart {
  const d = order.datum;
  const value: Record<string, bigint> = {};
  for (const a of order.utxo.output.amount) value[a.unit] = (value[a.unit] ?? 0n) + BigInt(a.quantity);
  value[assetUnit(d.offer)] = (value[assetUnit(d.offer)] ?? 0n) - take;
  value[assetUnit(d.ask)] = (value[assetUnit(d.ask)] ?? 0n) + give;
  for (const k of Object.keys(value)) if (value[k] === 0n) delete value[k];
  const prevInput = { txHash: order.utxo.input.txHash, outputIndex: order.utxo.input.outputIndex };
  return output({
    label: orderNextLabel(order.utxo),
    address: order.utxo.output.address,
    value,
    datum: { type: "inline", data: orderDatumToData({ ...d, prevInput }) },
  });
}
