// The live seal on the page. One fixed, click-through canvas covers the
// viewport; each frame the seal is drawn into the boxes that need it:
// - wide screens: one seal that starts in the hero's stage and glides into the
//   pinned #settle stage as the visitor scrolls, posed by a blend of the hero
//   and the scroll scene;
// - narrow screens: the hero's seal scrolls away with the hero and the settle
//   stage draws its own.
// Rendering happens only when something changed: the hero's sway while the
// hero is on screen, a scroll, a drag, a resize. Off screen it draws nothing.
// The chapter text beside the pinned stage is lit by the same scroll position:
// the chapter on the reading line is full strength, the others recede.

import { clampPrice, pairCents, P_MAX, P_MIN, readout } from "../price";
import { chordFor, yesFraction } from "./chord";
import { heroState, mixState, settleState, smooth, type SealState } from "./choreography";
import { Stage, type Box } from "./stage";

export interface SceneDom {
  heroStage: HTMLElement;
  settleStage: HTMLElement | null;
  chapters: HTMLElement | null;
  labelLayer: HTMLElement;
  voidNote: HTMLElement | null;
  /** The readout's text under the hero seal; on wide screens it gives way as the seal glides down over it. */
  heroReadout: HTMLElement[];
}

export interface PriceSource {
  get(): number;
  set(p: number): void;
}

export interface SceneHandle {
  frame(now: number): void;
  /** True once the seal has drawn itself in the hero. */
  readonly live: boolean;
  /** The settle scene's progress (0 to 1), for the chapter list. */
  readonly progress: number;
  /** Mark the page as changed (a scroll, say) so the next frame draws. */
  invalidate(): void;
  dispose(): void;
}

type LabelKey = "yes" | "no" | "unit" | "bond";

interface Label {
  el: HTMLElement;
  text: HTMLElement;
  shown: string;
  x: number;
  y: number;
  o: number;
}

const WIDE = "(min-width: 900px)";
/**
 * Wide screens: the hero's seal sits this fraction of its stage right of centre, so the
 * headline (which the stage overlaps, the page's one grid break) meets the rim rather than the
 * face. It is drawn into the stage's box widened to the right, which keeps its size and light.
 * landing.css moves the poster, its light pool and the readout by the same 12%.
 */
const HERO_SHIFT = 0.12;
const widen = (b: Box, s: number): Box => ({ x: b.x, y: b.y, w: b.w * (1 + 2 * s), h: b.h });
const NARROW_FRAME = 1.14;
const C_MIN = chordFor(P_MIN);
const C_MAX = chordFor(P_MAX);

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const step = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
/** Opacity of a chapter away from the reading line: vellum body text stays at 4.5:1 on ink. */
const DIM = 0.5;
const visible = (b: Box, vw: number, vh: number) => b.w > 0 && b.h > 0 && b.x < vw && b.x + b.w > 0 && b.y < vh && b.y + b.h > 0;
const toBox = (r: DOMRect): Box => ({ x: r.left, y: r.top, w: r.width, h: r.height });
const lerpBox = (a: Box, b: Box, t: number): Box => ({
  x: a.x + (b.x - a.x) * t,
  y: a.y + (b.y - a.y) * t,
  w: a.w + (b.w - a.w) * t,
  h: a.h + (b.h - a.h) * t,
});

function makeLabels(layer: HTMLElement, set: "hero" | "settle", keys: LabelKey[]): Record<string, Label> {
  const out: Record<string, Label> = {};
  for (const key of keys) {
    const el = layer.querySelector<HTMLElement>(`[data-label="${set}-${key}"]`);
    if (!el) continue;
    const text = el.querySelector<HTMLElement>(".seal-label-text") ?? el;
    out[key] = { el, text, shown: text.textContent ?? "", x: Number.NaN, y: Number.NaN, o: -1 };
  }
  return out;
}

function place(l: Label | undefined, at: { x: number; y: number } | undefined, opacity: number, text?: string) {
  if (!l) return;
  const o = at ? Math.round(clamp01(opacity) * 100) / 100 : 0;
  if (o !== l.o) {
    l.el.style.opacity = String(o);
    l.o = o;
  }
  if (o === 0 || !at) return;
  if (text !== undefined && text !== l.shown) {
    l.text.textContent = text;
    l.shown = text;
  }
  const x = Math.round(at.x * 2) / 2;
  const y = Math.round(at.y * 2) / 2;
  if (x !== l.x || y !== l.y) {
    l.el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    l.x = x;
    l.y = y;
  }
}

export async function startScene(dom: SceneDom, price: PriceSource, onLost: () => void): Promise<SceneHandle> {
  const canvas = document.createElement("canvas");
  canvas.className = "seal-canvas";
  canvas.setAttribute("aria-hidden", "true");
  document.body.append(canvas);

  const small = Math.min(screen.width, screen.height) < 700;
  const maxRatio = Math.min(window.devicePixelRatio || 1, 2);
  let lost = false;
  const stage = new Stage({
    canvas,
    mapSize: small ? 1024 : 2048,
    pixelRatio: maxRatio,
    onLost: () => {
      lost = true;
      onLost();
    },
  });
  stage.setSize(canvas.clientWidth || window.innerWidth, canvas.clientHeight || window.innerHeight);
  await stage.build();

  const heroLabels = makeLabels(dom.labelLayer, "hero", ["yes", "no"]);
  const settleLabels = makeLabels(dom.labelLayer, "settle", ["yes", "no", "unit", "bond"]);
  const bondText = settleLabels.bond?.shown ?? "Bond";
  const wide = window.matchMedia(WIDE);
  const chapterItems = dom.chapters ? [...dom.chapters.querySelectorAll<HTMLElement>(":scope > .chapter")] : [];
  const chapterText = chapterItems.map((li) => li.querySelector<HTMLElement>(".chapter-inner") ?? li);
  const chapterShown = chapterItems.map(() => -1);
  let readoutShown = 1;
  const showReadout = (o: number) => {
    const v = Math.round(clamp01(o) * 100) / 100;
    if (v === readoutShown) return;
    readoutShown = v;
    for (const el of dom.heroReadout) el.style.opacity = v === 1 ? "" : String(v);
  };

  let dirty = true;
  let live = false;
  let progress = 0;
  let shownP = clampPrice(price.get());
  let lastNow = 0;
  let swayClock = 0;
  let swayAmp = 0;
  let stickyTop = 0;
  let cleared = false;
  // Frame pacing, for dropping the pixel ratio when frames run long.
  let slow = 0;
  let lastDraw = 0;

  const measure = () => {
    stage.setSize(canvas.clientWidth, canvas.clientHeight);
    stickyTop = dom.settleStage ? parseFloat(getComputedStyle(dom.settleStage).top) || 0 : 0;
    dirty = true;
  };
  measure();
  const ro = new ResizeObserver(measure);
  ro.observe(canvas);
  if (dom.settleStage) ro.observe(dom.settleStage);
  wide.addEventListener("change", measure);

  // Drag the seam: the piece boundary follows the pointer's travel across the face.
  let drag: { id: number; c0: number; x0: number } | null = null;
  let heroBox: Box | null = null;
  let heroPose: SealState | null = null;
  const pointerX = (e: PointerEvent) => (heroBox && heroPose ? stage.faceX(heroBox, heroPose, e.clientX, e.clientY) : null);
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0 || !live || !heroBox) return;
    const x = pointerX(e);
    if (x === null) return;
    // No text selection or native drag may start under the pointer and cancel this one.
    e.preventDefault();
    drag = { id: e.pointerId, c0: chordFor(clampPrice(price.get())), x0: x };
    dom.heroStage.setPointerCapture(e.pointerId);
    dom.heroStage.classList.add("is-dragging");
  };
  const onMove = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    const x = pointerX(e);
    if (x === null) return;
    const c = Math.min(C_MAX, Math.max(C_MIN, drag.c0 + (x - drag.x0)));
    price.set(clampPrice(Math.round(yesFraction(c) * 100) / 100));
    dirty = true;
  };
  const onUp = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag = null;
    dom.heroStage.classList.remove("is-dragging");
  };
  dom.heroStage.addEventListener("pointerdown", onDown);
  dom.heroStage.addEventListener("pointermove", onMove);
  dom.heroStage.addEventListener("pointerup", onUp);
  dom.heroStage.addEventListener("pointercancel", onUp);

  // The reading line: the stage's middle on wide screens; on phones, the middle of the strip
  // below the pinned stage. The scene's progress runs from the opening chapter's top reaching
  // the line to the closing chapter's bottom leaving it.
  const readingLine = (settle: Box, vh: number, isWide: boolean) =>
    isWide ? settle.y + settle.h / 2 : settle.y + settle.h + (vh - settle.y - settle.h) / 2;

  const lightChapters = (line: number, rects: DOMRect[]) => {
    rects.forEach((r, i) => {
      const d = r.height > 0 ? Math.abs(r.top + r.height / 2 - line) / r.height : 1;
      const o = Math.round((DIM + (1 - DIM) * (1 - step(0.3, 0.75, d))) * 100) / 100;
      if (o !== chapterShown[i]) {
        chapterText[i].style.opacity = String(o);
        chapterShown[i] = o;
      }
    });
  };

  const frame = (now: number) => {
    if (lost) return;
    const dt = lastNow ? Math.min(0.05, (now - lastNow) / 1000) : 0;
    lastNow = now;
    const vw = canvas.clientWidth;
    const vh = canvas.clientHeight;
    const isWide = wide.matches;

    const target = clampPrice(price.get());
    if (Math.abs(target - shownP) > 1e-4) {
      shownP += (target - shownP) * (1 - Math.exp(-dt * 16));
      dirty = true;
    } else shownP = target;

    const stageBox = toBox(dom.heroStage.getBoundingClientRect());
    const hero = isWide ? widen(stageBox, HERO_SHIFT) : stageBox;
    const settle = dom.settleStage ? toBox(dom.settleStage.getBoundingClientRect()) : null;
    if (settle && chapterItems.length > 0 && settle.h > 0) {
      const rects = chapterItems.map((li) => li.getBoundingClientRect());
      const line = readingLine(settle, vh, isWide);
      const top = rects[0].top;
      const span = rects[rects.length - 1].bottom - top;
      progress = span > 0 ? clamp01((line - top) / span) : 0;
      lightChapters(line, rects);
    } else progress = 0;

    const heroOn = visible(hero, vw, vh);
    if (heroOn) {
      swayClock += dt;
      swayAmp = Math.min(1, swayAmp + dt / 2.5);
      dirty = true;
    }
    if (!dirty) return;
    dirty = false;

    const heroPoseNow = heroState(shownP, swayClock, smooth(swayAmp));
    const settlePose = settleState(progress);
    const draws: { box: Box; pose: SealState; hero: number; settle: number }[] = [];
    if (isWide && settle) {
      const s = window.scrollY;
      const pin = settle.y + s - stickyTop;
      const t = pin > 0 ? clamp01(s / pin) : 1;
      const k = smooth(t);
      const box = t >= 1 ? settle : lerpBox(hero, settle, t);
      const pose = mixState(heroPoseNow, settlePose, k);
      if (visible(box, vw, vh)) draws.push({ box, pose, hero: 1 - k, settle: k });
      heroBox = t < 0.04 ? hero : null;
      // The seal's lowest point on screen against the readout's top: fade over the last 40 px.
      const under = dom.heroReadout[0]?.getBoundingClientRect();
      if (under) {
        const bottom = box.y + box.h / 2 + Math.min(box.w, box.h) / 2 / pose.frame;
        showReadout(t >= 1 ? 0 : (under.top - bottom) / 40);
      }
    } else {
      showReadout(1);
      if (heroOn) draws.push({ box: hero, pose: heroPoseNow, hero: 1, settle: 0 });
      // The phone's stage is a short strip: stand back a little so the labels and the bond fit inside it.
      if (settle && visible(settle, vw, vh)) draws.push({ box: settle, pose: { ...settlePose, frame: settlePose.frame * NARROW_FRAME }, hero: 0, settle: 1 });
      heroBox = heroOn ? hero : null;
    }
    heroPose = heroPoseNow;

    if (draws.length === 0) {
      if (!cleared) {
        stage.clear();
        cleared = true;
        for (const l of [...Object.values(heroLabels), ...Object.values(settleLabels)]) place(l, undefined, 0);
      }
      lastDraw = 0;
      return;
    }
    cleared = false;
    stage.clear();

    const r = readout(target);
    let heroDrawn = false;
    let settleDrawn = false;
    for (const d of draws) {
      stage.draw(d.box, d.pose);
      const at = stage.anchors(d.box, d.pose);
      if (d.hero > 0) {
        heroDrawn = true;
        place(heroLabels.yes, at.yes, d.pose.labels * d.hero, `YES ${r.yes}`);
        place(heroLabels.no, at.no, d.pose.labels * d.hero * d.pose.noOpacity, `NO ${r.no}`);
      }
      if (d.settle > 0) {
        settleDrawn = true;
        const s = settlePose;
        const cents = pairCents(s.pNo);
        place(settleLabels.yes, at.yes, s.labels * d.settle, s.settled > 0.5 ? "YES → 1.00 tUSD" : `YES ${cents.yes}`);
        place(settleLabels.no, at.no, s.labels * s.noOpacity * d.settle, `NO ${cents.no}`);
        place(settleLabels.unit, at.unit, s.unit * d.settle, s.struck ? "1 YES + 1 NO" : "1 unit · 1.00 tUSD");
        place(settleLabels.bond, at.bond, s.bondOpacity * d.settle, bondText);
      }
      if (dom.voidNote && d.settle > 0) dom.voidNote.style.opacity = String(Math.round(settlePose.voidNote * d.settle * 100) / 100);
    }
    if (!heroDrawn) for (const l of Object.values(heroLabels)) place(l, undefined, 0);
    if (!settleDrawn) for (const l of Object.values(settleLabels)) place(l, undefined, 0);

    if (!live && heroDrawn) {
      live = true;
      document.documentElement.classList.add("seal-live");
    }

    // Long frames while drawing continuously: drop the pixel ratio from 2 to 1.5, once.
    if (lastDraw && now - lastDraw < 100 && stage.pixelRatio > 1.5) {
      const long = now - lastDraw > 24;
      slow = long ? slow + 1 : Math.max(0, slow - 2);
      if (slow > 45) {
        stage.setPixelRatio(1.5);
        slow = 0;
      }
    }
    lastDraw = now;
  };

  document.addEventListener("visibilitychange", () => {
    lastNow = 0;
    lastDraw = 0;
    dirty = true;
  });

  return {
    frame,
    get live() {
      return live;
    },
    get progress() {
      return progress;
    },
    invalidate() {
      dirty = true;
    },
    dispose() {
      ro.disconnect();
      wide.removeEventListener("change", measure);
      for (const el of chapterText) el.style.opacity = "";
      for (const el of dom.heroReadout) el.style.opacity = "";
      dom.heroStage.removeEventListener("pointerdown", onDown);
      dom.heroStage.removeEventListener("pointermove", onMove);
      dom.heroStage.removeEventListener("pointerup", onUp);
      dom.heroStage.removeEventListener("pointercancel", onUp);
      stage.dispose();
      canvas.remove();
    },
  };
}

/** Render the hero's still into a square canvas and return it as WebP and PNG data URLs (scripts/render-poster.mjs). */
export async function renderPoster(size: number, quality = 0.8): Promise<{ webp: string; png: string }> {
  const canvas = document.createElement("canvas");
  canvas.style.cssText = `position:fixed;left:0;top:0;width:${size}px;height:${size}px;`;
  document.body.append(canvas);
  const stage = new Stage({ canvas, mapSize: 2048, pixelRatio: 1, preserve: true });
  stage.setSize(size, size);
  await stage.build();
  stage.clear();
  stage.draw({ x: 0, y: 0, w: size, h: size }, heroState(clampPrice(0.35), 0, 0));
  const out = { webp: canvas.toDataURL("image/webp", quality), png: canvas.toDataURL("image/png") };
  stage.dispose();
  canvas.remove();
  return out;
}
