// The seal's face as pixels: pure arithmetic, no DOM, so it runs in a worker
// (maps.worker.ts) while the page stays responsive. From the legend's alpha
// mask (drawn on the main thread, which has the font) it makes a height field
// (two ring grooves with flat floors, the legend incised between them, a faint
// cast texture and a gently domed field), and from that:
// - one normal map, shared by both pieces;
// - for the NO piece, raw bronze: a dark face albedo whose highlights carry
//   the colour, polished lands (the band and the border, roughness 0.18), a
//   satin field (0.45), and patina only on the floors of the recesses;
// - for the YES piece, patinated bronze: a verdigris crust over about four
//   fifths of the face, broken in small flecks, filling the recesses and rubbed
//   back to bronze on the lands; rougher and less metallic where it lies.
// The seam itself is not drawn: it is the cut between the two pieces.
//
// Layout: RGBA bytes, row 0 at the bottom (v = 0), the layout a DataTexture
// takes as is. Pixel (i, j) is x = (2(i + 0.5)/N - 1) FACE_R,
// y = (2(j + 0.5)/N - 1) FACE_R.

/** The flat face inside the bevel (1 - the seal's bevel). */
export const FACE_R = 0.97;
/** The legend's band and its two bounding grooves. */
export const RING_IN = 0.845;
export const RING_OUT = 0.958;
export const TEXT_IN = 0.862;
export const TEXT_OUT = 0.944;
/** Physical depth of a full recess, in seal radii (sets the normal map's slopes). */
const DEPTH = 0.022;
/** A ring groove: its half-width and the half-width of its flat floor. */
const GROOVE_W = 0.0078;
const GROOVE_FLOOR = 0.0034;

/** Colours (sRGB bytes). The face albedo is dark so the highlights carry the colour. */
const BRONZE: Rgb = [138, 106, 62];
/** Verdigris as it lies on a face: the brand's patina token, cooled. */
const PATINA: Rgb = [62, 140, 120];
/** Verdigris where the crust is thin and chalky. */
const CHALK: Rgb = [104, 156, 136];
/** Patina in a recess floor: deep and desaturated. */
const DEEP: Rgb = [46, 90, 76];
/** Earth mixed into the patina so it reads as mineral, not paint. */
const MUD: Rgb = [92, 84, 60];

type Rgb = [number, number, number];

export interface FaceMapData {
  n: number;
  normal: Uint8Array;
  yesColor: Uint8Array;
  yesOrm: Uint8Array;
  noColor: Uint8Array;
  noOrm: Uint8Array;
}

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** A small linear congruential generator, so the face is the same on every load. */
function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Value noise in [0, 1] on an n x n grid, from a cells x cells lattice, smoothly interpolated. */
function valueNoise(n: number, cells: number, seed: number): Float32Array {
  const rand = lcg(seed);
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
export function blur(src: Float32Array, n: number, r: number): Float32Array {
  if (r < 1) return src;
  const tmp = new Float32Array(n * n);
  const w = 2 * r + 1;
  const pass = (from: Float32Array, to: Float32Array, horizontal: boolean) => {
    for (let line = 0; line < n; line++) {
      let acc = 0;
      const at = (k: number) => {
        const q = k < 0 ? 0 : k > n - 1 ? n - 1 : k;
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

/** Isotropic noise: white noise blurred to features about 2r texels across, rescaled to 0..1 around 0.5. */
function grainNoise(n: number, r: number, seed: number): Float32Array {
  const rand = lcg(seed);
  const out = new Float32Array(n * n);
  for (let k = 0; k < out.length; k++) out[k] = rand();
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

/**
 * The face maps at n x n from the legend's alpha (n x n bytes, canvas order:
 * row 0 at the top). `progress` is told how far along it is, 0 to 1.
 */
export function computeFaceMaps(n: number, legendTopDown: Uint8Array | Uint8ClampedArray, progress?: (f: number) => void): FaceMapData {
  const N2 = n * n;
  const unit = (2 * FACE_R) / n;
  const xAt = (i: number) => ((2 * (i + 0.5)) / n - 1) * FACE_R;

  // The legend, flipped to rows from the bottom and softened by a texel so its walls slope.
  const text = new Float32Array(N2);
  for (let j = 0; j < n; j++) {
    const src = (n - 1 - j) * n;
    for (let i = 0; i < n; i++) text[j * n + i] = legendTopDown[src + i]! / 255;
  }
  blur(text, n, Math.max(1, Math.round(n / 2048)));

  // Recess depth (0 at the face, 1 at a full recess) and how much of it is floor (patina settles
  // there and only there, never on a wall).
  const recess = new Float32Array(N2);
  const floor = new Float32Array(N2);
  /** 1 on the polished lands: the band between the grooves and the border outside them. */
  const land = new Float32Array(N2);
  for (let j = 0; j < n; j++) {
    const y = xAt(j);
    for (let i = 0; i < n; i++) {
      const x = xAt(i);
      const r = Math.hypot(x, y);
      const k = j * n + i;
      let depth = 0;
      let fl = 0;
      for (const ring of [RING_IN, RING_OUT]) {
        const d = Math.abs(r - ring);
        if (d < GROOVE_W) {
          const g = d <= GROOVE_FLOOR ? 1 : 1 - smooth(GROOVE_FLOOR, GROOVE_W, d);
          depth = Math.max(depth, 0.7 * g);
          fl = Math.max(fl, d <= GROOVE_FLOOR ? 1 : smooth(GROOVE_W * 0.72, GROOVE_FLOOR, d));
        }
      }
      const t = Math.min(1, text[k]! * 1.25);
      depth = Math.max(depth, 0.8 * t);
      fl = Math.max(fl, smooth(0.72, 0.96, t));
      recess[k] = depth;
      floor[k] = fl;
      land[k] = smooth(RING_IN + GROOVE_W, RING_IN + GROOVE_W + 0.006, r) * (1 - t) + smooth(RING_OUT, RING_OUT + GROOVE_W + 0.004, r);
      land[k] = Math.min(1, land[k]!);
    }
  }
  progress?.(0.2);

  // Cast texture and colour variation.
  const fine = grainNoise(n, Math.max(1, Math.round(n / 1024)), 7);
  progress?.(0.35);
  const mid = grainNoise(n, Math.max(2, Math.round(n / 80)), 19);
  progress?.(0.5);
  const low = valueNoise(n, 9, 3);
  const blotch = valueNoise(n, 48, 41);
  // Where the YES piece's patina has crept: near the recesses, more.
  const near = blur(Float32Array.from(recess), n, Math.max(2, Math.round(n / 96)));
  progress?.(0.65);

  const height = new Float32Array(N2);
  for (let j = 0; j < n; j++) {
    const y = xAt(j);
    for (let i = 0; i < n; i++) {
      const x = xAt(i);
      const k = j * n + i;
      // A faint cast surface, and a field that domes gently towards the centre like a struck flan.
      height[k] = 1 - recess[k]! + (fine[k]! - 0.5) * 0.004 + (mid[k]! - 0.5) * 0.005 - 1.6 * (x * x + y * y);
    }
  }

  const normal = new Uint8Array(N2 * 4);
  const yesColor = new Uint8Array(N2 * 4);
  const yesOrm = new Uint8Array(N2 * 4);
  const noColor = new Uint8Array(N2 * 4);
  const noOrm = new Uint8Array(N2 * 4);
  const H = (i: number, j: number) => height[(j < 0 ? 0 : j > n - 1 ? n - 1 : j) * n + (i < 0 ? 0 : i > n - 1 ? n - 1 : i)]!;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const k = j * n + i;
      const o = k * 4;
      // Rows run upward here, so the face's +y slope is the row above minus the row below.
      const gx = ((H(i + 1, j) - H(i - 1, j)) * DEPTH) / (2 * unit);
      const gy = ((H(i, j + 1) - H(i, j - 1)) * DEPTH) / (2 * unit);
      const inv = 1 / Math.hypot(gx, gy, 1);
      normal[o] = (-gx * inv * 0.5 + 0.5) * 255;
      normal[o + 1] = (-gy * inv * 0.5 + 0.5) * 255;
      normal[o + 2] = (inv * 0.5 + 0.5) * 255;
      normal[o + 3] = 255;

      const rec = recess[k]!;
      const fl = floor[k]!;
      const ld = land[k]!;
      const tone = 0.9 + 0.12 * low[k]! + 0.04 * (mid[k]! - 0.5);
      const grain = 0.82 + 0.3 * fine[k]!;
      // Raw bronze: patina only on the recess floors, deep and desaturated.
      const noPatina = fl * (0.55 + 0.45 * mid[k]!);
      // Patinated bronze: a crust over about four fifths of the face, broken in small flecks,
      // filling every recess and rubbed back to the metal on the lands.
      const crust = smooth(0.22, 0.42, 0.45 * mid[k]! + 0.35 * blotch[k]! + 0.2 * fine[k]!);
      const rubbed = 0.75 * ld;
      const yesPatina = Math.min(1, Math.max(fl, 0.96 * crust * (1 - rubbed), smooth(0.04, 0.3, near[k]!) * 0.95 * (1 - 0.5 * rubbed)));
      const chalk = 0.55 * low[k]! * (1 - fl);
      const cavity = 1 - 0.18 * rec;
      for (let c = 0; c < 3; c++) {
        const metal = BRONZE[c]! * tone * (1 + 0.08 * ld);
        const deep = (DEEP[c]! * 0.85 + MUD[c]! * 0.15) * grain;
        noColor[o + c] = Math.min(255, (metal + (deep - metal) * noPatina) * cavity);
        // Chalky where it is thin, deeper in the recesses.
        const verd = (PATINA[c]! + (CHALK[c]! - PATINA[c]!) * chalk) * (1 - 0.45 * fl) + DEEP[c]! * 0.45 * fl;
        const mineral = (verd * 0.82 + MUD[c]! * 0.18) * grain;
        yesColor[o + c] = Math.min(255, (metal + (mineral - metal) * yesPatina) * cavity);
      }
      noColor[o + 3] = yesColor[o + 3] = 255;

      // Occlusion / roughness / metalness. Lands polished, the field satin, patina chalky.
      const ao = (1 - 0.5 * rec) * 255;
      const metalRough = 0.45 + 0.04 * (mid[k]! - 0.5) + (0.18 - 0.45) * ld;
      noOrm[o] = yesOrm[o] = ao;
      noOrm[o + 1] = Math.min(1, metalRough + (0.82 - metalRough) * noPatina) * 255;
      noOrm[o + 2] = (1 - 0.85 * noPatina) * 255;
      yesOrm[o + 1] = Math.min(1, metalRough + 0.06 + (0.78 - metalRough) * yesPatina) * 255;
      yesOrm[o + 2] = (1 - 0.9 * yesPatina) * 255;
      noOrm[o + 3] = yesOrm[o + 3] = 255;
    }
  }
  progress?.(1);
  return { n, normal, yesColor, yesOrm, noColor, noOrm };
}
