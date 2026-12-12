// The seal's face, drawn on canvases at load: a height field (the mark's V
// seam cut as a groove, two ring grooves, the legend incised around the rim,
// a faint cast texture), and from it the normal map, the colour map (patina
// settling in the recesses) and an occlusion/roughness/metalness map (raised
// areas polished, the mark's wedge brightest). Nothing is downloaded.
//
// Map space covers the face disc, radius FACE_R, centred: pixel (i, j) is
// x = (2(i + 0.5)/N - 1) FACE_R, y = (1 - 2(j + 0.5)/N) FACE_R, so canvas up
// is the face's +y (CanvasTexture flips rows into UV space).

import { MARK_OUTER, MARK_SEAM } from "../../brand/mark";

/** The flat face inside the bevel. */
export const FACE_R = 0.97;
/** The legend's band and its two bounding grooves. */
export const RING_IN = 0.845;
export const RING_OUT = 0.958;
const TEXT_IN = 0.862;
const TEXT_OUT = 0.944;
/** The mark's circle on the face. */
const EMBLEM_R = 0.8;
/** Physical depth of a full recess, in seal radii (sets the normal map's slopes). */
const DEPTH = 0.022;

const BRONZE: [number, number, number] = [169, 130, 78];
const PATINA: [number, number, number] = [62, 140, 120];
/** Earth the patina is mixed with, so it reads as mineral, not paint. */
const MUD: [number, number, number] = [92, 84, 60];

export interface FaceMaps {
  color: HTMLCanvasElement;
  normal: HTMLCanvasElement;
  /** R: ambient occlusion, G: roughness, B: metalness (three's packing). */
  orm: HTMLCanvasElement;
}

const nums = (d: string) => (d.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);

/** The V seam from brand/mark.ts, on the face: the apex and the unit direction of the left arm. */
export function seamGeometry() {
  // MARK_SEAM is "M x0 y0 L apexX apexY L x1 y1"; MARK_OUTER's arc gives the circle (radius 28 about 32,32).
  const [lx, ly, ax, ay] = nums(MARK_SEAM);
  const radius = nums(MARK_OUTER)[4]!;
  const s = EMBLEM_R / radius;
  const apex = { x: (ax! - 32) * s, y: -(ay! - 32) * s };
  const dx = (lx! - ax!) * s;
  const dy = -(ly! - ay!) * s;
  const len = Math.hypot(dx, dy);
  return { apex, dir: { x: dx / len, y: dy / len } };
}

/** 2D canvases here are written on the CPU and uploaded to WebGL once: keeping them CPU-backed
 * saves the GPU a readback at upload. */
export const CPU_2D: CanvasRenderingContext2DSettings = { willReadFrequently: true };

function makeCanvas(n: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = n;
  c.height = n;
  return c;
}

/** Value noise in [0, 1] on an n x n grid, from a cells x cells lattice, smoothly interpolated. */
function valueNoise(n: number, cells: number, seed: number): Float32Array {
  let s = seed >>> 0;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const lat = new Float32Array((cells + 1) * (cells + 1)).map(rand);
  const out = new Float32Array(n * n);
  for (let j = 0; j < n; j++) {
    const fy = (j / n) * cells;
    const y0 = Math.floor(fy);
    const ty = fy - y0;
    const sy = ty * ty * (3 - 2 * ty);
    for (let i = 0; i < n; i++) {
      const fx = (i / n) * cells;
      const x0 = Math.floor(fx);
      const tx = fx - x0;
      const sx = tx * tx * (3 - 2 * tx);
      const a = lat[y0 * (cells + 1) + x0]!;
      const b = lat[y0 * (cells + 1) + x0 + 1]!;
      const c = lat[(y0 + 1) * (cells + 1) + x0]!;
      const d = lat[(y0 + 1) * (cells + 1) + x0 + 1]!;
      out[j * n + i] = a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
    }
  }
  return out;
}

/** Two passes of a separable box blur (close to a Gaussian), in place. */
function blur(src: Float32Array, n: number, r: number): Float32Array {
  if (r < 1) return src;
  const tmp = new Float32Array(n * n);
  const pass = (from: Float32Array, to: Float32Array, horizontal: boolean) => {
    const w = 2 * r + 1;
    for (let line = 0; line < n; line++) {
      let acc = 0;
      const at = (k: number) => {
        const q = Math.min(n - 1, Math.max(0, k));
        return horizontal ? from[line * n + q]! : from[q * n + line]!;
      };
      for (let k = -r; k <= r; k++) acc += at(k);
      for (let k = 0; k < n; k++) {
        if (horizontal) to[line * n + k] = acc / w;
        else to[k * n + line] = acc / w;
        acc += at(k + r + 1) - at(k - r);
      }
    }
  };
  for (let i = 0; i < 2; i++) {
    pass(src, tmp, true);
    pass(tmp, src, false);
  }
  return src;
}

/**
 * Isotropic noise: white noise blurred to features about 2r texels across, rescaled to 0..1
 * around 0.5. It has no lattice, so no grid shows up in the normal map when the face is seen
 * square-on (lattice noise flattens along its cell edges).
 */
function grainNoise(n: number, r: number, seed: number): Float32Array {
  let s = seed >>> 0;
  const out = new Float32Array(n * n);
  for (let k = 0; k < out.length; k++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    out[k] = s / 4294967296;
  }
  blur(out, n, r);
  let mean = 0;
  for (let k = 0; k < out.length; k++) mean += out[k]!;
  mean /= out.length;
  let v = 0;
  for (let k = 0; k < out.length; k++) v += (out[k]! - mean) ** 2;
  const sd = Math.sqrt(v / out.length) || 1;
  for (let k = 0; k < out.length; k++) out[k] = Math.min(1, Math.max(0, 0.5 + (out[k]! - mean) / (6 * sd)));
  return out;
}

/** The legend incised around the band, as an alpha mask (1 where a glyph is). */
function legendMask(n: number, legend: string): Float32Array {
  const canvas = makeCanvas(n);
  const ctx = canvas.getContext("2d", CPU_2D)!;
  const px = n / (2 * FACE_R);
  const cap = (TEXT_OUT - TEXT_IN) * 0.74;
  // IBM Plex Mono's cap height is about 0.698 em.
  const size = (cap / 0.698) * px;
  ctx.font = `500 ${size}px "IBM Plex Mono", ui-monospace, monospace`;
  ctx.fillStyle = "#fff";
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  const baseline = (TEXT_IN + (TEXT_OUT - TEXT_IN - cap) / 2) * px;
  const chars = [...legend];
  const widths = chars.map((ch) => ctx.measureText(ch).width);
  const total = widths.reduce((a, b) => a + b, 0);
  // Spread the legend evenly once around the whole ring.
  const circumference = 2 * Math.PI * baseline;
  const gap = Math.max(0, (circumference - total) / chars.length);
  ctx.translate(n / 2, n / 2);
  let along = 0;
  chars.forEach((ch, k) => {
    const w = widths[k]!;
    const theta = (along + w / 2) / baseline;
    ctx.save();
    ctx.rotate(theta);
    ctx.fillText(ch, 0, -baseline);
    ctx.restore();
    along += w + gap;
  });
  const data = ctx.getImageData(0, 0, n, n).data;
  const out = new Float32Array(n * n);
  for (let k = 0; k < n * n; k++) out[k] = data[k * 4 + 3]! / 255;
  return out;
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/** Draw the face maps at n x n pixels. Yields between steps so the page stays responsive. */
export async function drawFaceMaps(n: number, legend: string): Promise<FaceMaps> {
  const N2 = n * n;
  const unit = (2 * FACE_R) / n;
  const { apex, dir } = seamGeometry();
  const halfWidth = 0.041;
  // The arms run from the apex to the inner ring groove.
  const b = apex.x * dir.x + apex.y * dir.y;
  const armLen = -b + Math.sqrt(b * b - (apex.x * apex.x + apex.y * apex.y - RING_IN * RING_IN));

  const recess = new Float32Array(N2);
  const wedge = new Float32Array(N2);
  for (let j = 0; j < n; j++) {
    const y = (1 - (2 * (j + 0.5)) / n) * FACE_R;
    for (let i = 0; i < n; i++) {
      const x = ((2 * (i + 0.5)) / n - 1) * FACE_R;
      const r = Math.hypot(x, y);
      let depth = 0;
      // The V seam, folded onto its left arm (the mark is symmetric). Each arm owns its side of the
      // apex's vertical, which gives the mark's mitred point below the apex.
      const px = -Math.abs(x) - apex.x;
      const py = y - apex.y;
      const t = px * dir.x + py * dir.y;
      const across = px * dir.y - py * dir.x;
      if (t <= armLen && r <= RING_IN + halfWidth) {
        const dist = Math.abs(across);
        if (dist < halfWidth) depth = Math.max(depth, Math.pow(1 - dist / halfWidth, 1.1));
      }
      // Two ring grooves bounding the legend.
      for (const ring of [RING_IN, RING_OUT]) {
        const d = Math.abs(r - ring);
        if (d < 0.0065) depth = Math.max(depth, 0.6 * (1 - d / 0.0065));
      }
      recess[j * n + i] = depth;
      // The mark's wedge: inside the V (beyond the groove) and inside the inner ring.
      if (r < RING_IN - 0.012 && across > halfWidth) wedge[j * n + i] = 1;
    }
  }
  await tick();

  const text = blur(legendMask(n, legend), n, Math.max(1, Math.round(n / 2048)));
  for (let k = 0; k < N2; k++) recess[k] = Math.max(recess[k]!, 0.8 * Math.min(1, text[k]! * 1.25));
  blur(wedge, n, Math.max(1, Math.round(n / 512)));
  await tick();

  // Cast texture and colour variation.
  const fine = grainNoise(n, Math.max(1, Math.round(n / 1024)), 7);
  await tick();
  const mid = grainNoise(n, Math.max(2, Math.round(n / 80)), 19);
  await tick();
  const low = valueNoise(n, 9, 3);
  const spread = blur(Float32Array.from(recess), n, Math.max(2, Math.round(n / 160)));
  await tick();

  const height = new Float32Array(N2);
  // A faint cast surface, and a field that domes gently towards the centre like a struck flan.
  for (let j = 0; j < n; j++) {
    const y = (1 - (2 * (j + 0.5)) / n) * FACE_R;
    for (let i = 0; i < n; i++) {
      const x = ((2 * (i + 0.5)) / n - 1) * FACE_R;
      const k = j * n + i;
      height[k] = 1 - recess[k]! + (fine[k]! - 0.5) * 0.005 + (mid[k]! - 0.5) * 0.006 - 1.6 * (x * x + y * y);
    }
  }

  const normal = makeCanvas(n);
  const color = makeCanvas(n);
  const orm = makeCanvas(n);
  const nImg = normal.getContext("2d", CPU_2D)!.createImageData(n, n);
  const cImg = color.getContext("2d", CPU_2D)!.createImageData(n, n);
  const oImg = orm.getContext("2d", CPU_2D)!.createImageData(n, n);
  const H = (i: number, j: number) => height[Math.min(n - 1, Math.max(0, j)) * n + Math.min(n - 1, Math.max(0, i))]!;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const k = j * n + i;
      const o = k * 4;
      // Normals: rows run downward, so the face's +y slope is the row above minus the row below.
      const gx = ((H(i + 1, j) - H(i - 1, j)) * DEPTH) / (2 * unit);
      const gy = ((H(i, j - 1) - H(i, j + 1)) * DEPTH) / (2 * unit);
      const inv = 1 / Math.hypot(gx, gy, 1);
      nImg.data[o] = (-gx * inv * 0.5 + 0.5) * 255;
      nImg.data[o + 1] = (-gy * inv * 0.5 + 0.5) * 255;
      nImg.data[o + 2] = (inv * 0.5 + 0.5) * 255;
      nImg.data[o + 3] = 255;

      const rec = recess[k]!;
      // Verdigris settles in the recesses and creeps a little past their edges, unevenly.
      const blotch = 0.45 + 0.55 * mid[k]!;
      const patina = Math.min(1, (Math.max(0, (spread[k]! - 0.03) / 0.32) * (0.5 + 0.5 * low[k]!) + rec * 0.5) * blotch);
      const tone = 0.8 + 0.18 * low[k]! + 0.05 * (mid[k]! - 0.5);
      const cavity = 1 - 0.45 * rec;
      for (let c = 0; c < 3; c++) {
        const metal = BRONZE[c]! * tone;
        // Chalky where it is thin, darker where it is deep.
        const mineral = (PATINA[c]! * 0.8 + MUD[c]! * 0.2) * (0.78 + 0.32 * fine[k]!);
        cImg.data[o + c] = Math.min(255, (metal + (mineral - metal) * patina * 0.88) * cavity);
      }
      cImg.data[o + 3] = 255;

      const polish = wedge[k]!;
      const rough = 0.38 + 0.06 * (mid[k]! - 0.5) - 0.16 * polish;
      oImg.data[o] = (1 - 0.55 * rec) * 255;
      oImg.data[o + 1] = Math.min(1, rough + (0.86 - rough) * patina) * 255;
      oImg.data[o + 2] = (1 - 0.82 * patina) * 255;
      oImg.data[o + 3] = 255;
    }
  }
  normal.getContext("2d", CPU_2D)!.putImageData(nImg, 0, 0);
  color.getContext("2d", CPU_2D)!.putImageData(cImg, 0, 0);
  orm.getContext("2d", CPU_2D)!.putImageData(oImg, 0, 0);
  return { color, normal, orm };
}
