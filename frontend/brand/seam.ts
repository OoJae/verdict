// The seam: the mark's V split of the seal, sized to a price. The wedge (the
// YES piece) holds exactly `p` of the disc's area; the rest is the NO piece.
//
// Geometry on the unit disc, y up. The V's apex sits on the vertical axis at
// (0, apex); its two arms rise to the rim at `halfAngle` either side of the
// vertical. Near the mark's own price the seal is the mark: apex -20/28 and
// the arms through the rim points of MARK_WEDGE (mark.ts), which hold about
// 38.6% of the disc. A lower price raises the apex at the mark's angle; a
// higher one lowers it to APEX_LOW, then opens the arms, because a V of the
// mark's angle holds at most about half the disc.
//
// Used by the landing's 3D seal (an extrusion of these outlines) and by the
// app's price seal (an SVG of them), so both split the seal the same way.

/** The mark's half-angle: its arms run from (32, 52) to the rim at (13.26, 11.19) and (50.74, 11.19). */
export const MARK_HALF_ANGLE = Math.atan2(50.74 - 32, 52 - 11.19);
/** The mark's apex, in disc radii below the centre (y up). */
export const MARK_APEX = -20 / 28;
/** The lowest the apex goes before the arms open instead (kept off the rim). */
export const APEX_LOW = -0.92;
/** The prices a seam is drawn for; outside them a piece would be a sliver. */
export const SEAM_MIN = 0.03;
export const SEAM_MAX = 0.97;

export type Seam = { apex: number; halfAngle: number };
export type Point = readonly [number, number];

/** The share of the unit disc inside the V (|x| <= (y - apex) tan(halfAngle)), by Simpson's rule. */
export function wedgeArea(seam: Seam, steps = 512): number {
  const { apex, halfAngle } = seam;
  const t = Math.tan(halfAngle);
  const width = (y: number) => {
    const rim = Math.sqrt(Math.max(0, 1 - y * y));
    const v = y > apex ? (y - apex) * t : 0;
    return 2 * Math.min(rim, v);
  };
  const lo = Math.max(-1, apex);
  const n = steps % 2 === 0 ? steps : steps + 1;
  const h = (1 - lo) / n;
  let sum = width(lo) + width(1);
  for (let i = 1; i < n; i++) sum += width(lo + i * h) * (i % 2 === 1 ? 4 : 2);
  return (sum * h) / 3 / Math.PI;
}

/** The share of the disc the mark's own wedge holds (about 0.386): at this price the seal is the mark. */
export const MARK_SHARE = wedgeArea({ apex: MARK_APEX, halfAngle: MARK_HALF_ANGLE });

/** Bisection for a monotone f on [lo, hi]: the x where f(x) = target. */
function solve(f: (x: number) => number, target: number, lo: number, hi: number): number {
  const rising = f(hi) > f(lo);
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) < target === rising) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** The seam whose wedge holds `p` of the disc (clamped to SEAM_MIN..SEAM_MAX). */
export function seamFor(p: number): Seam {
  const q = Math.min(SEAM_MAX, Math.max(SEAM_MIN, Number.isFinite(p) ? p : 0.5));
  const atMark = (apex: number) => wedgeArea({ apex, halfAngle: MARK_HALF_ANGLE });
  if (q <= atMark(APEX_LOW)) {
    // The apex moves; the arms keep the mark's angle. A higher apex holds less.
    return { apex: solve(atMark, q, APEX_LOW, 0.999), halfAngle: MARK_HALF_ANGLE };
  }
  const opened = (halfAngle: number) => wedgeArea({ apex: APEX_LOW, halfAngle });
  return { apex: APEX_LOW, halfAngle: solve(opened, q, MARK_HALF_ANGLE, Math.PI / 2 - 1e-6) };
}

/** Where an arm leaves the disc: the apex plus t along the arm, with |point| = 1. */
function rimPoint(seam: Seam, side: -1 | 1): Point {
  const s = Math.sin(seam.halfAngle);
  const c = Math.cos(seam.halfAngle);
  const a = seam.apex;
  // (t·s·side)² + (a + t·c)² = 1  →  t² + 2ac·t + a² − 1 = 0
  const t = -a * c + Math.sqrt(a * a * c * c - a * a + 1);
  return [side * t * s, a + t * c];
}

/** The seam's three points on the unit disc (y up): the apex and where the left and right arms meet the rim. */
export function seamPoints(seam: Seam): { apex: Point; left: Point; right: Point } {
  return { apex: [0, seam.apex], left: rimPoint(seam, -1), right: rimPoint(seam, 1) };
}

/** A half-plane a·x + b·y + c >= 0 on the unit disc (y up). */
export type HalfPlane = readonly [a: number, b: number, c: number];

/**
 * The wedge as two half-planes, one per arm: a point is in the wedge (the YES
 * piece) when it is inside both, and in the NO piece otherwise. The normals
 * (a, b) are unit vectors pointing into the wedge, so a 3D extrusion can clip
 * by them directly.
 */
export function seamHalfPlanes(seam: Seam): { left: HalfPlane; right: HalfPlane } {
  const s = Math.sin(seam.halfAngle);
  const c = Math.cos(seam.halfAngle);
  return { left: [c, s, -seam.apex * s], right: [-c, s, -seam.apex * s] };
}

/** True when (x, y) lies inside the wedge's V (whether or not it is on the disc). */
export function inWedge(seam: Seam, x: number, y: number): boolean {
  const { left, right } = seamHalfPlanes(seam);
  return left[0] * x + left[1] * y + left[2] >= 0 && right[0] * x + right[1] * y + right[2] >= 0;
}

/** One arm as a ray from the apex: its unit direction and its length to the rim. */
export function seamArm(seam: Seam, side: -1 | 1): { origin: Point; dir: Point; length: number } {
  const dir: Point = [side * Math.sin(seam.halfAngle), Math.cos(seam.halfAngle)];
  const rim = seamPoints(seam)[side === 1 ? "right" : "left"];
  return { origin: [0, seam.apex], dir, length: Math.hypot(rim[0], rim[1] - seam.apex) };
}

const f = (n: number) => (Math.round(n * 100) / 100).toString();

/**
 * SVG paths (y down) of the two pieces of a seal of radius `r` centred on
 * (cx, cy) split at price `p`: `yes`, the wedge, and `no`, the rest.
 */
export function seamPaths(p: number, cx: number, cy: number, r: number): { yes: string; no: string; seam: Seam } {
  const seam = seamFor(p);
  const { apex, left, right } = seamPoints(seam);
  const X = (pt: Point) => f(cx + pt[0] * r);
  const Y = (pt: Point) => f(cy - pt[1] * r);
  // The wedge's arc runs over the top from left to right, through π − 2φ of
  // the rim (φ the right rim point's angle): the larger arc once the rim
  // points are below the centre's level.
  const topAngle = Math.PI - 2 * Math.atan2(right[1], right[0]);
  const wedgeLarge = topAngle > Math.PI ? 1 : 0;
  const R = f(r);
  const yes = `M${X(apex)} ${Y(apex)}L${X(left)} ${Y(left)}A${R} ${R} 0 ${wedgeLarge} 1 ${X(right)} ${Y(right)}Z`;
  const no = `M${X(apex)} ${Y(apex)}L${X(right)} ${Y(right)}A${R} ${R} 0 ${wedgeLarge ? 0 : 1} 1 ${X(left)} ${Y(left)}Z`;
  return { yes, no, seam };
}
