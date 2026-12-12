// Packs a finished build for Vercel (Build Output API v3) into .vercel/output:
// dist/ as static files and the chain proxy as one function. Then, from
// frontend/:
//
//   VITE_BLOCKFROST_URL=/chain npm run build
//   node scripts/vercel-output.mjs && vercel deploy --prebuilt --prod
//
// The provider URL is the project's DEMETER_URL environment variable on
// Vercel; it is in neither the build nor this repository.

import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const out = join(root, ".vercel", "output");
if (!existsSync(join(dist, "index.html"))) {
  console.error("vercel-output: build first (dist/index.html is missing)");
  process.exit(1);
}

rmSync(out, { recursive: true, force: true });
cpSync(dist, join(out, "static"), { recursive: true });

const fn = join(out, "functions", "proxy.func");
mkdirSync(fn, { recursive: true });
cpSync(join(root, "chain-proxy.mjs"), join(fn, "chain-proxy.mjs"));
writeFileSync(
  join(fn, "index.mjs"),
  `import { handleChain } from "./chain-proxy.mjs";
export default async (req, res) => {
  if (!(await handleChain(req, res))) res.writeHead(404).end();
};
`,
);
writeFileSync(
  join(fn, ".vc-config.json"),
  JSON.stringify({ runtime: "nodejs22.x", handler: "index.mjs", launcherType: "Nodejs", shouldAddHelpers: false, maxDuration: 30 }, null, 2),
);
writeFileSync(
  join(out, "config.json"),
  JSON.stringify(
    {
      version: 3,
      routes: [
        { src: "/assets/(.*)", headers: { "cache-control": "public, max-age=31536000, immutable" }, continue: true },
        { src: "/(.*)", headers: { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" }, continue: true },
        { src: "/(chain|koios)/.*", dest: "/proxy" },
        { handle: "filesystem" },
        { src: "/.*", dest: "/index.html" },
      ],
    },
    null,
    2,
  ),
);
console.log(`vercel-output: ${out}`);
