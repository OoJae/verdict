// Mutations for must-reject pairs: take a well-formed action and swap or drop
// labelled parts. Shared by the TxEmulator suite and the devnet suite.
// Test-only (excluded from the library build).

import { mConStr0, mint, output, type PartEntry, type TxPart } from "@meshsdk/core";

import { poolDatumToData } from "./codec.js";
import type { Action, VerdictContext } from "./parts.js";
import { canonical, collateralUnit } from "./readers.js";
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
