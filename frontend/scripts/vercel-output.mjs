// Packs a finished build for Vercel (Build Output API v3) into .vercel/output:
// all of dist/ as static files (the landing page and its assets, the brand
// sheet, the app under app/, and the landing's public files at the root) and
// the chain proxy as one function, with the routes and headers of
// hosting.mjs. Then, from frontend/:
//
//   VITE_BLOCKFROST_URL=/chain npm run build
//   node scripts/vercel-output.mjs && vercel deploy --prebuilt --prod
//
// The provider URL is the project's DEMETER_URL environment variable on
// Vercel; it is in neither the build nor this repository. The proxy's
// firewall rule is described at the top of chain-proxy.mjs.

import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { vercelRoutes } from "../hosting.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const out = join(root, ".vercel", "output");
// The pages the routes send visitors to (hosting.mjs), and the two asset trees.
const required = ["index.html", "brand.html", "assets", join("app", "index.html"), join("app", "assets")];
const absent = required.filter((p) => !existsSync(join(dist, p)));
if (absent.length > 0) {
  console.error(`vercel-output: run the build before this (dist/ lacks ${absent.join(", ")})`);
  process.exit(1);
}

rmSync(out, { recursive: true, force: true });
cpSync(dist, join(out, "static"), { recursive: true });
const copied = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;
if (copied(join(out, "static")) !== copied(dist)) {
  console.error("vercel-output: the static copy differs from dist/");
  process.exit(1);
}

const fn = join(out, "functions", "proxy.func");
mkdirSync(fn, { recursive: true });
cpSync(join(root, "chain-proxy.mjs"), join(fn, "chain-proxy.mjs"));
// Vercel sets X-Forwarded-For to the address it sees, replacing any value the
// client sent, so the proxy may count clients by it.
writeFileSync(
  join(fn, "index.mjs"),
  `import { handleChain } from "./chain-proxy.mjs";
export default async (req, res) => {
  if (!(await handleChain(req, res, { trustForwarded: true, koios: "ogmios" }))) res.writeHead(404).end();
};
`,
);
writeFileSync(
  join(fn, ".vc-config.json"),
  JSON.stringify({ runtime: "nodejs22.x", handler: "index.mjs", launcherType: "Nodejs", shouldAddHelpers: false, maxDuration: 30 }, null, 2),
);
await (await import("./vercel-api.mjs")).buildApiFunction(join(out, "functions"));
writeFileSync(join(out, "config.json"), JSON.stringify({ version: 3, routes: vercelRoutes() }, null, 2));
console.log(`vercel-output: ${out} (${copied(join(out, "static"))} static files)`);
