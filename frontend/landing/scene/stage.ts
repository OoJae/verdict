// The renderer: one canvas, one seal, drawn into whichever page boxes need it
// (the hero's stage, the #settle stage, or a box gliding between them).
// Light comes from three's RoomEnvironment through PMREM, plus one warm key
// and one cool rim light; nothing is downloaded.

import {
  AgXToneMapping,
  DirectionalLight,
  Mesh,
  OrthographicCamera,
  PerspectiveCamera,
  PlaneGeometry,
  PointLight,
  PMREMGenerator,
  Plane,
  Scene,
  ShaderMaterial,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import type { SealState } from "./choreography";
import { drawFaceMaps } from "./maps";
import { Seal, THICKNESS } from "./seal";

/** A box on the page in CSS pixels, relative to the viewport. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const LEGEND = "LOCK ONE UNIT · MINT ONE YES AND ONE NO · THE WINNING SIDE REDEEMS THE WHOLE · ";

const FOV = 24;
const KEY = 62;

// The light pool behind the seal: the same warm radial falloff the page's CSS draws behind the
// still poster (landing.css, .seal-stage), drawn here so it travels with the seal. Written
// straight to the premultiplied canvas in display colour, with a little dither against banding.
const POOL_VERTEX = /* glsl */ `
varying vec2 vPos;
uniform vec2 uScale;
void main() {
  vPos = position.xy * uScale;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;
const POOL_FRAGMENT = /* glsl */ `
varying vec2 vPos;
uniform float uStrength;
void main() {
  float r = length(vPos);
  float a = r < 0.62 ? mix(0.085, 0.025, r / 0.62) : mix(0.025, 0.0, clamp((r - 0.62) / 0.38, 0.0, 1.0));
  float n = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  a = max(0.0, a * uStrength + (n - 0.5) / 255.0);
  gl_FragColor = vec4(vec3(226.0, 190.0, 136.0) / 255.0 * a, a);
}`;

export interface StageOptions {
  canvas: HTMLCanvasElement;
  /** Face map resolution (power of two). */
  mapSize: number;
  pixelRatio: number;
  /** Keep the drawing buffer (the poster reads it back). */
  preserve?: boolean;
  onLost?: () => void;
}

export class Stage {
  readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(FOV, 1, 0.1, 100);
  private readonly key: PointLight;
  private readonly poolScene = new Scene();
  private readonly poolCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly pool: ShaderMaterial;
  private readonly poolQuad = new PlaneGeometry(2, 2);
  private seal: Seal | null = null;
  private width = 1;
  private height = 1;

  constructor(private readonly opts: StageOptions) {
    this.renderer = new WebGLRenderer({
      canvas: opts.canvas,
      antialias: true,
      alpha: true,
      premultipliedAlpha: true,
      powerPreference: "high-performance",
      preserveDrawingBuffer: !!opts.preserve,
    });
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.autoClear = false;
    this.renderer.localClippingEnabled = true;
    this.renderer.toneMapping = AgXToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    this.renderer.setPixelRatio(opts.pixelRatio);
    opts.canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      opts.onLost?.();
    });

    const pmrem = new PMREMGenerator(this.renderer);
    const room = new RoomEnvironment();
    this.scene.environment = pmrem.fromScene(room, 0.04).texture;
    this.scene.environmentIntensity = 0.22;
    this.scene.environmentRotation.set(0.2, -0.7, 0);
    room.dispose();
    pmrem.dispose();

    // A warm key close in from the upper left, so its light falls off across the face like a
    // gallery spot; a cool rim from behind on the right.
    this.key = new PointLight(0xffd6a6, KEY, 0, 2);
    this.key.position.set(-2.4, 2.6, 3.4);
    const rim = new DirectionalLight(0xb8dcff, 2.6);
    rim.position.set(4.5, 1.2, -3.5);
    this.scene.add(this.key, rim);

    this.pool = new ShaderMaterial({
      vertexShader: POOL_VERTEX,
      fragmentShader: POOL_FRAGMENT,
      uniforms: { uScale: { value: new Vector2(1, 1) }, uStrength: { value: 1 } },
      transparent: true,
      premultipliedAlpha: true,
      depthTest: false,
      depthWrite: false,
    });
    const quad = new Mesh(this.poolQuad, this.pool);
    quad.frustumCulled = false;
    this.poolScene.add(quad);
  }

  /** Draw the face maps and build the seal. */
  async build(): Promise<void> {
    if (document.fonts) {
      await Promise.race([
        document.fonts.load('500 64px "IBM Plex Mono"'),
        new Promise((r) => setTimeout(r, 1500)),
      ]).catch(() => undefined);
    }
    const maps = await drawFaceMaps(this.opts.mapSize, LEGEND);
    this.seal = new Seal(maps, Math.min(8, this.renderer.capabilities.getMaxAnisotropy()));
    this.scene.add(this.seal.root);
    // Upload everything now rather than on the opening frame.
    this.renderer.compile(this.scene, this.camera);
  }

  get ready(): boolean {
    return this.seal !== null;
  }

  setSize(width: number, height: number): void {
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    this.renderer.setSize(width, height, false);
  }

  setPixelRatio(ratio: number): void {
    this.renderer.setPixelRatio(ratio);
    this.renderer.setSize(this.width, this.height, false);
  }

  get pixelRatio(): number {
    return this.renderer.getPixelRatio();
  }

  private frameCamera(box: Box, frame: number): void {
    this.camera.aspect = box.w / box.h;
    const v = (FOV * Math.PI) / 180;
    const h = 2 * Math.atan(Math.tan(v / 2) * this.camera.aspect);
    const dist = frame / Math.sin(Math.min(v, h) / 2);
    this.camera.position.set(0, 0, dist);
    this.camera.lookAt(0, 0, 0);
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
  }

  /** Clear the canvas. */
  clear(): void {
    this.renderer.setScissorTest(false);
    this.renderer.clear();
  }

  /** Draw the seal in one box, posed by `state`, over its light pool (strength 0 to 1). */
  draw(box: Box, state: SealState, pool = 1): void {
    if (!this.seal || box.w < 2 || box.h < 2) return;
    this.seal.apply(state);
    this.key.intensity = KEY * (1 + 0.9 * state.flash);
    this.frameCamera(box, state.frame);
    const y = this.height - box.y - box.h;
    this.renderer.setViewport(box.x, y, box.w, box.h);
    this.renderer.setScissor(box.x, y, box.w, box.h);
    this.renderer.setScissorTest(true);
    if (pool > 0) {
      // A circle as wide as the box's shorter side (CSS radial-gradient closest-side).
      const side = Math.min(box.w, box.h);
      this.pool.uniforms.uScale.value.set(box.w / side, box.h / side);
      this.pool.uniforms.uStrength.value = pool;
      this.renderer.render(this.poolScene, this.poolCamera);
    }
    this.renderer.render(this.scene, this.camera);
  }

  /** Screen positions (CSS px) of the label anchors for the pose last drawn in `box`. */
  anchors(box: Box, state: SealState): Record<"yes" | "no" | "unit" | "bond", { x: number; y: number }> {
    const out = {} as Record<"yes" | "no" | "unit" | "bond", { x: number; y: number }>;
    if (!this.seal) return out;
    this.seal.apply(state);
    this.frameCamera(box, state.frame);
    const a = this.seal.labelAnchors(state);
    for (const k of ["yes", "no", "unit", "bond"] as const) {
      const p = a[k].applyMatrix4(this.seal.frame.matrixWorld).project(this.camera);
      out[k] = { x: box.x + ((p.x + 1) / 2) * box.w, y: box.y + ((1 - p.y) / 2) * box.h };
    }
    return out;
  }

  /** The point under (clientX, clientY) on the seal's face plane, as x in the seal's frame; null if the ray misses. */
  faceX(box: Box, state: SealState, clientX: number, clientY: number): number | null {
    if (!this.seal) return null;
    this.seal.apply(state);
    this.frameCamera(box, state.frame);
    const ndc = new Vector2(((clientX - box.x) / box.w) * 2 - 1, -(((clientY - box.y) / box.h) * 2 - 1));
    const origin = this.camera.position.clone();
    const dir = new Vector3(ndc.x, ndc.y, 0.5).unproject(this.camera).sub(origin).normalize();
    const frame = this.seal.frame.matrixWorld;
    const normal = new Vector3(0, 0, 1).transformDirection(frame);
    const point = new Vector3(0, 0, THICKNESS / 2).applyMatrix4(frame);
    const plane = new Plane().setFromNormalAndCoplanarPoint(normal, point);
    const denom = plane.normal.dot(dir);
    if (Math.abs(denom) < 1e-6) return null;
    const t = -(plane.normal.dot(origin) + plane.constant) / denom;
    if (t < 0) return null;
    const hit = origin.add(dir.multiplyScalar(t));
    return hit.applyMatrix4(frame.clone().invert()).x;
  }

  dispose(): void {
    this.seal?.dispose();
    this.pool.dispose();
    this.poolQuad.dispose();
    this.scene.environment?.dispose();
    this.renderer.dispose();
  }
}
