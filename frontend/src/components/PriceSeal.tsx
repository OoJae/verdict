// The market page's price: the seal split along the mark's V at the implied
// YES price (brand/seam.ts: the wedge holds exactly that share of the disc),
// the YES wedge in verdigris and the NO piece in the text colour, with the
// two prices and their sum beside it. At the mark's own share (about 0.386)
// the seal is the mark. Without a price the disc is whole, in the hairline
// colour, with a dash and the reason in its title.

import { useId } from "react";
import { MARK_SEAM_WIDTH, MARK_VIEWBOX } from "../../brand/mark";
import { seamFor, seamPaths, seamPoints, type Point } from "../../brand/seam";
import type { AssetClass } from "../data/types";
import { COLLATERAL_DECIMALS, collateralSymbol } from "../lib/format";
import { NO_PRICE_TITLE } from "./SeamBar";

/** The seal's place on the mark's 64-unit square: the mark's own centre and radius. */
const C = 32;
const R = 28;
/** How far past the rim the seam's cut runs, as a share of an arm's length. */
const PAST_RIM = 1.15;

/** The YES and NO prices of one unit, and the unit, to the cent: YES rounded, NO the rest, so they add up to the unit. */
export function sealPrices(yes: number, unit: bigint): { yes: string; no: string; unit: string } {
  const whole = Number(unit) / 10 ** COLLATERAL_DECIMALS;
  const y = Math.round(Math.min(1, Math.max(0, yes)) * whole * 100) / 100;
  return { yes: y.toFixed(2), no: (whole - y).toFixed(2), unit: whole.toFixed(2) };
}

/** The seam's cut on the 64-unit square (y down): from past the left rim, to the apex, to past the right rim. */
function cutPath(p: number): string {
  const { apex, left, right } = seamPoints(seamFor(p));
  const at = (q: Point) => {
    const x = apex[0] + (q[0] - apex[0]) * PAST_RIM;
    const y = apex[1] + (q[1] - apex[1]) * PAST_RIM;
    return `${(C + x * R).toFixed(2)} ${(C - y * R).toFixed(2)}`;
  };
  return `M${at(left)}L${C} ${(C - apex[1] * R).toFixed(2)}L${at(right)}`;
}

export function PriceSeal({ yes, unit, collateral }: { yes: number | null; unit: bigint; collateral: AssetClass }) {
  const id = `price-seam-${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  if (yes === null) {
    return (
      <div className="price-seal price-none" title={NO_PRICE_TITLE}>
        <svg viewBox={MARK_VIEWBOX} width="88" height="88" aria-hidden="true" focusable="false">
          <circle className="price-whole" cx={C} cy={C} r={R} />
        </svg>
        <p className="price-readout mono muted">—</p>
      </div>
    );
  }
  const { yes: wedge, no: rest } = seamPaths(yes, C, C, R);
  const price = sealPrices(yes, unit);
  return (
    <div className="price-seal">
      <svg viewBox={MARK_VIEWBOX} width="88" height="88" aria-hidden="true" focusable="false">
        <defs>
          <mask id={id} maskUnits="userSpaceOnUse">
            <rect width="64" height="64" fill="#fff" />
            <path d={cutPath(yes)} fill="none" stroke="#000" strokeWidth={MARK_SEAM_WIDTH} strokeLinejoin="miter" strokeMiterlimit={8} />
          </mask>
        </defs>
        <g mask={`url(#${id})`}>
          <path className="price-no" d={rest} />
          <path className="price-yes" d={wedge} />
        </g>
      </svg>
      {/* Two ledger lines: the pair's prices, then their sum (the protocol's invariant). */}
      <p className="price-readout mono">
        <span className="price-line">
          <span className="price-side-yes">YES</span> {price.yes} <span aria-hidden="true">·</span> NO {price.no}
        </span>{" "}
        <span className="price-line">
          together {price.unit} {collateralSymbol(collateral)}
        </span>
      </p>
    </div>
  );
}
