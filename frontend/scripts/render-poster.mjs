// Renders the landing hero's still from the real 3D scene into
// landing/public/seal-poster.webp and seal-poster.png: the image shown before
// the live seal starts, and instead of it without WebGL or with reduced motion.
//
//   npx vite build -c vite.landing.config.ts
//   PLAYWRIGHT_CORE=/path/to/playwright-core/index.mjs node scripts/render-poster.mjs
//   npx vite build -c vite.landing.config.ts   # again, to ship the new still
//
// It serves the built landing page (dist/), opens it with ?poster in headless
// Chrome (SwiftShader when there is no GPU) and calls the page's
// verdictPoster(size) hook, which renders the hero's pose at rest into a
// square canvas with a transparent background. Playwright is not a dependency
// of this package: PLAYWRIGHT_CORE names the playwright-core entry to import.
// POSTER_ANGLE picks Chrome's GL backend (default swiftshader, which runs
// anywhere; metal, d3d11 or vulkan use the machine's GPU).

import { createReadStream, existsSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const dist = here("../dist");
const out = here("../landing/public");
const SIZE = Number(process.env.POSTER_SIZE ?? 1000);
const PNG_SIZE = Number(process.env.POSTER_PNG_SIZE ?? 640);
const QUALITY = Number(process.env.POSTER_QUALITY ?? 0.75);

if (!process.env.PLAYWRIGHT_CORE) {
  console.error("Set PLAYWRIGHT_CORE to the path of playwright-core's index.mjs.");
  process.exit(1);
}
if (!existsSync(join(dist, "index.html"))) {
  console.error("Build the landing page before this: npx vite build -c vite.landing.config.ts");
  process.exit(1);
}

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp" };
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^\/+/, "");
  let file = join(dist, path || "index.html");
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  if (!file.startsWith(dist) || !existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const { port } = server.address();

const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
const browser = await chromium.launch({
  channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome",
  headless: true,
  args: ["--use-gl=angle", `--use-angle=${process.env.POSTER_ANGLE ?? "swiftshader"}`, "--enable-unsafe-swiftshader"],
});
try {
  const page = await browser.newPage({ viewport: { width: 800, height: 800 } });
  page.on("console", (m) => m.type() === "error" && console.error("page:", m.text()));
  await page.goto(`http://127.0.0.1:${port}/?poster`, { waitUntil: "networkidle" });
  await page.waitForFunction(() => typeof window.verdictPoster === "function", null, { timeout: 30_000 });
  const { webp, png } = await page.evaluate(async ([size, pngSize, quality]) => {
    const shot = await window.verdictPoster(size, quality);
    // The PNG is the fallback for browsers without WebP: smaller, to keep it light.
    const img = new Image();
    img.src = shot.png;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = c.height = pngSize;
    const ctx = c.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, pngSize, pngSize);
    return { webp: shot.webp, png: c.toDataURL("image/png") };
  }, [SIZE, PNG_SIZE, QUALITY]);
  if (!webp.startsWith("data:image/webp")) throw new Error("this browser did not encode WebP");
  const save = (name, url) => {
    const bytes = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
    writeFileSync(join(out, name), bytes);
    console.log(`${name}: ${(bytes.length / 1024).toFixed(0)} KB`);
  };
  save("seal-poster.webp", webp);
  save("seal-poster.png", png);
} finally {
  await browser.close();
  server.close();
}
