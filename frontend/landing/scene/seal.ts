// The bronze seal: a disc (radius 1, thickness 0.28, bevel 0.03) split along
// the mark's V (brand/seam.ts) into the YES piece, the wedge inside the V,
// and the NO piece, the rest. The wedge holds exactly the price's share of the
// face. Each piece is the whole disc clipped by the V's two arm planes (YES
// keeps what is inside both, NO what is outside either), closed by flat cut
// faces whose outlines are the disc's exact sections along the arms. So the
// pieces are seamless when they touch, and moving the seam costs four small
// polygons and two planes, never a geometry rebuild.
//
// YES is patinated verdigris bronze; NO is raw polished bronze; the cut faces
// are freshly cut bright metal. Opening lifts the wedge out of the seal.

import {
  BufferGeometry,
  CircleGeometry,
  Color,
  DataTexture,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  LatheGeometry,
  LinearFilter,
  LinearMipmapLinearFilter,
  Mesh,
  MeshPhysicalMaterial,
  Plane,
  RepeatWrapping,
  RGBAFormat,
  SRGBColorSpace,
  Uint16BufferAttribute,
  UnsignedByteType,
  Vector2,
  Vector3,
  type Texture,
} from "three";
import { SEAM_MAX, seamArm, seamFor, seamHalfPlanes, type Seam } from "../../brand/seam";
import type { SealState } from "./choreography";
import { FACE_R, type FaceMapData } from "./maps";

import { BEVEL, RADIUS, THICKNESS } from "./geometry";

export { BEVEL, RADIUS, THICKNESS } from "./geometry";
const SEGMENTS = 192;
const BEVEL_STEPS = 6;
/** The challenge-window ring: a thin ochre torus around the pair. */
export const RING_R = 1.34;
const RING_TUBE = 0.008;
const RING_SEGMENTS = 256;
const RING_SIDES = 8;
export const BOND_AT = new Vector3(1.22, -1.16, 0.06);
export const BOND_SCALE = 0.19;

const COLORS = {
  /** Raw polished bronze (the NO piece's edge). */
  bronze: 0xa9824e,
  bronzeBack: 0x7a5c36,
  /** Patinated bronze (the YES piece's edge and back): verdigris over bronze. */
  patina: 0x5f7f68,
  patinaBack: 0x4b6656,
  /** A fresh cut: bright metal. */
  cut: 0xd6ac76,
  ochre: 0xd9a441,
};

/** The edge profile (radius, height) from the back face's edge round to the front face's edge. */
export function edgeProfile(): [number, number][] {
  const pts: [number, number][] = [];
  const inner = RADIUS - BEVEL;
  const h = THICKNESS / 2;
  for (let k = 0; k <= BEVEL_STEPS; k++) {
    const a = -Math.PI / 2 + (k / BEVEL_STEPS) * (Math.PI / 2);
    pts.push([inner + BEVEL * Math.cos(a), -h + BEVEL + BEVEL * Math.sin(a)]);
  }
  for (let k = 0; k <= BEVEL_STEPS; k++) {
    const a = (k / BEVEL_STEPS) * (Math.PI / 2);
    pts.push([inner + BEVEL * Math.cos(a), h - BEVEL + BEVEL * Math.sin(a)]);
  }
  return pts;
}

/** The front half of the profile as (radius, height), radius rising from the face's edge to the rim. */
const TOP = edgeProfile()
  .filter(([, z]) => z >= THICKNESS / 2 - BEVEL - 1e-9)
  .sort((a, b) => a[0] - b[0]);

/** Half the disc's thickness at radius r (the lathe's polyline, so cut faces meet it exactly). */
export function halfThickness(r: number): number {
  if (r <= TOP[0]![0]) return TOP[0]![1];
  for (let k = 1; k < TOP.length; k++) {
    const [r1, z1] = TOP[k]!;
    if (r <= r1) {
      const [r0, z0] = TOP[k - 1]!;
      return z0 + ((r - r0) / (r1 - r0)) * (z1 - z0);
    }
  }
  return TOP[TOP.length - 1]![1];
}

/**
 * The seam for a share p of the face. Past the most the seam draws, the V keeps
 * opening and sinking until the wedge is the whole disc, so YES can grow back
 * whole without a jump. Null is the whole seal (no cut).
 */
export function seamAt(p: number): Seam | null {
  if (!(p < 0.999)) return null;
  if (p <= SEAM_MAX) return seamFor(p);
  const end = seamFor(SEAM_MAX);
  const t = (p - SEAM_MAX) / (0.999 - SEAM_MAX);
  return { apex: end.apex + (-0.995 - end.apex) * t, halfAngle: end.halfAngle + (Math.PI / 2 - 1e-3 - end.halfAngle) * t };
}

/**
 * The disc's section along one arm, from the apex to the rim, as (s, z): s
 * along the arm, z through the thickness. Across the top, then back along the
 * bottom. Every radius where the profile bends is a vertex, so the face meets
 * the lathe exactly.
 */
export function armSection(seam: Seam, side: -1 | 1): { origin: readonly [number, number]; dir: readonly [number, number]; poly: [number, number][] } {
  const arm = seamArm(seam, side);
  const [ox, oy] = arm.origin;
  const [dx, dy] = arm.dir;
  const od = ox * dx + oy * dy;
  const oo = ox * ox + oy * oy;
  const L = arm.length;
  const at = new Set<number>([0, L]);
  for (const [r] of TOP) {
    // |o + s d| = r: s² + 2(o·d)s + |o|² - r² = 0.
    const disc = od * od - oo + r * r;
    if (disc < 0) continue;
    for (const s of [-od - Math.sqrt(disc), -od + Math.sqrt(disc)]) if (s > 1e-6 && s < L - 1e-6) at.add(s);
  }
  const top = [...at].sort((a, b) => a - b).map((s) => [s, halfThickness(Math.hypot(ox + s * dx, oy + s * dy))] as [number, number]);
  const bottom = top.map(([s, z]) => [s, -z] as [number, number]).reverse();
  return { origin: arm.origin, dir: arm.dir, poly: [...top, ...bottom] };
}

/** Room for a cut face's fan. */
const CUT_MAX_TRIS = 48;

function cutGeometry(): BufferGeometry {
  const geom = new BufferGeometry();
  geom.setAttribute("position", new Float32BufferAttribute(new Float32Array(CUT_MAX_TRIS * 9), 3));
  geom.setAttribute("normal", new Float32BufferAttribute(new Float32Array(CUT_MAX_TRIS * 9), 3));
  geom.setAttribute("uv", new Float32BufferAttribute(new Float32Array(CUT_MAX_TRIS * 6), 2));
  return geom;
}

/** Rewrite a cut face in place: the section along one arm, facing `normal` (x, y). */
function setCut(geom: BufferGeometry, seam: Seam, side: -1 | 1, normal: readonly [number, number]): boolean {
  const { origin, dir, poly } = armSection(seam, side);
  if (poly.length < 3) return false;
  const P = (s: number, z: number): [number, number, number] => [origin[0] + s * dir[0], origin[1] + s * dir[1], z];
  const cs = poly.reduce((a, p) => a + p[0], 0) / poly.length;
  const centre = P(cs, 0);
  const pos = geom.getAttribute("position") as Float32BufferAttribute;
  const nor = geom.getAttribute("normal") as Float32BufferAttribute;
  const uv = geom.getAttribute("uv") as Float32BufferAttribute;
  const pa = pos.array as Float32Array;
  const na = nor.array as Float32Array;
  const ua = uv.array as Float32Array;
  // Wind each triangle so it faces `normal`: (b - a) × (c - a) must point the same way.
  const cross = (a: number[], b: number[], c: number[]) => {
    const u = [b[0]! - a[0]!, b[1]! - a[1]!, b[2]! - a[2]!];
    const v = [c[0]! - a[0]!, c[1]! - a[1]!, c[2]! - a[2]!];
    return [u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!];
  };
  const tris = Math.min(CUT_MAX_TRIS, poly.length);
  const V = (z: number) => z / THICKNESS + 0.5;
  for (let k = 0; k < tris; k++) {
    let p = poly[k]!;
    let q = poly[(k + 1) % poly.length]!;
    let a = P(p[0], p[1]);
    let b = P(q[0], q[1]);
    const c = cross(centre, a, b);
    if (c[0]! * normal[0] + c[1]! * normal[1] < 0) {
      [a, b] = [b, a];
      [p, q] = [q, p];
    }
    pa.set([...centre, ...a, ...b], k * 9);
    for (let v = 0; v < 3; v++) na.set([normal[0], normal[1], 0], k * 9 + v * 3);
    ua.set([cs * 3, 0.5, p[0] * 3, V(p[1]), q[0] * 3, V(q[1])], k * 6);
  }
  pos.needsUpdate = nor.needsUpdate = uv.needsUpdate = true;
  geom.setDrawRange(0, tris * 3);
  geom.computeBoundingSphere();
  return true;
}

/** A normal map of fine file marks along the cut, so the fresh face reads as worked metal. */
function striations(): DataTexture {
  const w = 4;
  const h = 256;
  const data = new Uint8Array(w * h * 4);
  let seed = 11;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const height = Array.from({ length: h }, () => rand());
  for (let pass = 0; pass < 2; pass++) for (let j = 1; j < h - 1; j++) height[j] = (height[j - 1]! + height[j]! * 2 + height[j + 1]!) / 4;
  for (let j = 0; j < h; j++) {
    const slope = (height[(j + 1) % h]! - height[(j + h - 1) % h]!) * 4;
    const inv = 1 / Math.hypot(slope, 1);
    for (let i = 0; i < w; i++) data.set([128, (slope * inv * 0.5 + 0.5) * 255, (inv * 0.5 + 0.5) * 255, 255], (j * w + i) * 4);
  }
  const t = new DataTexture(data, w, h, RGBAFormat, UnsignedByteType);
  t.wrapS = t.wrapT = RepeatWrapping;
  t.magFilter = LinearFilter;
  t.minFilter = LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}

/** The challenge-window ring: a thin tube around a circle, its triangles in order round the circle from the top, clockwise, so a draw range draws an arc. */
function ringGeometry(): BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i <= RING_SEGMENTS; i++) {
    const th = Math.PI / 2 - (i / RING_SEGMENTS) * Math.PI * 2;
    for (let j = 0; j <= RING_SIDES; j++) {
      const ph = (j / RING_SIDES) * Math.PI * 2;
      const nx = Math.cos(th) * Math.cos(ph);
      const ny = Math.sin(th) * Math.cos(ph);
      const nz = Math.sin(ph);
      pos.push(Math.cos(th) * RING_R + nx * RING_TUBE, Math.sin(th) * RING_R + ny * RING_TUBE, nz * RING_TUBE);
      nor.push(nx, ny, nz);
    }
  }
  const row = RING_SIDES + 1;
  for (let i = 0; i < RING_SEGMENTS; i++) {
    for (let j = 0; j < RING_SIDES; j++) {
      const a = i * row + j;
      const b = (i + 1) * row + j;
      idx.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute("position", new Float32BufferAttribute(pos, 3));
  g.setAttribute("normal", new Float32BufferAttribute(nor, 3));
  g.setIndex(new Uint16BufferAttribute(idx, 1));
  return g;
}

/** A face map as a texture, uploaded as is (rows from the bottom). */
function mapTexture(data: Uint8Array, n: number, anisotropy: number, srgb = false): DataTexture {
  const t = new DataTexture(data, n, n, RGBAFormat, UnsignedByteType);
  if (srgb) t.colorSpace = SRGBColorSpace;
  t.magFilter = LinearFilter;
  t.minFilter = LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = anisotropy;
  t.needsUpdate = true;
  return t;
}

interface Piece {
  group: Group;
  materials: MeshPhysicalMaterial[];
  /** The cut faces along the left and right arms. */
  cuts: [Mesh, Mesh];
  local: [Plane, Plane];
  world: [Plane, Plane];
  yes: boolean;
  p: number;
  hasCut: boolean;
}

export class Seal {
  readonly root = new Group();
  private readonly turn = new Group();
  private readonly yes: Piece;
  private readonly no: Piece;
  private readonly ring: Mesh<BufferGeometry, MeshPhysicalMaterial>;
  private readonly bond: Group;
  private readonly bondMats: MeshPhysicalMaterial[];
  readonly textures: Texture[] = [];
  private readonly geometries: BufferGeometry[] = [];

  constructor(maps: FaceMapData, anisotropy: number) {
    const keep = <T extends Texture>(t: T) => (this.textures.push(t), t);
    const normal = keep(mapTexture(maps.normal, maps.n, anisotropy));
    const filed = keep(striations());

    const face = new CircleGeometry(FACE_R, SEGMENTS).translate(0, 0, THICKNESS / 2);
    const back = new CircleGeometry(FACE_R, SEGMENTS).rotateY(Math.PI).translate(0, 0, -THICKNESS / 2);
    const rim = new LatheGeometry(edgeProfile().map(([r, z]) => new Vector2(r, z)), SEGMENTS).rotateX(Math.PI / 2);
    this.geometries.push(face, back, rim);

    const faceMaterial = (color: Uint8Array, orm: Uint8Array) => {
      const ormTex = keep(mapTexture(orm, maps.n, anisotropy));
      return new MeshPhysicalMaterial({
        map: keep(mapTexture(color, maps.n, anisotropy, true)),
        normalMap: normal,
        aoMap: ormTex,
        roughnessMap: ormTex,
        metalnessMap: ormTex,
        roughness: 1,
        metalness: 1,
      });
    };
    const cutMaterial = () =>
      new MeshPhysicalMaterial({ color: COLORS.cut, metalness: 1, roughness: 0.2, normalMap: filed, normalScale: new Vector2(1.8, 1.8) });

    const makePiece = (yes: boolean): Piece => {
      const group = new Group();
      const mats = [
        yes ? faceMaterial(maps.yesColor, maps.yesOrm) : faceMaterial(maps.noColor, maps.noOrm),
        yes
          ? new MeshPhysicalMaterial({ color: COLORS.patinaBack, metalness: 0.5, roughness: 0.62 })
          : new MeshPhysicalMaterial({ color: COLORS.bronzeBack, metalness: 1, roughness: 0.5 }),
        yes
          ? new MeshPhysicalMaterial({ color: COLORS.patina, metalness: 0.55, roughness: 0.5 })
          : new MeshPhysicalMaterial({ color: COLORS.bronze, metalness: 1, roughness: 0.2 }),
      ];
      const cutMats = [cutMaterial(), cutMaterial()];
      const local: [Plane, Plane] = [new Plane(new Vector3(0, 1, 0), 100), new Plane(new Vector3(0, 1, 0), 100)];
      const world: [Plane, Plane] = [new Plane(), new Plane()];
      for (const m of mats) {
        m.clippingPlanes = world;
        // YES keeps what is inside both arm planes; NO (planes reversed) what is outside either.
        m.clipIntersection = !yes;
      }
      for (const m of [...mats, ...cutMats]) {
        // NO fades at the very end of chapter 04: always transparent, so the fade never swaps
        // shaders mid-scroll. It writes depth and draws its face first (render order below), so
        // even half-faded its back never shows through its front. (The cut faces lie on the
        // planes and are exactly the section, so they are never clipped.)
        m.transparent = !yes;
      }
      const meshes = [new Mesh(face, mats[0]), new Mesh(back, mats[1]), new Mesh(rim, mats[2])];
      const cuts: [Mesh, Mesh] = [new Mesh(cutGeometry(), cutMats[0]), new Mesh(cutGeometry(), cutMats[1])];
      if (!yes) [meshes[0]!, meshes[2]!, ...cuts, meshes[1]!].forEach((m, i) => (m.renderOrder = 10 + i));
      group.add(...meshes, ...cuts);
      this.geometries.push(cuts[0].geometry, cuts[1].geometry);
      return { group, materials: [...mats, ...cutMats], cuts, local, world, yes, p: Number.NaN, hasCut: false };
    };
    this.yes = makePiece(true);
    this.no = makePiece(false);

    const ringGeom = ringGeometry();
    this.ring = new Mesh(
      ringGeom,
      new MeshPhysicalMaterial({
        color: COLORS.ochre,
        metalness: 1,
        roughness: 0.32,
        emissive: new Color(COLORS.ochre).multiplyScalar(0.12),
        transparent: true,
        depthWrite: false,
        side: DoubleSide,
      }),
    );
    this.geometries.push(ringGeom);

    // The bond: a small token cut from the same die, raw bronze, settling beside the pair.
    const noMats = this.no.materials;
    this.bondMats = [noMats[0]!, noMats[1]!, noMats[2]!].map((m) => {
      const k = m.clone();
      k.clippingPlanes = null;
      k.transparent = true;
      return k;
    });
    this.bond = new Group();
    this.bond.add(new Mesh(face, this.bondMats[0]), new Mesh(back, this.bondMats[1]), new Mesh(rim, this.bondMats[2]));
    this.bond.scale.setScalar(BOND_SCALE);

    this.turn.add(this.yes.group, this.no.group, this.ring, this.bond);
    this.root.add(this.turn);
  }

  /** Pose the seal for one draw. Call before rendering; it updates matrices and clipping planes. */
  apply(s: SealState): void {
    this.turn.rotation.set(s.pitch, s.yaw, 0, "YXZ");
    this.turn.position.set(0, s.lift, 0);
    this.turn.scale.setScalar(1 - 0.04 * s.press);

    this.setSeam(this.yes, s.pYes);
    this.setSeam(this.no, s.pNo);
    // Closed, the cut faces are inside the disc; hiding them keeps the join invisible.
    const closed = s.open < 0.002 && s.noSink < 0.001 && s.noBack > -0.001;
    for (const p of [this.yes, this.no]) for (const c of p.cuts) c.visible = p.hasCut && !closed;
    // Opening lifts the wedge out along the V's axis; NO sinks, rolls and steps back in chapter 04.
    this.yes.group.position.set(0, s.open, 0);
    this.no.group.position.set(0, -s.noSink, s.noBack);
    this.no.group.rotation.set(0, 0, -s.noRoll);
    this.no.group.visible = s.noOpacity > 0.002 && s.pNo < 0.999;
    for (const m of this.no.materials) m.opacity = s.noOpacity;

    const segs = Math.round(RING_SEGMENTS * Math.min(1, Math.max(0, s.ring)));
    this.ring.geometry.setDrawRange(0, segs * RING_SIDES * 6);
    this.ring.material.opacity = s.ringOpacity;
    this.ring.visible = segs > 0 && s.ringOpacity > 0.002;

    const drop = 1 - s.bond;
    this.bond.position.set(BOND_AT.x, BOND_AT.y + 1.1 * drop * drop, BOND_AT.z);
    this.bond.rotation.set(0.5 * drop, -0.35 * drop, 0);
    for (const m of this.bondMats) m.opacity = s.bondOpacity;
    this.bond.visible = s.bondOpacity > 0.002;

    this.root.updateMatrixWorld(true);
    for (const p of [this.yes, this.no]) for (let i = 0; i < 2; i++) p.world[i]!.copy(p.local[i]!).applyMatrix4(p.group.matrixWorld);
  }

  /** Move a piece's seam to share p: its two planes and its two cut faces. */
  private setSeam(piece: Piece, p: number) {
    if (p === piece.p) return;
    piece.p = p;
    const seam = seamAt(p);
    if (!seam) {
      // Whole: planes far outside, so nothing is clipped, and no cut faces.
      for (const pl of piece.local) pl.set(new Vector3(0, piece.yes ? 1 : -1, 0), piece.yes ? 100 : -100);
      piece.hasCut = false;
      return;
    }
    const { left, right } = seamHalfPlanes(seam);
    const sign = piece.yes ? 1 : -1;
    piece.local[0].set(new Vector3(sign * left[0], sign * left[1], 0), sign * left[2]);
    piece.local[1].set(new Vector3(sign * right[0], sign * right[1], 0), sign * right[2]);
    // A cut face looks out of its piece: away from the wedge for YES, into it for NO.
    const okL = setCut(piece.cuts[0].geometry, seam, -1, [-sign * left[0], -sign * left[1]]);
    const okR = setCut(piece.cuts[1].geometry, seam, 1, [-sign * right[0], -sign * right[1]]);
    piece.hasCut = okL && okR;
  }

  /** The seal's own (unparted) frame, for picking and for placing labels. */
  get frame(): Group {
    return this.turn;
  }

  /**
   * Label points in the seal's frame: each piece's edge on the vertical axis (`yes` the top of the
   * lifted wedge, `no` the bottom of NO) and where its caption starts (`yesOut`, `noOut`, outside
   * the ring); the unit caption's and the bond's.
   */
  labelAnchors(s: SealState): Record<"yes" | "yesOut" | "no" | "noOut" | "unit" | "unitOut" | "bond" | "bondOut", Vector3> {
    const z = THICKNESS / 2;
    const top = RADIUS + s.open;
    const bottom = -RADIUS - s.noSink;
    const bondY = BOND_AT.y - BOND_SCALE;
    return {
      yes: new Vector3(0, top + 0.015, z),
      yesOut: new Vector3(0, Math.max(s.labelR, top + 0.05), z),
      no: new Vector3(0, bottom - 0.015, z + s.noBack),
      noOut: new Vector3(0, Math.min(-s.labelR, bottom - 0.05), z + s.noBack),
      unit: new Vector3(0, -RADIUS - 0.015, z),
      unitOut: new Vector3(0, -RADIUS - 0.07, z),
      bond: new Vector3(BOND_AT.x, bondY - 0.01, BOND_AT.z),
      bondOut: new Vector3(BOND_AT.x, bondY - 0.06, BOND_AT.z),
    };
  }

  dispose(): void {
    for (const g of this.geometries) g.dispose();
    for (const t of this.textures) t.dispose();
    for (const p of [this.yes, this.no]) for (const m of p.materials) m.dispose();
    this.ring.material.dispose();
    for (const m of this.bondMats) m.dispose();
  }
}
