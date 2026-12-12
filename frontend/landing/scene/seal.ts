// The bronze seal: a disc (radius 1, thickness 0.18, bevel 0.03) cut by a
// vertical chord into a YES piece (left) and a NO piece (right). Each piece is
// the whole disc clipped by a plane at the chord, closed by a flat cut face
// whose outline is the disc's exact cross-section there. So the pieces are
// seamless when they touch, the YES piece's face area is exactly its share,
// and moving the seam costs one small polygon, never a geometry rebuild.

import {
  BufferGeometry,
  CanvasTexture,
  CircleGeometry,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  LatheGeometry,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  Plane,
  RepeatWrapping,
  RingGeometry,
  SRGBColorSpace,
  Vector2,
  Vector3,
  type Texture,
} from "three";
import { chordFor } from "./chord";
import type { SealState } from "./choreography";
import { CPU_2D, FACE_R, type FaceMaps } from "./maps";

export const RADIUS = 1;
export const THICKNESS = 0.18;
export const BEVEL = 0.03;
const SEGMENTS = 192;
const BEVEL_STEPS = 6;
const RING_R = 1.36;
const RING_SEGMENTS = 256;
export const BOND_AT = new Vector3(1.06, -1.14, 0.06);
const BOND_SCALE = 0.19;

const COLORS = {
  bronze: 0xa9824e,
  back: 0x86663f,
  cut: 0xd2a872,
  verdigris: 0x43b3ae,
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

/**
 * The disc's cross-section in the plane x = c, as (y, z) points counter-clockwise
 * seen from +x: up the +y side, across the front face, down the -y side. Empty
 * when the plane misses the disc.
 */
export function crossSection(c: number): [number, number][] {
  const prof = edgeProfile();
  const a = Math.abs(c);
  const side: [number, number][] = [];
  for (let k = 0; k < prof.length; k++) {
    const [r, z] = prof[k]!;
    if (k > 0) {
      const [r0, z0] = prof[k - 1]!;
      // Where the profile crosses the plane's reach, add the crossing point.
      if ((r0 < a) !== (r < a)) side.push([0, z0 + ((a - r0) / (r - r0)) * (z - z0)]);
    }
    if (r >= a) side.push([Math.sqrt(r * r - a * a), z]);
  }
  if (side.length < 2) return [];
  const mirrored = side.map(([y, z]) => [-y, z] as [number, number]).reverse();
  return [...side, ...mirrored];
}

/** Room for the cut face's fan: at most two points per profile step and side. */
const CUT_MAX_TRIS = 64;

function cutFace(facing: 1 | -1): BufferGeometry {
  const geom = new BufferGeometry();
  geom.setAttribute("position", new Float32BufferAttribute(new Float32Array(CUT_MAX_TRIS * 9), 3));
  geom.setAttribute("uv", new Float32BufferAttribute(new Float32Array(CUT_MAX_TRIS * 6), 2));
  const nor = new Float32Array(CUT_MAX_TRIS * 9);
  for (let k = 0; k < nor.length; k += 3) nor[k] = facing;
  geom.setAttribute("normal", new Float32BufferAttribute(nor, 3));
  return geom;
}

/** Rewrite the cut face in place for a chord at c. False when the chord misses the disc. */
function setCutFace(geom: BufferGeometry, c: number, facing: 1 | -1): boolean {
  const poly = crossSection(c);
  if (poly.length < 3) return false;
  const attr = geom.getAttribute("position") as Float32BufferAttribute;
  const pos = attr.array as Float32Array;
  const uvAttr = geom.getAttribute("uv") as Float32BufferAttribute;
  const uv = uvAttr.array as Float32Array;
  // u runs along the chord, v across the thickness: the striations lie along the cut.
  const v = (z: number) => z / THICKNESS + 0.5;
  const cz = poly.reduce((s, p) => s + p[1], 0) / poly.length;
  const tris = Math.min(CUT_MAX_TRIS, poly.length);
  for (let k = 0; k < tris; k++) {
    const a = poly[k]!;
    const b = poly[(k + 1) % poly.length]!;
    // The polygon is counter-clockwise seen from +x; flip the winding for a face looking to -x.
    const [p, q] = facing === 1 ? [a, b] : [b, a];
    pos.set([c, 0, cz, c, p[0], p[1], c, q[0], q[1]], k * 9);
    uv.set([0, v(cz), p[0] * 3, v(p[1]), q[0] * 3, v(q[1])], k * 6);
  }
  attr.needsUpdate = true;
  uvAttr.needsUpdate = true;
  geom.setDrawRange(0, tris * 3);
  geom.computeBoundingSphere();
  return true;
}

/** A normal map of fine file marks along the cut, so the fresh face reads as worked metal. */
function striations(): HTMLCanvasElement {
  const w = 4;
  const h = 256;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d", CPU_2D)!;
  const img = ctx.createImageData(w, h);
  let seed = 11;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const height = Array.from({ length: h }, () => rand());
  for (let pass = 0; pass < 2; pass++) for (let j = 1; j < h - 1; j++) height[j] = (height[j - 1]! + height[j]! * 2 + height[j + 1]!) / 4;
  for (let j = 0; j < h; j++) {
    const slope = (height[(j + 1) % h]! - height[(j + h - 1) % h]!) * 3;
    const inv = 1 / Math.hypot(slope, 1);
    for (let i = 0; i < w; i++) {
      const o = (j * w + i) * 4;
      img.data[o] = 128;
      img.data[o + 1] = (slope * inv * 0.5 + 0.5) * 255;
      img.data[o + 2] = (inv * 0.5 + 0.5) * 255;
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

interface Piece {
  group: Group;
  materials: MeshPhysicalMaterial[];
  cut: Mesh;
  local: Plane;
  world: Plane;
  side: 1 | -1;
  c: number;
  hasCut: boolean;
}

export class Seal {
  readonly root = new Group();
  private readonly turn = new Group();
  private readonly yes: Piece;
  private readonly no: Piece;
  private readonly ring: Mesh<RingGeometry, MeshBasicMaterial>;
  private readonly bond: Group;
  private readonly bondMats: MeshPhysicalMaterial[];
  private readonly textures: Texture[] = [];
  private readonly geometries: BufferGeometry[] = [];

  constructor(maps: FaceMaps, anisotropy: number) {
    const tex = (canvas: HTMLCanvasElement, srgb = false) => {
      const t = new CanvasTexture(canvas);
      if (srgb) t.colorSpace = SRGBColorSpace;
      t.anisotropy = anisotropy;
      this.textures.push(t);
      return t;
    };
    const color = tex(maps.color, true);
    const normal = tex(maps.normal);
    const orm = tex(maps.orm);

    const face = new CircleGeometry(FACE_R, SEGMENTS).translate(0, 0, THICKNESS / 2);
    const back = new CircleGeometry(FACE_R, SEGMENTS).rotateY(Math.PI).translate(0, 0, -THICKNESS / 2);
    const rim = new LatheGeometry(edgeProfile().map(([r, z]) => new Vector2(r, z)), SEGMENTS).rotateX(Math.PI / 2);
    this.geometries.push(face, back, rim);

    const faceMat = new MeshPhysicalMaterial({
      map: color,
      normalMap: normal,
      aoMap: orm,
      roughnessMap: orm,
      metalnessMap: orm,
      roughness: 1,
      metalness: 1,
      clearcoat: 0.12,
      clearcoatRoughness: 0.4,
    });
    const rimMat = new MeshPhysicalMaterial({ color: COLORS.bronze, metalness: 1, roughness: 0.27 });
    const backMat = new MeshPhysicalMaterial({ color: COLORS.back, metalness: 1, roughness: 0.52 });
    const filed = tex(striations());
    filed.wrapS = filed.wrapT = RepeatWrapping;
    const cutMat = new MeshPhysicalMaterial({ color: COLORS.cut, metalness: 1, roughness: 0.34, normalMap: filed });

    const makePiece = (side: 1 | -1): Piece => {
      const group = new Group();
      // YES keeps x <= c (side 1, its cut face looks to +x); NO keeps x >= c.
      const local = new Plane(new Vector3(-side, 0, 0), 0);
      const world = new Plane();
      const mats = [faceMat, backMat, rimMat].map((m) => {
        const k = m.clone();
        k.clippingPlanes = [world];
        // NO fades out in chapter 04. Always transparent, so the fade never swaps shaders mid-scroll.
        k.transparent = side === -1;
        return k;
      });
      group.add(new Mesh(face, mats[0]), new Mesh(back, mats[1]), new Mesh(rim, mats[2]));
      const cutMaterial = cutMat.clone();
      cutMaterial.transparent = side === -1;
      const cut = new Mesh(cutFace(side), cutMaterial);
      group.add(cut);
      this.geometries.push(cut.geometry);
      return { group, materials: [...mats, cutMaterial], cut, local, world, side, c: Number.NaN, hasCut: false };
    };
    this.yes = makePiece(1);
    this.no = makePiece(-1);

    const ringGeom = new RingGeometry(RING_R - 0.007, RING_R + 0.007, RING_SEGMENTS, 1, Math.PI / 2, -Math.PI * 2);
    this.ring = new Mesh(
      ringGeom,
      new MeshBasicMaterial({ color: COLORS.verdigris, transparent: true, toneMapped: false, side: DoubleSide, depthWrite: false }),
    );
    this.geometries.push(ringGeom);

    // The bond: a small token cut from the same die, settling beside the pair.
    this.bondMats = [faceMat, backMat, rimMat].map((m) => {
      const k = m.clone();
      k.transparent = true;
      return k;
    });
    this.bond = new Group();
    this.bond.add(new Mesh(face, this.bondMats[0]), new Mesh(back, this.bondMats[1]), new Mesh(rim, this.bondMats[2]));
    this.bond.scale.setScalar(BOND_SCALE);

    for (const m of [faceMat, backMat, rimMat, cutMat]) m.dispose();
    this.turn.add(this.yes.group, this.no.group, this.ring, this.bond);
    this.root.add(this.turn);
  }

  /** Pose the seal for one draw. Call before rendering; it updates matrices and clipping planes. */
  apply(s: SealState): void {
    this.turn.rotation.set(s.pitch, s.yaw, 0, "YXZ");
    this.turn.position.set(0, s.lift, 0);
    this.turn.scale.setScalar(1 - 0.04 * s.press);

    this.setCut(this.yes, s.pYes >= 0.999 ? RADIUS + 0.01 : chordFor(s.pYes) * RADIUS);
    this.setCut(this.no, s.pNo >= 0.999 ? RADIUS + 0.01 : chordFor(s.pNo) * RADIUS);
    // Closed, the cut faces are inside the disc; hiding them keeps the join invisible.
    const closed = s.open < 0.002 && s.noSink < 0.001;
    if (closed) this.yes.cut.visible = this.no.cut.visible = false;
    // The pieces part along the chord's normal; YES moves back to centre as it grows whole.
    this.yes.group.position.set(-s.open / 2, 0, 0);
    this.no.group.position.set(s.open / 2, -s.noSink, 0);
    this.no.group.visible = s.noOpacity > 0.002 && s.pNo < 0.999;
    for (const m of this.no.materials) {
      m.opacity = s.noOpacity;
      m.depthWrite = s.noOpacity > 0.5;
    }

    const segs = Math.round(RING_SEGMENTS * Math.min(1, Math.max(0, s.ring)));
    this.ring.geometry.setDrawRange(0, segs * 6);
    this.ring.material.opacity = s.ringOpacity;
    this.ring.visible = segs > 0 && s.ringOpacity > 0.002;

    const drop = 1 - s.bond;
    this.bond.position.set(BOND_AT.x, BOND_AT.y + 1.1 * drop * drop, BOND_AT.z);
    this.bond.rotation.set(0.5 * drop, -0.35 * drop, 0);
    for (const m of this.bondMats) m.opacity = s.bondOpacity;
    this.bond.visible = s.bondOpacity > 0.002;

    this.root.updateMatrixWorld(true);
    for (const p of [this.yes, this.no]) p.world.copy(p.local).applyMatrix4(p.group.matrixWorld);
  }

  private setCut(p: Piece, c: number) {
    if (c !== p.c) {
      p.c = c;
      p.local.constant = p.side * c;
      p.hasCut = setCutFace(p.cut.geometry, c, p.side);
    }
    p.cut.visible = p.hasCut;
  }

  /** The seal's own (unparted) frame, for picking and for placing labels. */
  get frame(): Group {
    return this.turn;
  }

  /** Where the YES and NO pieces' tops are, in the seal's frame, for the price labels. */
  labelAnchors(s: SealState): { yes: Vector3; no: Vector3; unit: Vector3; bond: Vector3 } {
    const top = (x: number) => Math.sqrt(Math.max(0, RADIUS * RADIUS - x * x));
    const cy = s.pYes >= 0.999 ? RADIUS : chordFor(s.pYes) * RADIUS;
    const cn = chordFor(Math.min(0.999, s.pNo)) * RADIUS;
    const xy = s.pYes >= 0.999 ? 0 : (-RADIUS + cy) / 2;
    const xn = (cn + RADIUS) / 2;
    return {
      yes: new Vector3(xy - s.open / 2, top(xy) + 0.08, THICKNESS / 2),
      no: new Vector3(xn + s.open / 2, top(xn) + 0.08 - s.noSink, THICKNESS / 2),
      unit: new Vector3(0, -RADIUS - 0.06, 0),
      bond: new Vector3(BOND_AT.x, BOND_AT.y - BOND_SCALE - 0.05, BOND_AT.z),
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
