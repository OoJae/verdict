// Where to cut the seal. The YES piece is the part of the disc left of a
// vertical chord at x = c, and it must hold exactly a fraction p of the face's
// area, so the piece you see is the price you set. The area beyond a chord is
// a circular segment; its fraction falls monotonically as the chord moves
// right, so c is found by bisection.

/** Fraction of a unit disc's area lying at x > d, for d in [-1, 1]. */
export function segmentFraction(d: number): number {
  const x = Math.min(1, Math.max(-1, d));
  return (Math.acos(x) - x * Math.sqrt(1 - x * x)) / Math.PI;
}

/** Fraction of a unit disc's area lying at x < c: the YES piece's share for a chord at c. */
export const yesFraction = (c: number): number => 1 - segmentFraction(c);

/** The chord offset c (unit disc) whose YES piece holds fraction p of the area. */
export function chordFor(p: number, tolerance = 1e-12): number {
  if (!(p > 0)) return -1;
  if (p >= 1) return 1;
  let lo = -1;
  let hi = 1;
  // yesFraction rises from 0 at c = -1 to 1 at c = 1.
  while (hi - lo > tolerance) {
    const mid = (lo + hi) / 2;
    if (yesFraction(mid) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** The YES piece as a closed polygon (unit disc), for checking areas: the arc left of the chord, then the chord. */
export function yesPolygon(c: number, segments = 4096): [number, number][] {
  const a = Math.acos(Math.min(1, Math.max(-1, c)));
  const pts: [number, number][] = [];
  // From the chord's top end, counter-clockwise around the left, to its bottom end.
  for (let i = 0; i <= segments; i++) {
    const t = a + (i / segments) * (2 * Math.PI - 2 * a);
    pts.push([Math.cos(t), Math.sin(t)]);
  }
  return pts;
}

/** Shoelace area of a closed polygon. */
export function polygonArea(pts: [number, number][]): number {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i]!;
    const [x2, y2] = pts[(i + 1) % pts.length]!;
    s += x1 * y2 - x2 * y1;
  }
  return Math.abs(s) / 2;
}
