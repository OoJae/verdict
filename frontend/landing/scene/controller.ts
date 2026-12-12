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
// the chapter on the reading line is full strength, the others recede (by
// role, so every line keeps at least 5:1 against the ink).
// If frames run long (a software renderer, a weak GPU), the scene hands back
// to the still poster.

import { clampPrice, pairCents } from "../price";
import { heroState, mixState, settleState, smooth, type SealState } from "./choreography";
import { Stage, type AnchorKey, type Box } from "./stage";

export interface SceneDom {
  heroStage: HTMLElement;
  /** How far right of its stage's centre the hero seal sits, in CSS px (main.ts measures it against the headline). */
  heroShift: () => number;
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
  lead: number;
}

const WIDE = "(min-width: 900px)";
/**
 * Wide screens: the hero's seal sits right of its stage's centre by the measured shift, so the
 * headline (which the stage overlaps, the page's one grid break) ends just short of the rim at
 * every width. It is drawn into the stage's box moved by that much, which keeps its size and
 * light; landing.css moves the poster, its light pool and the readout by the same amount.
 */
const shifted = (b: Box, dx: number): Box => ({ x: b.x + dx, y: b.y, w: b.w, h: b.h });
const NARROW_FRAME = 1.14;
/** A drag across the face moves the price by this much per seal radius. */
const DRAG_GAIN = 0.8;
/** The frame-time watchdog: this many long frames (over LONG_FRAME ms) among the first drawn ones, and the scene gives way to the poster. */
const LONG_FRAME = 50;
const WATCH_FRAMES = 90;
const WATCH_LIMIT = 30;

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const step = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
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
    out[key] = { el, text, shown: text.textContent ?? "", x: Number.NaN, y: Number.NaN, o: -1, lead: -1 };
  }
  return out;
}

type Pt = { x: number; y: number };

/**
 * Put a caption at `out` (where its text starts) with a hairline leader back to `at` (the piece's
 * edge), so the caption can stand outside the ring while its leader still touches the piece.
 */
function place(l: Label | undefined, at: Pt | undefined, out: Pt | undefined, opacity: number, text?: string) {
  if (!l) return;
  const o = at && out ? Math.round(clamp01(opacity) * 100) / 100 : 0;
  if (o !== l.o) {
    l.el.style.opacity = String(o);
    l.o = o;
  }
  if (o === 0 || !at || !out) return;
  if (text !== undefined && text !== l.shown) {
    l.text.textContent = text;
    l.shown = text;
  }
  const x = Math.round(out.x * 2) / 2;
  const y = Math.round(out.y * 2) / 2;
  if (x !== l.x || y !== l.y) {
    l.el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    l.x = x;
    l.y = y;
  }
  const lead = Math.max(6, Math.round(Math.hypot(out.x - at.x, out.y - at.y)));
  if (lead !== l.lead) {
    l.el.style.setProperty("--lead", `${lead}px`);
    l.lead = lead;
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
    // At one device pixel per CSS pixel a 1024 map is still finer than the seal on screen.
    mapSize: small || maxRatio <= 1 ? 1024 : 2048,
    pixelRatio: maxRatio,
    onLost: () => {
      lost = true;
      onLost();
    },
  });
  stage.setSize(canvas.clientWidth || window.innerWidth, canvas.clientHeight || window.innerHeight);
  await stage.build();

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
  // Frame pacing, for dropping the pixel ratio when frames run long, and the watchdog.
  let slow = 0;
  let lastDraw = 0;
  let watched = 0;
  let longFrames = 0;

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

  // Drag the seam: moving away from the V's axis widens the wedge (YES), towards it narrows it.
  let drag: { id: number; p0: number; x0: number; side: number } | null = null;
  let heroBox: Box | null = null;
  let heroPose: SealState | null = null;
  const pointerX = (e: PointerEvent) => (heroBox && heroPose ? stage.faceX(heroBox, heroPose, e.clientX, e.clientY) : null);
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0 || !live || !heroBox) return;
    const x = pointerX(e);
    if (x === null) return;
    // No text selection or native drag may start under the pointer and cancel this one.
    e.preventDefault();
    drag = { id: e.pointerId, p0: clampPrice(price.get()), x0: x, side: x < 0 ? -1 : 1 };
    dom.heroStage.setPointerCapture(e.pointerId);
    dom.heroStage.classList.add("is-dragging");
  };
  const onMove = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    const x = pointerX(e);
    if (x === null) return;
    const p = drag.p0 + drag.side * (x - drag.x0) * DRAG_GAIN;
    price.set(clampPrice(Math.round(p * 100) / 100));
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

  // A chapter's strength away from the reading line, --lit (0 to 1). landing.css applies it by
  // role: the vellum title and body fade to 0.58 (5.7:1 on ink), the ash numeral label and fact
  // line only to 0.86 (5.1:1).
  const lightChapters = (line: number, rects: DOMRect[]) => {
    rects.forEach((r, i) => {
      const d = r.height > 0 ? Math.abs(r.top + r.height / 2 - line) / r.height : 1;
      const lit = Math.round((1 - step(0.3, 0.75, d)) * 100) / 100;
      if (lit !== chapterShown[i]) {
        chapterText[i].style.setProperty("--lit", String(lit));
        chapterShown[i] = lit;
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
    const hero = isWide ? shifted(stageBox, dom.heroShift()) : stageBox;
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
        for (const l of Object.values(settleLabels)) place(l, undefined, undefined, 0);
      }
      lastDraw = 0;
      return;
    }
    cleared = false;
    stage.clear();

    let heroDrawn = false;
    let settleDrawn = false;
    for (const d of draws) {
      stage.draw(d.box, d.pose);
      if (d.hero > 0) heroDrawn = true;
      if (d.settle > 0) {
        settleDrawn = true;
        // Labels follow the pose drawn (on wide screens, the glide's blend), and read the scene's state.
        const at: Record<AnchorKey, Pt> = stage.anchors(d.box, d.pose);
        const s = settlePose;
        const cents = pairCents(s.pNo);
        place(settleLabels.yes, at.yes, at.yesOut, s.labels * d.settle, s.settled > 0.5 ? "YES → 1.00 tUSD" : `YES ${cents.yes}`);
        // The NO caption leaves as its piece starts to sink, before the Void note takes the stage's foot.
        place(settleLabels.no, at.no, at.noOut, s.labels * s.noOpacity * (1 - step(0.12, 0.3, s.noSink)) * d.settle, `NO ${cents.no}`);
        place(settleLabels.unit, at.unit, at.unitOut, s.unit * d.settle, s.struck ? "1 YES + 1 NO" : "1 unit · 1.00 tUSD");
        place(settleLabels.bond, at.bond, at.bondOut, s.bondOpacity * d.settle, bondText);
      }
      if (dom.voidNote && d.settle > 0) dom.voidNote.style.opacity = String(Math.round(settlePose.voidNote * d.settle * 100) / 100);
    }
    if (!settleDrawn) for (const l of Object.values(settleLabels)) place(l, undefined, undefined, 0);

    if (!live && heroDrawn) {
      live = true;
      document.documentElement.classList.add("seal-live");
    }

    // Long frames while drawing continuously: drop the pixel ratio from 2 to 1.5, once.
    if (lastDraw && now - lastDraw < 250) {
      const gap = now - lastDraw;
      if (stage.pixelRatio > 1.5) {
        slow = gap > 24 ? slow + 1 : Math.max(0, slow - 2);
        if (slow > 45) {
          stage.setPixelRatio(1.5);
          slow = 0;
        }
      }
      // The watchdog: among the first drawn frames, too many slower than 20 fps means a renderer
      // that cannot carry the scene (software WebGL, say). Hand back to the still poster.
      if (watched < WATCH_FRAMES) {
        watched++;
        if (gap > LONG_FRAME) longFrames++;
        if (longFrames >= WATCH_LIMIT) {
          lost = true;
          onLost();
          return;
        }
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
      for (const el of chapterText) el.style.removeProperty("--lit");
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

/**
 * Render the hero's still into a square canvas at each price and return them as WebP and PNG data
 * URLs (scripts/render-poster.mjs): the poster, and the stills the fallback swaps in as the
 * visitor moves the price.
 */
export async function renderPosters(size: number, prices: number[], quality = 0.8): Promise<{ p: number; webp: string; png: string }[]> {
  const canvas = document.createElement("canvas");
  canvas.style.cssText = `position:fixed;left:0;top:0;width:${size}px;height:${size}px;`;
  document.body.append(canvas);
  const stage = new Stage({ canvas, mapSize: 2048, pixelRatio: 1, preserve: true });
  stage.setSize(size, size);
  await stage.build();
  const out = [];
  for (const p of prices) {
    stage.clear();
    stage.draw({ x: 0, y: 0, w: size, h: size }, heroState(clampPrice(p), 0, 0));
    out.push({ p, webp: canvas.toDataURL("image/webp", quality), png: canvas.toDataURL("image/png") });
  }
  stage.dispose();
  canvas.remove();
  return out;
}
