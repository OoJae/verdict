// After both builds (npm run build): the app's font URLs point at /assets/<name>, the landing's
// copies (vite.config.ts, experimental.renderBuiltUrl). This checks that every font the app build
// wrote into dist/app/assets/ is in dist/assets/ with the same bytes, moves any the landing lacks,
// and removes the app's copies, so the site serves each font once.

import { existsSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../dist", import.meta.url));
const landing = join(dist, "assets");
const app = join(dist, "app", "assets");
if (!existsSync(landing) || !existsSync(app)) {
  console.error("dedupe-fonts: build the landing page and the app first (npm run build)");
  process.exit(1);
}

let removed = 0;
let moved = 0;
for (const name of readdirSync(app).filter((f) => /\.woff2?$/.test(f))) {
  const from = join(app, name);
  const to = join(landing, name);
  if (!existsSync(to)) {
    renameSync(from, to);
    moved++;
    continue;
  }
  if (!readFileSync(from).equals(readFileSync(to))) {
    console.error(`dedupe-fonts: ${name} differs between dist/assets and dist/app/assets`);
    process.exit(1);
  }
  rmSync(from);
  removed++;
}
// The app must name no font under /app/assets/ any more.
const pages = [join(dist, "app", "index.html"), ...readdirSync(app).filter((f) => /\.(css|js)$/.test(f)).map((f) => join(app, f))];
for (const file of pages) {
  const name = file.slice(dist.length + 1);
  const stray = /\/app\/assets\/[\w.-]+\.woff2?/.exec(readFileSync(file, "utf8"));
  if (stray) {
    console.error(`dedupe-fonts: ${name} still names ${stray[0]}`);
    process.exit(1);
  }
}
console.log(`dedupe-fonts: the app uses the landing's fonts (${removed} copies removed, ${moved} moved)`);
