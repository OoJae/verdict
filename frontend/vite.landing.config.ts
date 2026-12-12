// The landing page and the brand sheet: their own small build, separate from
// the app. Every landing/*.html becomes a page at the site root, so "/" is
// landing/index.html and "/brand" is landing/brand.html; the app builds
// afterwards into dist/app (vite.config.ts) and does not empty this output.
//
// The page's numbers and markets come from the committed records at build
// time: the plugin below reads deployments/ and reports/attacks/, hands them
// to landing/content.ts, and writes the results into the HTML, so the page
// reads correctly before (and without) any script.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { buildContent, fillTemplate, type Records } from "./landing/content";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const repo = (p: string) => here(`../${p}`);

const readJson = (file: string): unknown => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);

/** The committed sources the page is built from (the same ones scripts/gen-readme.mjs reads). */
export function readRecords(): Records {
  const attacksDir = repo("reports/attacks");
  const attackFiles: Record<string, unknown> = {};
  if (existsSync(attacksDir)) {
    for (const f of readdirSync(attacksDir).filter((n) => n.endsWith(".json")).sort()) {
      attackFiles[f] = readJson(`${attacksDir}/${f}`);
    }
  }
  const text = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
  return {
    stage: readJson(repo("deployments/preprod.stage.json")),
    disputeDemo: readJson(repo("deployments/preprod.dispute-demo.json")),
    dispute: readJson(repo("deployments/preprod.dispute.json")),
    attestor: readJson(repo("deployments/preprod.attestor.json")),
    attackFiles,
    aikenToml: text(repo("on-chain/aiken.toml")),
    frontendPackage: readJson(here("./package.json")),
  };
}

/** Fills {{ name }} placeholders in the landing pages from the records. */
function landingContent(): Plugin {
  return {
    name: "verdict-landing-content",
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        if (!html.includes("{{")) return html;
        return fillTemplate(html, buildContent(readRecords()), Date.now());
      },
    },
  };
}

/**
 * Preloads the Latin files of the faces the landing's opening screen sets (Bodoni roman and
 * italic for the headline, Public Sans for the text, Plex Mono 500 for the labels), so they
 * usually arrive before the page paints and the fallback-to-web-font swap does not move the hero.
 * Build only: the hashed file names exist once the bundle does.
 */
function preloadFonts(): Plugin {
  const wanted = [
    /^assets\/bodoni-moda-latin-opsz-normal-[\w-]+\.woff2$/,
    /^assets\/bodoni-moda-latin-opsz-italic-[\w-]+\.woff2$/,
    /^assets\/public-sans-latin-wght-normal-[\w-]+\.woff2$/,
    /^assets\/ibm-plex-mono-latin-500-normal-[\w-]+\.woff2$/,
  ];
  return {
    name: "verdict-landing-font-preload",
    transformIndexHtml: {
      order: "post",
      handler(_html, ctx) {
        if (!ctx.bundle || !ctx.filename.endsWith("index.html")) return;
        // In the order of `wanted`, so two builds of one tree write the same HTML.
        const names = Object.keys(ctx.bundle);
        const files = wanted.flatMap((re) => names.filter((f) => re.test(f)).sort());
        if (files.length !== wanted.length) throw new Error(`font preload: expected ${wanted.length} files, found ${files.join(", ")}`);
        return files.map((f) => ({
          tag: "link",
          attrs: { rel: "preload", as: "font", type: "font/woff2", href: `/${f}`, crossorigin: "" },
          injectTo: "head" as const,
        }));
      },
    },
  };
}

const pages = Object.fromEntries(
  readdirSync(here("./landing"))
    .filter((f) => f.endsWith(".html"))
    .sort()
    .map((f) => [f.replace(/\.html$/, ""), here(`./landing/${f}`)]),
);

export default defineConfig({
  root: "landing",
  publicDir: "public",
  base: "/",
  plugins: [landingContent(), preloadFonts()],
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: { input: pages },
    // three.js arrives in one lazy chunk (about 140 KB gzipped) after the page is up.
    chunkSizeWarningLimit: 600,
  },
  esbuild: { target: "es2022" },
  server: {
    port: 5174,
    strictPort: true,
    fs: {
      allow: [here("./landing"), here("./brand"), here("./node_modules"), repo("deployments"), repo("reports"), repo("README.md")],
    },
  },
  preview: { port: 4174 },
});
