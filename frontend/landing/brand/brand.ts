// The brand sheet (/brand). Its swatches, contrast ratios, type sizes and
// motion values are read from the brand's own files (frontend/brand) as the
// page loads, so the sheet shows what the product uses. Only transform and
// opacity animate; with reduced motion there is no smooth scroll, no strike,
// and every entrance is a short fade or nothing.

import "../../brand/fonts.ts";
import "../../brand/tokens.css";
import "./brand.css";

import Lenis from "lenis";

import tokensSource from "../../brand/tokens.css?raw";
import markOnDark from "../../brand/mark-on-dark.svg?raw";
import markOnLight from "../../brand/mark-on-light.svg?raw";
import markMono from "../../brand/mark-mono.svg?raw";
import { MARK_OUTER, MARK_SEAM, MARK_SEAM_WIDTH, MARK_VIEWBOX, MARK_WEDGE } from "../../brand/mark.ts";

const root = document.documentElement;
const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
const still = () => reduced.matches;
const $ = <T extends Element = HTMLElement>(sel: string, scope: ParentNode = document) => scope.querySelector<T>(sel);
const $$ = <T extends Element = HTMLElement>(sel: string, scope: ParentNode = document) => [...scope.querySelectorAll<T>(sel)];

// ---------------------------------------------------------------- tokens

type Palette = Record<string, string>;

/** The custom properties declared in the earliest `selector { … }` block of tokens.css. */
function tokenBlock(selector: string): Palette {
  const css = tokensSource.replace(/\/\*[\s\S]*?\*\//g, "");
  const start = css.indexOf(`${selector} {`);
  if (start < 0) return {};
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
  const out: Palette = {};
  for (const m of body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

const CHAMBER = tokenBlock(":root");
const VELLUM = { ...CHAMBER, ...tokenBlock(':root[data-theme="light"]') };

/** Gives an element one palette's colours, whatever the page's own theme. */
function applyPalette(el: HTMLElement, palette: Palette, scheme: "dark" | "light") {
  for (const name of COLOUR_TOKENS) if (palette[name]) el.style.setProperty(`--${name}`, palette[name]);
  for (const name of ["verdigris-ink", "verdigris-wash", "ochre-wash", "cinnabar-wash", "shadow", "grain-opacity"]) {
    if (palette[name]) el.style.setProperty(`--${name}`, palette[name]);
  }
  el.style.colorScheme = scheme;
}

// ---------------------------------------------------------------- colour maths (WCAG 2.x)

function rgb(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function luminance(hex: string): number {
  const c = rgb(hex);
  if (!c) return NaN;
  const [r, g, b] = c.map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

// ---------------------------------------------------------------- the mark, inline

let uid = 0;
type MarkKind = "mono" | "theme" | "recolour";

/** The mark as inline SVG: in currentColor, in the surrounding palette, or (to show what not to do) with an ochre wedge. */
function markSvg(kind: MarkKind): string {
  const id = `mk-${++uid}`;
  const [outer, wedge] =
    kind === "mono" ? ["currentColor", "currentColor"] : kind === "theme" ? ["var(--vellum)", "var(--verdigris)"] : ["var(--vellum)", "var(--ochre)"];
  return (
    `<svg viewBox="${MARK_VIEWBOX}" aria-hidden="true" focusable="false"><defs><mask id="${id}" maskUnits="userSpaceOnUse">` +
    `<rect width="64" height="64" fill="#fff"/><path d="${MARK_SEAM}" fill="none" stroke="#000" stroke-width="${MARK_SEAM_WIDTH}" stroke-linejoin="miter" stroke-miterlimit="8"/>` +
    `</mask></defs><g mask="url(#${id})"><path d="${MARK_OUTER}" style="fill:${outer}"/><path d="${MARK_WEDGE}" style="fill:${wedge}"/></g></svg>`
  );
}

function fillMarkSlots(scope: ParentNode = document) {
  for (const slot of $$("[data-mark]", scope)) {
    if (slot.childElementCount > 0) continue;
    slot.innerHTML = markSvg((slot.dataset.mark as MarkKind) ?? "theme");
  }
}

/** The seam's geometry, from mark.ts: its apex below the centre and the angle between its arms. */
function seamGeometry() {
  const n = (MARK_SEAM.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
  const [x0, y0, ax, ay] = n;
  const half = Math.atan2(Math.abs(ax - x0), Math.abs(ay - y0));
  return { apexBelowCentre: Math.round(ay - 32), angle: Math.round((2 * half * 180) / Math.PI), dx: ax - x0, dy: ay - y0, ax, ay, x0, y0 };
}

// ---------------------------------------------------------------- the plate (the sheet's one moment)

function buildPlate() {
  const plate = $("[data-plate]");
  const svg = $<SVGSVGElement>("[data-plate-svg]");
  if (!plate || !svg) return;
  const g = seamGeometry();
  const len = Math.hypot(g.dx, g.dy);
  const [ux, uy] = [g.dx / len, g.dy / len]; // left arm, pointing down to the apex
  // The seam's centre line, run out to the top of the square.
  const t0 = g.ay / uy;
  const topL = [g.ax - ux * t0, 0];
  const topR = [g.ax + ux * t0, 0];
  // The angle arc at the apex.
  const r = 9;
  const arcL = [g.ax - ux * r, g.ay - uy * r];
  const arcR = [g.ax + ux * r, g.ay - uy * r];
  // The seam's width, measured across the right arm, inside the seal.
  const tm = 0.3 * len;
  const mid = [64 - g.x0 - ux * tm, g.y0 + uy * tm];
  const perp = [uy, ux];
  const w = MARK_SEAM_WIDTH / 2;
  const tickA = [mid[0] - perp[0] * w, mid[1] - perp[1] * w];
  const tickB = [mid[0] + perp[0] * w, mid[1] + perp[1] * w];
  const f = (p: number[]) => `${p[0].toFixed(2)} ${p[1].toFixed(2)}`;
  const grid = Array.from({ length: 9 }, (_, i) => i * 8)
    .map((v) => `<line x1="${v}" y1="0" x2="${v}" y2="64"/><line x1="0" y1="${v}" x2="64" y2="${v}"/>`)
    .join("");
  const radiusEnd = [32 + 28 * Math.cos(Math.PI / 6), 32 + 28 * Math.sin(Math.PI / 6)];

  svg.insertAdjacentHTML(
    "beforeend",
    `<defs><mask id="plate-seam" maskUnits="userSpaceOnUse"><rect width="64" height="64" fill="#fff"/>` +
      `<path d="${MARK_SEAM}" fill="none" stroke="#000" stroke-width="${MARK_SEAM_WIDTH}" stroke-linejoin="miter" stroke-miterlimit="8"/></mask></defs>` +
      `<g class="pl-grid" data-plate-part="grid">${grid}</g>` +
      `<path class="pl-centre-line" data-plate-part="centre" d="M${f(topL)} L${g.ax} ${g.ay} L${f(topR)}"/>` +
      `<g class="pl-piece pl-body" data-plate-part="body"><g mask="url(#plate-seam)"><path d="${MARK_OUTER}"/></g></g>` +
      `<g class="pl-piece pl-wedge" data-plate-part="wedge"><g mask="url(#plate-seam)"><path d="${MARK_WEDGE}"/></g></g>` +
      `<g class="pl-construct" data-plate-part="construct">` +
      `<circle cx="32" cy="32" r="28"/>` +
      `<path d="M30 32 H34 M32 30 V34"/>` +
      `<line x1="32" y1="32" x2="${radiusEnd[0].toFixed(2)}" y2="${radiusEnd[1].toFixed(2)}"/>` +
      `<path d="M${f(arcL)} A${r} ${r} 0 0 1 ${f(arcR)}"/>` +
      `<circle class="pl-dot" cx="${g.ax}" cy="${g.ay}" r="0.9"/>` +
      `<line class="pl-tick" x1="${tickA[0].toFixed(2)}" y1="${tickA[1].toFixed(2)}" x2="${tickB[0].toFixed(2)}" y2="${tickB[1].toFixed(2)}"/>` +
      `</g>`,
  );
  for (const el of $$("[data-angle]")) el.textContent = `${g.angle}°`;
  for (const el of $$("[data-apex]")) el.textContent = String(g.apexBelowCentre);

  const toggles = $$<HTMLButtonElement>("[data-toggle]", plate);
  for (const btn of toggles) {
    btn.addEventListener("click", () => {
      const on = btn.getAttribute("aria-pressed") !== "true";
      btn.setAttribute("aria-pressed", String(on));
      plate.classList.toggle(`is-${btn.dataset.toggle}`, on);
      const label = btn.dataset.toggle === "part" ? (on ? "Close the seam" : "Part the seam") : on ? "Hide construction" : "Show construction";
      btn.textContent = label;
    });
  }
  strikePlate(plate);
}

/** The plate is drawn as construction, then the two pieces are struck into it and the construction lines withdraw. */
function strikePlate(plate: HTMLElement) {
  plate.classList.add("is-ready");
  if (still()) return;
  const ease = "cubic-bezier(0.16, 1, 0.3, 1)";
  const part = (name: string) => $<SVGElement>(`[data-plate-part="${name}"]`, plate);
  const play = (el: Element | null, frames: Keyframe[], delay: number, duration: number) =>
    el?.animate(frames, { duration, delay, easing: ease, fill: "backwards" });
  play(part("grid"), [{ opacity: 0 }, { opacity: 1 }], 100, 900);
  play(part("centre"), [{ opacity: 0 }, { opacity: 1 }], 250, 900);
  play(part("construct"), [{ opacity: 0 }, { opacity: 1, offset: 0.35 }, { opacity: 1, offset: 0.7 }, { opacity: 0 }], 200, 2000);
  play(part("body"), [{ opacity: 0, transform: "translateY(7px)" }, { opacity: 1, transform: "translateY(0)" }], 900, 1200);
  play(part("wedge"), [{ opacity: 0, transform: "translateY(-12px)" }, { opacity: 1, transform: "translateY(0)" }], 1000, 1200);
  $$(".plate__tag:not([data-construct])", plate).forEach((tag, i) => play(tag, [{ opacity: 0 }, { opacity: 1 }], 1700 + i * 80, 800));
  play($(".plate__caption", plate), [{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }], 1800, 900);
}

// ---------------------------------------------------------------- colour

const COLOUR_TOKENS = ["ink", "chamber", "chamber-2", "rule", "edge", "vellum", "ash", "verdigris", "ochre", "cinnabar"];
const ROLE: Record<string, string> = {
  ink: "Page ground",
  chamber: "Raised surfaces: cards, panels",
  "chamber-2": "Inputs, a surface on a surface",
  rule: "Hairlines: structure only",
  edge: "Borders of controls",
  vellum: "Primary text",
  ash: "Secondary text, labels",
  verdigris: "The one accent: link, focus, primary, YES",
  ochre: "Warning, the challenge window",
  cinnabar: "Error, dispute",
};
/** Text and control pairs, with the ratio each must reach (DESIGN.md: 5:1 for text, 3:1 for control borders). */
const PAIRS: [fg: string, bg: string, use: string, min: number][] = [
  ["vellum", "ink", "Primary text", 5],
  ["vellum", "chamber", "Text on a card", 5],
  ["ash", "ink", "Secondary text", 5],
  ["ash", "chamber-2", "A label in an input", 5],
  ["verdigris", "ink", "A link, the YES side", 5],
  ["verdigris-ink", "verdigris", "A primary button", 5],
  ["ochre", "chamber", "Challenge window", 5],
  ["cinnabar", "chamber", "Dispute, error", 5],
  ["edge", "ink", "A control's border", 3],
  ["edge", "chamber-2", "An input's border", 3],
];

function renderPalettes() {
  const host = $("[data-palettes]");
  if (!host) return;
  host.replaceChildren();
  const panels: [string, string, Palette, "dark" | "light"][] = [
    ["Chamber", "Dark · the default", CHAMBER, "dark"],
    ["Vellum", "Light · offered in the app", VELLUM, "light"],
  ];
  for (const [name, note, palette, scheme] of panels) {
    const panel = document.createElement("article");
    panel.className = "palette";
    applyPalette(panel, palette, scheme);
    const swatches = COLOUR_TOKENS.map(
      (t) =>
        `<li class="swatch"><span class="swatch__chip" style="background:${palette[t]}"></span>` +
        `<span class="swatch__hex">${palette[t].toUpperCase()}</span><span class="swatch__token">--${t}</span>` +
        `<span class="swatch__role">${ROLE[t]}</span></li>`,
    ).join("");
    const rows = PAIRS.map(([fg, bg, use, min]) => {
      const ratio = contrast(palette[fg], palette[bg]);
      const ok = ratio >= min;
      return (
        `<tr><td><span class="pair" style="color:${palette[fg]};background:${palette[bg]}">Aa</span></td>` +
        `<th scope="row">${use}<span class="pair__names"><span class="nowrap">--${fg}</span> on <span class="nowrap">--${bg}</span></span></th>` +
        `<td class="num"><span class="pair__ratio">${ratio.toFixed(2)}:1<span class="pair__verdict ${ok ? "is-ok" : "is-low"}">${ok ? "meets" : "below"} ${min}:1</span></span></td></tr>`
      );
    }).join("");
    panel.innerHTML =
      `<header class="palette__head"><h3 class="palette__name">${name}</h3><p class="label">${note}</p></header>` +
      `<ul class="swatches">${swatches}</ul>` +
      `<table class="pairs"><caption class="label">Contrast, computed from tokens.css</caption>` +
      `<thead><tr><th scope="col"><span class="sr-only">Sample</span></th><th scope="col" class="label">Pair</th><th scope="col" class="label num">Ratio and target</th></tr></thead>` +
      `<tbody>${rows}</tbody></table>`;
    host.append(panel);
  }
  const extra = document.createElement("ul");
  extra.className = "swatches swatches--material";
  extra.setAttribute("aria-label", "3D and illustration only");
  extra.innerHTML = ["bronze", "patina"]
    .map(
      (t) =>
        `<li class="swatch"><span class="swatch__chip" style="background:${CHAMBER[t]}"></span><span class="swatch__hex">${CHAMBER[t].toUpperCase()}</span>` +
        `<span class="swatch__token">--${t}</span><span class="swatch__role">3D seal and illustrations only</span></li>`,
    )
    .join("");
  host.append(extra);
}

// ---------------------------------------------------------------- type

function renderScale() {
  const list = $("[data-scale]");
  if (!list) return;
  const update = () => {
    for (const li of $$("li", list)) {
      const sample = $(".scale__sample", li);
      const px = $("[data-px]", li);
      if (sample && px) px.textContent = `${Math.round(parseFloat(getComputedStyle(sample).fontSize))} px`;
    }
    const vw = $("[data-viewport]");
    if (vw) vw.textContent = `At this width · ${window.innerWidth} px`;
  };
  update();
  let frame = 0;
  window.addEventListener("resize", () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(update);
  });
}

/** Bodoni Moda's cap height as a share of its size, so a lockup's capitals stand 0.62 of the mark's height. */
async function measureCap() {
  const font = 'italic 500 100px "Bodoni Moda Variable"';
  try {
    await document.fonts.load(font, "VH");
  } catch {
    return;
  }
  let cap = NaN;
  if (CSS.supports("text-box", "trim-both cap alphabetic")) {
    const probe = document.createElement("span");
    probe.className = "wordmark cap-probe";
    probe.textContent = "H";
    document.body.append(probe);
    cap = probe.getBoundingClientRect().height / parseFloat(getComputedStyle(probe).fontSize);
    probe.remove();
  } else {
    const ctx = document.createElement("canvas").getContext("2d");
    if (ctx) {
      ctx.font = font;
      cap = ctx.measureText("H").actualBoundingBoxAscent / 100;
    }
  }
  if (Number.isFinite(cap) && cap > 0.4 && cap < 0.9) root.style.setProperty("--cap", cap.toFixed(4));
  const readout = $("[data-build-readout]");
  if (readout && Number.isFinite(cap)) {
    readout.textContent = `Cap height of Bodoni Moda italic: ${cap.toFixed(3)} em, so the wordmark is set at ${(0.62 / cap).toFixed(3)} × the mark's height.`;
  }
  sizeLockups();
}

/** Lockups drawn at a given width (the 72 px minimum, for one): every part scales with the mark's height. */
function sizeLockups() {
  for (const el of $$("[data-width]")) {
    const target = Number(el.dataset.width);
    const h = parseFloat(getComputedStyle(el).getPropertyValue("--h")) || 24;
    const width = el.getBoundingClientRect().width;
    if (target > 0 && width > 0) el.style.setProperty("--h", `${((h * target) / width).toFixed(2)}px`);
  }
}

// ---------------------------------------------------------------- motion

function bezier(value: string): [number, number, number, number] | null {
  const m = /cubic-bezier\(([^)]+)\)/.exec(value);
  if (!m) return null;
  const n = m[1].split(",").map((v) => Number(v.trim()));
  return n.length === 4 && n.every(Number.isFinite) ? (n as [number, number, number, number]) : null;
}

function renderMotion() {
  const curves = $("[data-curves]");
  if (curves) {
    const items: [string, string][] = [
      ["ease-out", "Reveals, entrances, the strike and the stamp"],
      ["ease-inout", "State toggles: tabs, the plate's seam"],
    ];
    curves.innerHTML = items
      .map(([name, use]) => {
        const b = bezier(CHAMBER[name] ?? "");
        if (!b) return "";
        const [x1, y1, x2, y2] = b;
        const P = (x: number, y: number) => `${(8 + x * 104).toFixed(1)} ${(112 - y * 104).toFixed(1)}`;
        return (
          `<figure class="curve"><svg viewBox="0 0 120 120" aria-hidden="true">` +
          `<rect class="curve__frame" x="8" y="8" width="104" height="104"/>` +
          `<line class="curve__diag" x1="8" y1="112" x2="112" y2="8"/>` +
          `<path class="curve__handle" d="M${P(0, 0)} L${P(x1, y1)} M${P(1, 1)} L${P(x2, y2)}"/>` +
          `<circle class="curve__knob" cx="${P(x1, y1).split(" ")[0]}" cy="${P(x1, y1).split(" ")[1]}" r="2.2"/>` +
          `<circle class="curve__knob" cx="${P(x2, y2).split(" ")[0]}" cy="${P(x2, y2).split(" ")[1]}" r="2.2"/>` +
          `<path class="curve__line" d="M${P(0, 0)} C${P(x1, y1)} ${P(x2, y2)} ${P(1, 1)}"/></svg>` +
          `<figcaption><span class="swatch__token">--${name}</span><span class="curve__value">cubic-bezier(${b.join(", ")})</span>` +
          `<span class="swatch__role">${use}</span></figcaption></figure>`
        );
      })
      .join("");
  }
  const table = $("[data-durations] tbody");
  if (table) {
    const rows: [string, string][] = [
      ["dur-press", "Press"],
      ["dur-hover", "Hover, tabs, modals"],
      ["dur-route", "Route change"],
      ["dur-reveal", "Reveal"],
      ["dur-hero", "Hero, page load"],
      ["stagger", "Between siblings"],
    ];
    const longest = Math.max(...rows.map(([t]) => parseFloat(CHAMBER[t] ?? "0")));
    table.innerHTML = rows
      .map(([t, use]) => {
        const ms = parseFloat(CHAMBER[t] ?? "0");
        return (
          `<tr><th scope="row"><span class="swatch__token">--${t}</span><span class="swatch__role">${use}</span></th>` +
          `<td class="num">${ms} ms</td><td class="durations__bar"><span style="transform:scaleX(${(ms / longest).toFixed(3)})"></span></td></tr>`
        );
      })
      .join("");
  }
  for (const el of $$("[data-token]")) {
    const v = CHAMBER[(el.dataset.token ?? "").replace(/^--/, "")];
    if (v) el.textContent = v.replace(/ms$/, " ms");
  }
}

/** A primary button's strike: one band of light crosses it, once per click. */
function wireStrike() {
  document.addEventListener("click", (e) => {
    const btn = (e.target as Element | null)?.closest<HTMLElement>("[data-strike]");
    if (!btn || still() || btn.matches(":disabled")) return;
    btn.classList.remove("is-striking");
    void btn.offsetWidth;
    btn.classList.add("is-striking");
  });
  document.addEventListener("animationend", (e) => {
    const el = e.target as HTMLElement;
    if (e.animationName === "strike") el.classList.remove("is-striking");
  });
}

function playStamp() {
  const stamp = $("[data-stamp]");
  if (!stamp) return;
  if (still()) {
    stamp.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200 });
    return;
  }
  const strike = stamp.animate(
    [
      { opacity: 0, transform: "scale(1.5) rotate(-14deg)" },
      { opacity: 1, transform: "scale(1) rotate(0deg)" },
    ],
    { duration: 450, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
  );
  strike.finished
    .then(() => stamp.animate([{ transform: "none" }, { transform: "translateY(2px)" }, { transform: "none" }], { duration: 180, easing: "ease-out" }))
    .catch(() => {});
}

function playLines(lines: HTMLElement[], delay = 0) {
  lines.forEach((line, i) => {
    if (still()) {
      line.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, fill: "backwards" });
      return;
    }
    line.animate([{ transform: "translateY(105%)" }, { transform: "translateY(0)" }], {
      duration: 800,
      delay: delay + i * 80,
      easing: "cubic-bezier(0.16, 1, 0.3, 1)",
      fill: "backwards",
    });
  });
}

function wireDemos() {
  const reveal = $("[data-reveal-demo]");
  const playReveal = () => reveal && playLines($$(".line__in", reveal));
  for (const btn of $$<HTMLButtonElement>("[data-play]")) {
    btn.addEventListener("click", () => (btn.dataset.play === "stamp" ? playStamp() : playReveal()));
  }
  // Each demo plays once by itself when it comes into view.
  const once = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        once.unobserve(entry.target);
        if (entry.target.matches("[data-stamp-notice]")) playStamp();
        else playReveal();
      }
    },
    { rootMargin: "0px 0px -15% 0px" },
  );
  const notice = $("[data-stamp-notice]");
  if (notice) once.observe(notice);
  if (reveal) once.observe(reveal);
}

// ---------------------------------------------------------------- components

function renderKits() {
  const template = $<HTMLTemplateElement>("#kit");
  if (!template) return;
  for (const kit of $$("[data-kit]")) {
    const body = $(".kit__body", kit);
    if (!body) continue;
    body.append(template.content.cloneNode(true));
    applyPalette(kit, kit.dataset.kit === "light" ? VELLUM : CHAMBER, kit.dataset.kit === "light" ? "light" : "dark");
    fillMarkSlots(kit);
  }
  for (const group of $$(".tabs")) {
    const tabs = $$<HTMLButtonElement>(".tabs__tab", group);
    const bar = $(".tabs__bar", group);
    const select = (tab: HTMLButtonElement) => {
      for (const t of tabs) t.setAttribute("aria-pressed", String(t === tab));
      if (bar) {
        bar.style.setProperty("--x", `${tab.offsetLeft}px`);
        bar.style.setProperty("--w", String(tab.offsetWidth));
      }
    };
    for (const tab of tabs) tab.addEventListener("click", () => select(tab));
    const current = tabs.find((t) => t.getAttribute("aria-pressed") === "true") ?? tabs[0];
    if (current) {
      select(current);
      document.fonts.ready.then(() => select(tabs.find((t) => t.getAttribute("aria-pressed") === "true") ?? current));
    }
  }
}

// ---------------------------------------------------------------- downloads

function wireDownloads() {
  const files: Record<string, string> = { "mark-on-dark.svg": markOnDark, "mark-on-light.svg": markOnLight, "mark-mono.svg": markMono };
  for (const a of $$<HTMLAnchorElement>("[data-download]")) {
    const name = a.dataset.download ?? "";
    if (!files[name]) continue;
    a.href = URL.createObjectURL(new Blob([files[name]], { type: "image/svg+xml" }));
    a.download = name;
  }
}

// ---------------------------------------------------------------- page: header, reveals, scroll

function wireHeader() {
  const header = $("[data-header]");
  if (!header) return;
  let solid = false;
  const update = () => {
    const now = window.scrollY > 40;
    if (now !== solid) header.classList.toggle("is-solid", (solid = now));
  };
  update();
  window.addEventListener("scroll", update, { passive: true });
}

/** Section titles rise line by line once, when they are about 85% of the way into view. */
function wireReveals() {
  const titles = $$("[data-reveal]").filter((el) => el.getBoundingClientRect().top > window.innerHeight * 0.85);
  if (titles.length === 0) return;
  for (const el of titles) el.classList.add("is-waiting");
  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        io.unobserve(entry.target);
        const el = entry.target as HTMLElement;
        el.classList.remove("is-waiting");
        playLines($$(".line__in", el));
      }
    },
    { rootMargin: "0px 0px -15% 0px" },
  );
  for (const el of titles) io.observe(el);
}

function wireScroll() {
  if (still()) return;
  const lenis = new Lenis({ lerp: 0.1, autoRaf: true });
  const headerHeight = () => $("[data-header]")?.getBoundingClientRect().height ?? 0;
  document.addEventListener("click", (e) => {
    const a = (e.target as Element | null)?.closest<HTMLAnchorElement>('a[href^="#"]');
    const id = a?.getAttribute("href")?.slice(1);
    const target = id ? document.getElementById(id) : null;
    if (!a || !target || e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    lenis.scrollTo(target, { offset: id === "main" ? 0 : -headerHeight() - 16 });
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll: true });
    history.pushState(null, "", `#${id}`);
  });
  reduced.addEventListener("change", () => (still() ? lenis.destroy() : undefined));
}

// ---------------------------------------------------------------- start

for (const el of $$('[data-palette="light"]')) applyPalette(el, VELLUM, "light");
fillMarkSlots();
buildPlate();
renderPalettes();
renderScale();
renderMotion();
renderKits();
wireStrike();
wireDemos();
wireDownloads();
wireHeader();
wireReveals();
wireScroll();
void measureCap();
