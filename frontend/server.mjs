// A minimal production server for a hosted build: serves dist/ by the same
// routes as the Vercel deployment (hosting.mjs: the landing page at /, the
// brand sheet at /brand, the app at /app/, and the security headers) and the
// same-origin chain proxy (chain-proxy.mjs). No dependencies.
//
// With a provider key, kept on the server:
//   VITE_BLOCKFROST_URL=/chain npm run build
//   DEMETER_URL=https://<key>.…/api/v0 PORT=8080 npm start
// Without one, through keyless Koios:
//   VITE_KOIOS_PROXY=true npm run build && PORT=8080 npm start
//
// Behind a reverse proxy that sets X-Forwarded-For, add TRUST_PROXY=true so
// the proxy's rate limit counts each visitor rather than the reverse proxy.
// CHAIN_RATE_PER_MINUTE changes that limit (0 turns it off).

import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

import { createHandler } from "./hosting.mjs";

const ROOT = fileURLToPath(new URL("./dist/", import.meta.url));
const PORT = Number(process.env.PORT ?? 8080);

createServer(createHandler({ root: ROOT })).listen(PORT, () => console.log(`Verdict frontend on http://localhost:${PORT}`));
