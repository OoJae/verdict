// Draws the brand's raster files into landing/public/ with headless Chrome:
//
//   icon-512.png           the mark on ink, inside the safe zone of a maskable icon
//   apple-touch-icon.png   the same at 180 px
//   og.png                 the link preview (1200 × 630): the thesis, the mark and the wordmark
//   mark-lockup-on-dark.png, mark-lockup-on-light.png
//                          the lockup with its clear space, on each ground
//
// Everything comes from frontend/brand: the colours and the grain from
// tokens.css, the mark from its SVG files, the type from the self-hosted font
// packages. Change a value there and run this again:
//
//   node scripts/render-brand.mjs
//
// It needs playwright-core and an installed Chrome (or Playwright's own
// Chromium). This package does not depend on playwright-core; point
// PLAYWRIGHT_CORE at an install of it (its index.mjs, or a directory holding
// it) when it is not resolvable from here.

import { mkdirSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const frontend = join(here, "..");
const brand = join(frontend, "brand");
const out = join(frontend, "landing", "public");
const modules = join(frontend, "node_modules");

async function loadPlaywright() {
  const spec = process.env.PLAYWRIGHT_CORE ?? "playwright-core";
  let target = spec;
  if (existsSync(spec)) target = pathToFileURL(statSync(spec).isDirectory() ? join(spec, "index.mjs") : spec).href;
  try {
    return await import(target);
  } catch (e) {
    console.error(`render-brand: cannot load playwright-core from "${spec}". Set PLAYWRIGHT_CORE to its index.mjs.`);
    throw e;
  }
}

// ------------------------------------------------------------------ tokens

const tokensCss = readFileSync(join(brand, "tokens.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
function block(selector) {
  const start = tokensCss.indexOf(`${selector} {`);
  const body = tokensCss.slice(tokensCss.indexOf("{", start) + 1, tokensCss.indexOf("}", start));
  return Object.fromEntries([...body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}
const dark = block(":root");
const light = { ...dark, ...block(':root[data-theme="light"]') };

// ------------------------------------------------------------------ fonts and mark

const font = (rel) => `url(data:font/woff2;base64,${readFileSync(join(modules, rel)).toString("base64")}) format("woff2")`;
const FONTS = `
@font-face { font-family: "Bodoni Moda Variable"; font-style: normal; font-weight: 400 900;
  src: ${font("@fontsource-variable/bodoni-moda/files/bodoni-moda-latin-opsz-normal.woff2")}; }
@font-face { font-family: "Bodoni Moda Variable"; font-style: italic; font-weight: 400 900;
  src: ${font("@fontsource-variable/bodoni-moda/files/bodoni-moda-latin-opsz-italic.woff2")}; }
@font-face { font-family: "IBM Plex Mono"; font-style: normal; font-weight: 400;
  src: ${font("@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2")}; }
@font-face { font-family: "IBM Plex Mono"; font-style: normal; font-weight: 500;
  src: ${font("@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-500-normal.woff2")}; }
`;

let masks = 0;
/** One of the mark's SVG files, inline, with its mask renamed so several can share a page. */
function mark(file, size) {
  const id = `seam-${++masks}`;
  return readFileSync(join(brand, file), "utf8")
    .replace(/<title>[^<]*<\/title>/, "")
    .replace('id="seam"', `id="${id}"`)
    .replace("url(#seam)", `url(#${id})`)
    .replace("<svg ", `<svg width="${size}" height="${size}" aria-hidden="true" `);
}

const BASE = `
${FONTS}
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { width: 100%; height: 100%; }
body { position: relative; overflow: hidden; -webkit-font-smoothing: antialiased; }
svg { display: block; }
.grain::after { content: ""; position: absolute; inset: 0; background-image: ${dark.grain}; opacity: ${dark["grain-opacity"]}; pointer-events: none; }
.wordmark { font-family: "Bodoni Moda Variable", serif; font-style: italic; font-weight: 500;
  font-variation-settings: "opsz" 96; letter-spacing: -0.01em; line-height: 1;
  font-size: calc(var(--h) * 0.62 / var(--cap, 0.75)); text-box: trim-both cap alphabetic; white-space: nowrap; }
.lockup { display: inline-flex; align-items: center; gap: calc(var(--h) * 0.35); }
.label { font-family: "IBM Plex Mono", monospace; font-weight: 500; text-transform: uppercase; letter-spacing: 0.1em; }
`;

const page = (body, css, extra = "") =>
  `<!doctype html><html><head><meta charset="utf-8"><style>${BASE}${css}</style></head><body class="${extra}">${body}</body></html>`;

// ------------------------------------------------------------------ the files

function icon(size) {
  const m = Math.round(size * 0.6);
  return {
    width: size,
    height: size,
    html: page(`<div class="c">${mark("mark-on-dark.svg", m)}</div>`, `body { background: ${dark.ink}; } .c { position: absolute; inset: 0; display: grid; place-items: center; }`),
  };
}

function lockup(theme) {
  const p = theme === "dark" ? dark : light;
  const h = 200;
  return {
    width: null,
    height: h * 2,
    html: page(
      `<div class="wrap"><span class="lockup" style="--h:${h}px">${mark(theme === "dark" ? "mark-on-dark.svg" : "mark-on-light.svg", h)}<span class="wordmark">Verdict</span></span></div>`,
      `body { background: ${p.ink}; color: ${p.vellum}; } .wrap { display: inline-block; padding: ${h / 2}px; }`,
    ),
    fit: ".wrap",
  };
}

function og() {
  // A 64-unit grid behind the large mark, as on the brand sheet's plate.
  const grid = Array.from({ length: 9 }, (_, i) => i * 8)
    .map((v) => `<line x1="${v}" y1="0" x2="${v}" y2="64"/><line x1="0" y1="${v}" x2="64" y2="${v}"/>`)
    .join("");
  return {
    width: 1200,
    height: 630,
    html: page(
      `<header class="top"><span class="lockup" style="--h:44px">${mark("mark-on-dark.svg", 44)}<span class="wordmark">Verdict</span></span></header>
       <h1 class="thesis"><span>One unit.</span><span>Two answers.</span><span>One <em>verdict.</em></span></h1>
       <figure class="plate"><svg class="grid" viewBox="0 0 64 64" width="404" height="404">${grid}<path class="seam" d="M8.13 0 L32 52 L55.87 0"/></svg>${mark("mark-on-dark.svg", 404)}</figure>
       <footer class="foot"><span class="label">Conditional-token markets on Cardano · preprod</span><span class="label url">verdict-cardano.vercel.app</span></footer>`,
      `body { background: ${dark.ink}; color: ${dark.vellum}; }
       .top { position: absolute; left: 80px; top: 64px; }
       .thesis { position: absolute; left: 76px; top: 168px; display: grid; font-family: "Bodoni Moda Variable", serif;
         font-weight: 460; font-variation-settings: "opsz" 96; font-size: 92px; line-height: 0.98; letter-spacing: -0.025em; }
       .thesis em { font-style: italic; }
       .plate { position: absolute; right: 80px; top: 64px; width: 404px; height: 404px; }
       .plate > svg { position: absolute; inset: 0; }
       .grid line { stroke: ${dark.rule}; stroke-width: 1; vector-effect: non-scaling-stroke; }
       .grid .seam { fill: none; stroke: ${dark.edge}; stroke-width: 1; stroke-dasharray: 3 5; vector-effect: non-scaling-stroke; }
       .foot { position: absolute; left: 80px; right: 80px; bottom: 56px; display: flex; justify-content: space-between;
         padding-top: 22px; border-top: 1px solid ${dark.rule}; font-size: 15px; color: ${dark.ash}; }
       .url { text-transform: none; letter-spacing: 0.02em; }`,
      "grain",
    ),
  };
}

const FILES = {
  "icon-512.png": icon(512),
  "apple-touch-icon.png": icon(180),
  "og.png": og(),
  "mark-lockup-on-dark.png": lockup("dark"),
  "mark-lockup-on-light.png": lockup("light"),
};

// ------------------------------------------------------------------ render

const { chromium } = await loadPlaywright();
let browser;
try {
  browser = await chromium.launch({ channel: "chrome", headless: true });
} catch {
  browser = await chromium.launch({ headless: true });
}
try {
  mkdirSync(out, { recursive: true });
  for (const [name, f] of Object.entries(FILES)) {
    const tab = await browser.newPage({ viewport: { width: f.width ?? 1600, height: f.height }, deviceScaleFactor: 1 });
    await tab.setContent(f.html, { waitUntil: "load" });
    // Set the wordmark's capitals from the font's measured cap height (DESIGN.md: 0.62 of the mark's height).
    await tab.evaluate(async () => {
      await document.fonts.ready;
      const ctx = document.createElement("canvas").getContext("2d");
      ctx.font = 'italic 500 100px "Bodoni Moda Variable"';
      const cap = ctx.measureText("H").actualBoundingBoxAscent / 100;
      if (cap > 0.4 && cap < 0.9) document.documentElement.style.setProperty("--cap", String(cap));
      await document.fonts.ready;
    });
    let png;
    if (f.fit) {
      const box = await tab.locator(f.fit).boundingBox();
      png = await tab.screenshot({ clip: { x: 0, y: 0, width: Math.ceil(box.width), height: Math.ceil(box.height) } });
    } else {
      png = await tab.screenshot();
    }
    writeFileSync(join(out, name), png);
    console.log(`render-brand: ${join("landing", "public", name)} (${png.length} bytes)`);
    await tab.close();
  }
} finally {
  await browser.close();
}
