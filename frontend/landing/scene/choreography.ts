// What the seal is doing, as plain numbers: in the hero (the visitor's price,
// a slow sway) and at each point of the #settle scroll scene. Pure functions
// of time and scroll progress, so scrolling back plays everything in reverse
// and nothing depends on frame rate.

import { MARK_SHARE } from "../../brand/seam";
import { P_DEFAULT } from "../price";

export interface SealState {
  /** The YES piece's share of the face (the wedge inside the V); 1 is the whole seal. */
  pYes: number;
  /** The NO piece's own cut (it keeps its shape while it sinks). */
  pNo: number;
  /** How far the wedge is lifted out of the seal along the V's axis, in seal radii. */
  open: number;
  yaw: number;
  pitch: number;
  /** Vertical offset: the hero's bob. */
  lift: number;
  /** The strike's press, 0 to 1 (the seal scales by 1 - 0.04 x press). */
  press: number;
  /** Chapter 04: NO sinks, steps back behind YES and rolls a few degrees. */
  noSink: number;
  noBack: number;
  noRoll: number;
  noOpacity: number;
  /** How much of the challenge-window ring is drawn, 0 to 1. */
  ring: number;
  ringOpacity: number;
  /** The bond disc: 0 is above the stage, 1 is settled. */
  bond: number;
  bondOpacity: number;
  /** Opacity of the YES and NO price labels. */
  labels: number;
  /** How far out (seal radii) the price captions sit: outside the ring while it shows. */
  labelR: number;
  /** Opacity of the unit caption under the seal (chapter 01). */
  unit: number;
  /** 0 before the strike, 1 after: the caption reads the pair instead of the unit. */
  struck: number;
  /** 0 to 1 in chapter 04: the YES label reads its payout. */
  settled: number;
  voidNote: number;
  /** Extra key light at the strike. */
  flash: number;
  /** The radius the camera frames. */
  frame: number;
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
export const smooth = (x: number) => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};
const mixN = (a: number, b: number, t: number) => a + (b - a) * t;

/** A value eased between keyframes [progress, value], held flat outside the keyframes. */
export function track(keys: readonly (readonly [number, number])[], x: number): number {
  if (x <= keys[0]![0]) return keys[0]![1];
  for (let i = 1; i < keys.length; i++) {
    const [x1, v1] = keys[i]!;
    if (x <= x1) {
      const [x0, v0] = keys[i - 1]!;
      return x1 === x0 ? v1 : mixN(v0, v1, smooth((x - x0) / (x1 - x0)));
    }
  }
  return keys[keys.length - 1]![1];
}

/** The hero lifts the wedge this far out of the seal. */
export const OPEN = 0.2;
/** In #settle the wedge lifts a little less, so the pair sits well inside the ring. */
export const OPEN_SETTLE = 0.16;
/** The three-quarter view the hero holds. */
export const HERO_YAW = 0.5;
export const HERO_PITCH = -0.16;
/** ±8 degrees over about 9 s, and a 0.02 bob. */
export const SWAY = (8 * Math.PI) / 180;
export const SWAY_PERIOD = 9;

export const BOB = 0.02;

export const STRIKE_AT = 0.18;
/** Chapter 01 shows the mark itself: the wedge at the mark's own share. */
export const LOCK_SHARE = MARK_SHARE;

/** The hero: the wedge lifted at the visitor's price, swaying slowly. `sway` is 0 to 1 (0 holds still: the poster). */
export function heroState(p: number = P_DEFAULT, seconds = 0, sway = 1): SealState {
  const w = (2 * Math.PI * seconds) / SWAY_PERIOD;
  return {
    pYes: p,
    pNo: p,
    open: OPEN,
    yaw: HERO_YAW + SWAY * Math.sin(w) * sway,
    pitch: HERO_PITCH + 0.025 * Math.sin(w * 0.5) * sway,
    lift: BOB * Math.sin(w * 1.5) * sway,
    press: 0,
    noSink: 0,
    noBack: 0,
    noRoll: 0,
    noOpacity: 1,
    ring: 0,
    ringOpacity: 0,
    bond: 0,
    bondOpacity: 0,
    // The hero names no pieces: the readout under it does, and the wedge's verdigris is YES's colour.
    labels: 0,
    labelR: 1.22,
    unit: 0,
    struck: 0,
    settled: 0,
    voidNote: 0,
    flash: 0,
    frame: 1.24,
  };
}

/**
 * The #settle scene at scroll progress 0 to 1:
 * - 0 to 0.25, 01 Lock: the seal (the mark, closed) turns face-on and is struck (a 4% press and release at 0.18).
 * - 0.25 to 0.5, 02 Trade: the seam moves to 0.35 and the wedge lifts out; the price labels appear.
 * - 0.5 to 0.75, 03 Resolve: the ochre challenge-window ring draws around the pair, the captions stepping outside it; a bond disc settles beside it.
 * - 0.75 to 1, 04 Settle: NO sinks behind, YES grows back into the whole seal, the ring closes, the Void note appears; NO fades in the chapter's last 15%.
 */
export function settleState(progress: number): SealState {
  const x = clamp01(progress);
  const strike = Math.max(0, 1 - Math.abs(x - STRIKE_AT) / 0.012);
  // Each chapter moves in its opening third and then holds, so its midpoint shows its state.
  return {
    pYes: track([[0.26, LOCK_SHARE], [0.34, 0.35], [0.795, 0.35], [0.86, 1]], x),
    pNo: track([[0.26, LOCK_SHARE], [0.34, 0.35]], x),
    open: track([[STRIKE_AT, 0], [STRIKE_AT + 0.008, 0.012], [0.255, 0.012], [0.335, OPEN_SETTLE], [0.79, OPEN_SETTLE], [0.86, 0]], x),
    yaw: track([[0, HERO_YAW], [0.12, -0.08], [0.255, -0.08], [0.34, 0.4], [0.76, 0.34], [0.86, -0.06]], x),
    pitch: track([[0, HERO_PITCH], [0.12, -0.07], [0.255, -0.07], [0.34, -0.2], [0.76, -0.2], [0.86, -0.1]], x),
    lift: 0,
    press: smooth(strike),
    noSink: track([[0.755, 0], [0.84, 0.3]], x),
    noBack: track([[0.755, 0], [0.815, -0.5]], x),
    noRoll: track([[0.755, 0], [0.84, 0.1]], x),
    noOpacity: track([[0.9625, 1], [0.99, 0]], x),
    ring: track([[0.51, 0], [0.7, 0.8], [0.755, 0.8], [0.8, 1]], x),
    ringOpacity: track([[0.5, 0], [0.53, 1], [0.805, 1], [0.84, 0]], x),
    bond: track([[0.53, 0], [0.6, 1]], x),
    bondOpacity: track([[0.53, 0], [0.56, 1], [0.8, 1], [0.84, 0]], x),
    labels: track([[0.27, 0], [0.32, 1]], x),
    // The captions step out at the end of chapter 02, before the ring starts drawing from the top.
    labelR: track([[0.46, 1.22], [0.505, 1.43], [0.84, 1.43], [0.875, 1.1]], x),
    unit: track([[0.02, 0], [0.06, 1], [0.23, 1], [0.26, 0]], x),
    struck: x >= STRIKE_AT ? 1 : 0,
    settled: track([[0.835, 0], [0.855, 1]], x),
    voidNote: track([[0.845, 0], [0.87, 1]], x),
    flash: smooth(strike),
    frame: track([[0, 1.18], [0.255, 1.18], [0.335, 1.32], [0.46, 1.32], [0.52, 1.7], [0.8, 1.7], [0.875, 1.5]], x),
  };
}

/** Blend two states (the hero gliding into the settle stage). */
export function mixState(a: SealState, b: SealState, t: number): SealState {
  const k = clamp01(t);
  const out = {} as SealState;
  for (const key of Object.keys(a) as (keyof SealState)[]) out[key] = mixN(a[key], b[key], k);
  out.struck = k < 0.5 ? a.struck : b.struck;
  return out;
}

/** Which chapter (0 to 3) a progress value falls in. */
export const chapterAt = (progress: number): number => Math.min(3, Math.max(0, Math.floor(clamp01(progress) * 4)));
