// The landing page. Static HTML carries every word and number; this adds the
// motion and the live seal:
// - the hero's price (the range input, the readout, the seal's seam);
// - Lenis smooth scrolling and the #settle scroll scene, unless the visitor
//   prefers reduced motion;
// - the WebGL seal, loaded after the page is up, with the still poster as its
//   stand-in until then and its fallback without WebGL or with reduced motion;
// - reveals near the viewport, the header bar, the phone menu, the stamps.

import "../brand/tokens.css";
import "../brand/fonts.ts";
import "lenis/dist/lenis.css";
import "./landing.css";

import Lenis from "lenis";
import { clampPrice, P_DEFAULT, readout } from "./price";
import type { SceneHandle } from "./scene/controller";
import { stampAt, type Result } from "./stamp";

const root = document.documentElement;
root.classList.add("js");

const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);

function hasWebGL(): boolean {
  try {
    const c = document.createElement("canvas");
    const gl = c.getContext("webgl2") ?? c.getContext("webgl");
    // Hand the probe's context straight back: browsers allow only a few at once.
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
    return !!gl;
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
}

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

const headerHeight = () => header?.getBoundingClientRect().height ?? 0;
for (const a of document.querySelectorAll<HTMLAnchorElement>("[data-scroll-to]")) {
  a.addEventListener("click", (e) => {
    const target = document.getElementById(a.dataset.scrollTo!);
    if (!target) return;
    e.preventDefault();
    history.replaceState(null, "", `#${target.id}`);
    if (lenis) lenis.scrollTo(target, { offset: -headerHeight() });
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
  const heroStage = $("#seal-stage");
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
    const rise = new Promise((r) => setTimeout(r, 1250));
    const handle = await startScene(
      {
        heroStage,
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
  // scripts/render-poster.mjs renders the still from the real scene through this hook.
  void import("./scene/controller").then(({ renderPoster }) => {
    (window as unknown as { verdictPoster: typeof renderPoster }).verdictPoster = renderPoster;
  });
} else {
  applyMotionPreference();
  reduceMotion.addEventListener("change", applyMotionPreference);
}
