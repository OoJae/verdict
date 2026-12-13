// Runs before `npm run dev`, `build`, `test` and `typecheck`.
//
// The app compiles the Verdict SDK from ../off-chain/src/verdict (see the
// alias in vite.config.ts). One file there is generated, not committed:
// off-chain/src/blueprint.generated.ts, which inlines ../blueprint/plutus.json
// and is written by the off-chain package's own generator. Run that generator
// when the file is missing or older than its inputs. It only needs Node, not
// the off-chain package's dependencies. Without a blueprint it writes a null
// placeholder; the app then derives script addresses from the deployment
// record and the reference scripts on chain. Curves and wADA have no
// reference script, so without a blueprint the app reads no curves and
// cannot build a wADA transaction (the root `just frontend` builds one first).

import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const generator = join(repo, "off-chain", "scripts", "bundle-blueprint.mjs");
const generated = join(repo, "off-chain", "src", "blueprint.generated.ts");
const blueprint = join(repo, "blueprint", "plutus.json");

if (!existsSync(join(repo, "off-chain", "src", "verdict", "index.ts"))) {
  console.error("prepare-sdk: ../off-chain/src/verdict is missing; the app compiles the SDK from it.");
  process.exit(1);
}

const mtime = (p) => (existsSync(p) ? statSync(p).mtimeMs : 0);
const stale =
  !existsSync(generated) || mtime(blueprint) > mtime(generated) || mtime(generator) > mtime(generated);

if (stale) {
  if (!existsSync(generator)) {
    console.error(`prepare-sdk: ${generated} is missing and there is no generator to write it.`);
    process.exit(1);
  }
  const r = spawnSync(process.execPath, [generator], { stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

if (!existsSync(blueprint)) {
  console.warn("prepare-sdk: no blueprint/plutus.json: curves and wADA markets will not work. Run `just build` from the repository root.");
}
