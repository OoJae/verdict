// The landing page. Static HTML carries every word and number; this adds the
// motion and the live seal:
// - the hero's price (the range input, the readout, the seal's seam);
// - Lenis smooth scrolling and the #settle scroll scene, unless the visitor
//   prefers reduced motion;
// - the WebGL seal, loaded after the page is up, with the still poster as its
//   stand-in until then and its fallback without WebGL (or with software
//   WebGL) or with reduced motion; in the fallback the poster follows the
//   price through pre-rendered stills;
// - where the hero seal sits, measured against the headline;
// - reveals near the viewport, the header bar, the phone menu, the stamps.

import "../brand/tokens.css";
import "../brand/fonts.ts";
import "lenis/dist/lenis.css";
import "./landing.css";

import Lenis from "lenis";
import { clampPrice, P_DEFAULT, readout } from "./price";
import type { SceneHandle } from "./scene/controller";
import { heroOutline, heroShift } from "./scene/hero-fit";
import { stampAt, type Result } from "./stamp";

const root = document.documentElement;
root.classList.add("js");

const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);

/** Renderers that draw on the CPU: the scene would run at a few frames a second there. */
const SOFTWARE_GL = /swiftshader|llvmpipe|softpipe|software|basic render|mesa offscreen/i;

/** A WebGL context on real graphics hardware. A software renderer counts as none: the still poster serves better. */
function hasWebGL(): boolean {
  try {
    const c = document.createElement("canvas");
    const opts = { failIfMajorPerformanceCaveat: true };
    const gl = (c.getContext("webgl2", opts) ?? c.getContext("webgl", opts)) as WebGLRenderingContext | null;
    if (!gl) return false;
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? "");
    // Hand the probe's context straight back: browsers allow only a few at once.
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return !SOFTWARE_GL.test(renderer);
  } catch {
    return false;
  }
}

// --- the hero's price ---------------------------------------------------------

const range = $<HTMLInputElement>("#price");
const out = { yes: $("[data-yes]"), no: $("[data-no]"), sum: $("[data-sum]") };
let price = range ? clampPrice(Number(range.value) / 100) : P_DEFAULT;
let scene: SceneHandle | null = null;

function setPrice(p: number) {
  price = clampPrice(p);
  const r = readout(price);
  if (range) {
    if (range.value !== String(r.yesCents)) range.value = String(r.yesCents);
    range.setAttribute("aria-valuetext", r.valuetext);
    range.style.setProperty("--p", `${((r.yesCents - 5) / 90) * 100}%`);
  }
  if (out.yes) out.yes.textContent = r.yes;
  if (out.no) out.no.textContent = r.no;
  if (out.sum) out.sum.textContent = r.together;
  scene?.invalidate();
  if (root.classList.contains("no-scene")) showStill(price);
}

// --- the still poster -------------------------------------------------------------

// The still rendered at each of these prices (scripts/render-poster.mjs). Without the live seal,
// the poster swaps to the nearest as the price moves, so the picture and the numbers agree.
const STILLS = [5, 15, 25, 35, 45, 55, 65, 75, 85, 95];
const posterSource = $<HTMLSourceElement>(".seal-poster source");
const posterImg = $<HTMLImageElement>(".seal-poster img");
const posterSrcset = posterSource?.getAttribute("srcset") ?? "";
const posterSizes = posterSource?.getAttribute("sizes") ?? "";
let stillShown = 35;
function showStill(p: number) {
  const cents = Math.round(p * 100);
  const near = STILLS.reduce((a, b) => (Math.abs(b - cents) < Math.abs(a - cents) ? b : a));
  if (near === stillShown || !posterSource) return;
  stillShown = near;
  if (near === 35) {
    posterSource.srcset = posterSrcset;
    posterSource.sizes = posterSizes;
  } else {
    posterSource.srcset = `/poster/seal-${near}.webp`;
    posterSource.removeAttribute("sizes");
  }
  if (posterImg) posterImg.alt = posterAlt(near / 100);
}
const posterAlt = (p: number) => {
  const r = readout(p);
  return `The bronze seal split along its V-shaped seam: the verdigris wedge, YES at ${r.yes}, lifted from the bronze body, NO at ${r.no}.`;
};

if (range) {
  range.addEventListener("input", () => setPrice(Number(range.value) / 100));
  // Page Up / Page Down move the price by 0.10 (a native range steps by a tenth of its span).
  range.addEventListener("keydown", (e) => {
    if (e.key !== "PageUp" && e.key !== "PageDown") return;
    e.preventDefault();
    setPrice(Math.round(price * 100 + (e.key === "PageUp" ? 10 : -10)) / 100);
  });
  setPrice(price);
}

// --- header, menu, stamps -----------------------------------------------------

const header = $("[data-header]");
let solid = false;
function onScroll(y: number) {
  const next = y > 40;
  if (next !== solid && header) {
    solid = next;
    header.classList.toggle("is-solid", solid);
  }
  scene?.invalidate();
}

// --- where the hero seal sits -----------------------------------------------------------

// Wide screens: the seal sits right of its stage's centre by just enough that every headline line
// ends 0.15em short of its rim (the page's one grid break, the same at every width). The live
// scene reads the same number (heroDx), and landing.css moves the poster, its light pool and the
// readout by --hero-dx.
const wideHero = window.matchMedia("(min-width: 900px)");
const heroSeal = $(".hero-seal");
const heroStage = $("#seal-stage");
const heroLines = [...document.querySelectorAll<HTMLElement>(".hero-title .line > span")];
const outline = heroOutline(P_DEFAULT);
let heroDx = 0;
function fitHero() {
  if (!heroSeal || !heroStage) return;
  let dx = 0;
  if (wideHero.matches && heroLines.length > 0) {
    const em = parseFloat(getComputedStyle(heroLines[0]!).fontSize) || 16;
    // Each line's right end from its words, and its height from its mask, which the load
    // animation never moves (the words rise inside it).
    const lines = heroLines.map((l) => {
      const words = l.getBoundingClientRect();
      const mask = (l.parentElement ?? l).getBoundingClientRect();
      return { left: words.left, right: words.right, top: mask.top, bottom: mask.bottom };
    });
    dx = Math.round(heroShift(heroStage.getBoundingClientRect(), lines, 0.15 * em, P_DEFAULT, outline));
  }
  if (dx === heroDx && heroSeal.style.getPropertyValue("--hero-dx")) return;
  heroDx = dx;
  heroSeal.style.setProperty("--hero-dx", `${dx}px`);
  scene?.invalidate();
}
fitHero();
let fitFrame = 0;
const refit = () => {
  cancelAnimationFrame(fitFrame);
  fitFrame = requestAnimationFrame(fitHero);
};
if (heroSeal) new ResizeObserver(refit).observe(heroSeal);
wideHero.addEventListener("change", refit);
document.fonts?.ready.then(refit);

// --- the rise ------------------------------------------------------------------------------

// The seal rises only once there is a seal to show: when the poster has decoded (or, failing
// that, after a few seconds). Until then landing.css holds the rise at its first frame.
const posterReady = new Promise<void>((resolve) => {
  const done = () => {
    fitHero();
    root.classList.add("poster-ready");
    resolve();
  };
  const timer = setTimeout(done, 4000);
  const fonts = document.fonts ? Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 2500))]) : null;
  const img = posterImg ? (posterImg.complete ? Promise.resolve() : posterImg.decode()) : Promise.resolve();
  Promise.all([img.catch(() => undefined), fonts]).then(() => {
    clearTimeout(timer);
    done();
  });
});

const menu = $<HTMLDialogElement>("#menu");
const menuOpen = $<HTMLButtonElement>("[data-menu-open]");
menuOpen?.addEventListener("click", () => {
  if (!menu) return;
  menu.showModal();
  menuOpen.setAttribute("aria-expanded", "true");
});
menu?.addEventListener("close", () => menuOpen?.setAttribute("aria-expanded", "false"));
$("[data-menu-close]")?.addEventListener("click", () => menu?.close());
menu?.addEventListener("click", (e) => {
  if (e.target === menu || (e.target as Element).closest("a")) menu.close();
});

for (const el of document.querySelectorAll<HTMLElement>("[data-stamp]")) {
  const result = (el.dataset.result as Result | undefined) ?? null;
  const s = stampAt(
    { cutoff: Number(el.dataset.cutoff), claimDeadline: el.dataset.claim ? Number(el.dataset.claim) : null, result },
    Date.now(),
  );
  el.textContent = s.text;
  el.className = `stamp stamp--${s.tone}`;
}

// The strike: a narrow band of light crosses a primary button once when pressed.
document.addEventListener("pointerdown", (e) => {
  const btn = (e.target as Element).closest?.(".btn--primary");
  if (!btn || reduceMotion.matches) return;
  btn.classList.remove("is-striking");
  void (btn as HTMLElement).offsetWidth;
  btn.classList.add("is-striking");
});
document.addEventListener("animationend", (e) => {
  if (e.animationName === "strike") (e.target as Element).classList.remove("is-striking");
});

// --- reveals --------------------------------------------------------------------

const reveal = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      e.target.classList.add("is-in");
      reveal.unobserve(e.target);
    }
  },
  { rootMargin: "0px 0px -15% 0px" },
);
for (const el of document.querySelectorAll("[data-reveal]")) reveal.observe(el);

// --- smooth scroll ----------------------------------------------------------------

let lenis: Lenis | null = null;
function startLenis() {
  if (lenis || reduceMotion.matches) return;
  lenis = new Lenis({ lerp: 0.1, autoRaf: false });
  lenis.on("scroll", () => onScroll(window.scrollY));
}
function stopLenis() {
  lenis?.destroy();
  lenis = null;
}

for (const a of document.querySelectorAll<HTMLAnchorElement>("[data-scroll-to]")) {
  a.addEventListener("click", (e) => {
    const target = document.getElementById(a.dataset.scrollTo!);
    if (!target) return;
    e.preventDefault();
    // From the menu: close it first, since closing a dialog hands focus back to its opener.
    if (menu?.open && menu.contains(a)) menu.close();
    history.replaceState(null, "", `#${target.id}`);
    // The header's height is left clear once, by scroll-padding-top (landing.css), which Lenis and
    // scrollIntoView both honour.
    if (lenis) lenis.scrollTo(target);
    else target.scrollIntoView({ behavior: reduceMotion.matches ? "auto" : "smooth" });
    target.focus({ preventScroll: true });
  });
}

window.addEventListener("scroll", () => onScroll(window.scrollY), { passive: true });
onScroll(window.scrollY);

// --- the seal -------------------------------------------------------------------------

const chapters = $("#chapters");

function fallBack() {
  scene?.dispose();
  scene = null;
  root.classList.remove("scene", "seal-live");
  root.classList.add("no-scene");
  showStill(price);
}

let looping = false;
function tick(now: number) {
  lenis?.raf(now);
  scene?.frame(now);
  if (lenis || scene) requestAnimationFrame(tick);
  else looping = false;
}
function loop() {
  if (looping) return;
  looping = true;
  requestAnimationFrame(tick);
}

async function startSeal() {
  const labelLayer = $(".seal-labels");
  if (!heroStage || !labelLayer) return fallBack();
  root.classList.add("scene");
  try {
    // Building the seal keeps the main thread busy for a moment: let the web fonts swap in
    // before it starts, so the swap never lands late (the poster holds the stage meanwhile).
    const [{ startScene }] = await Promise.all([
      import("./scene/controller"),
      document.fonts ? Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 2500))]) : null,
    ]);
    // Let the poster finish rising before the live seal takes its place.
    const rise = posterReady.then(() => new Promise((r) => setTimeout(r, 1250)));
    const handle = await startScene(
      {
        heroStage,
        heroShift: () => heroDx,
        settleStage: $("#settle-stage"),
        chapters,
        labelLayer,
        voidNote: $("[data-void-note]"),
        heroReadout: [...document.querySelectorAll<HTMLElement>(".readout-line, .readout-hint")],
      },
      { get: () => price, set: setPrice },
      fallBack,
    );
    await rise;
    if (!root.classList.contains("scene")) return handle.dispose();
    scene = handle;
    loop();
  } catch (err) {
    console.warn("Verdict: the 3D seal could not start; showing the still.", err);
    fallBack();
  }
}

function applyMotionPreference() {
  if (reduceMotion.matches) {
    stopLenis();
    fallBack();
    return;
  }
  startLenis();
  loop();
  if (!scene && hasWebGL()) {
    root.classList.remove("no-scene");
    void startSeal();
  } else if (!scene) fallBack();
}

if (new URLSearchParams(location.search).has("poster")) {
  // scripts/render-poster.mjs renders the stills from the real scene through this hook.
  void import("./scene/controller").then(({ renderPosters }) => {
    (window as unknown as { verdictPosters: typeof renderPosters }).verdictPosters = renderPosters;
  });
} else {
  applyMotionPreference();
  reduceMotion.addEventListener("change", applyMotionPreference);
}
