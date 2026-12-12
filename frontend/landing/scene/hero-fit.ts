// Where the hero seal's outline falls in its stage, worked out without
// three.js: the page uses it to place the seal (the live one and its still
// poster alike) so the headline ends just short of the rim at every width,
// rather than by a fixed share of the stage. The projection is the stage's own
// (stage.ts: the camera on the z axis framing `frame` radii in the stage's
// height) and the pose is the hero's at rest; hero-fit.test.ts checks it
// against three.js.

import { seamFor, seamPoints } from "../../brand/seam";
import { heroState } from "./choreography";
import { BEVEL, FOV, RADIUS, THICKNESS } from "./geometry";

export type Pt = { x: number; y: number };

/**
 * The hero seal's outline at rest for price p: its convex hull, as points relative to the stage's
 * centre in units of half the stage's height, y down (CSS's direction).
 */
export function heroOutline(p: number): Pt[] {
  const pose = heroState(p, 0, 0);
  const t = Math.tan(((FOV / 2) * Math.PI) / 180);
  const dist = pose.frame / Math.sin(((FOV / 2) * Math.PI) / 180);
  const [cp, sp, cy, sy] = [Math.cos(pose.pitch), Math.sin(pose.pitch), Math.cos(pose.yaw), Math.sin(pose.yaw)];
  const { right } = seamPoints(seamFor(p));
  const wedgeFrom = Math.atan2(right[1], right[0]);
  const pts: Pt[] = [];
  const add = (x: number, y: number, z: number) => {
    // Euler YXZ: pitch about x, then yaw about y.
    const y1 = y * cp - z * sp;
    const z1 = y * sp + z * cp;
    const x2 = x * cy + z1 * sy;
    const z2 = -x * sy + z1 * cy;
    const depth = dist - z2;
    pts.push({ x: x2 / depth / t, y: -y1 / depth / t });
  };
  const h = THICKNESS / 2;
  for (let k = 0; k < 360; k++) {
    const a = (k / 360) * Math.PI * 2;
    // The wedge's arc is lifted out with the wedge.
    const inWedge = a > wedgeFrom && a < Math.PI - wedgeFrom;
    const lift = inWedge ? pose.open : 0;
    for (const [r, z] of [[RADIUS, h - BEVEL], [RADIUS, -(h - BEVEL)], [RADIUS - BEVEL, h], [RADIUS - BEVEL, -h]] as const) {
      add(r * Math.cos(a), r * Math.sin(a) + lift, z);
    }
  }
  return hull(pts);
}

/** Andrew's monotone chain. */
function hull(pts: Pt[]): Pt[] {
  const s = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o: Pt, a: Pt, b: Pt) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: Pt[] = [];
  for (const p of s) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Pt[] = [];
  for (const p of s.reverse()) {
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop();
    upper.push(p);
  }
  return [...lower.slice(0, -1), ...upper.slice(0, -1)];
}

/** The outline's left edge at height y (same units), or null where the outline does not reach. */
export function leftEdgeAt(outline: Pt[], y: number): number | null {
  let best: number | null = null;
  for (let i = 0; i < outline.length; i++) {
    const a = outline[i]!;
    const b = outline[(i + 1) % outline.length]!;
    if ((a.y - y) * (b.y - y) > 0 || a.y === b.y) continue;
    const x = a.x + ((y - a.y) / (b.y - a.y)) * (b.x - a.x);
    if (best === null || x < best) best = x;
  }
  return best;
}

export interface Rect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * How far right of its stage's centre (CSS px) the hero seal must sit so that every headline line
 * ends `gap` px short of the rim, at the heights the line's letters occupy. Clamped to a range
 * the stage can take; lines that pass above or below the seal set nothing.
 */
export function heroShift(stage: Rect, lines: Rect[], gap: number, p: number, outline = heroOutline(p)): number {
  const w = stage.right - stage.left;
  const half = (stage.bottom - stage.top) / 2;
  const cx = stage.left + w / 2;
  const cy = stage.top + half;
  let need = Number.NEGATIVE_INFINITY;
  for (const line of lines) {
    const hgt = line.bottom - line.top;
    for (const f of [0.25, 0.5, 0.75]) {
      const y = line.top + hgt * f;
      const edge = leftEdgeAt(outline, (y - cy) / half);
      if (edge === null) continue;
      need = Math.max(need, line.right + gap - (cx + edge * half));
    }
  }
  if (!Number.isFinite(need)) return 0;
  return Math.min(0.35 * w, Math.max(-0.1 * w, need));
}
