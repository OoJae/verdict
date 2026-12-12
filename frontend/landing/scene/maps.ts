// The seal's face maps, made at load and nothing downloaded. The main thread
// draws only what needs a font (the legend incised around the rim, one canvas
// pass); the pixel work (maps-core.ts) runs in a worker, so building the seal
// does not hold the page. If the worker cannot start, it runs here instead.

import { computeFaceMaps, FACE_R, TEXT_IN, TEXT_OUT, type FaceMapData } from "./maps-core";

export { FACE_R, type FaceMapData } from "./maps-core";

/** The legend incised around the band, as an alpha mask (n x n bytes, row 0 at the top). */
function legendMask(n: number, legend: string): Uint8Array {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = n;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const px = n / (2 * FACE_R);
  const cap = (TEXT_OUT - TEXT_IN) * 0.74;
  // IBM Plex Mono's cap height is about 0.698 em.
  const size = (cap / 0.698) * px;
  ctx.font = `500 ${size}px "IBM Plex Mono", ui-monospace, monospace`;
  ctx.fillStyle = "#fff";
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  const baseline = (TEXT_IN + (TEXT_OUT - TEXT_IN - cap) / 2) * px;
  const chars = [...legend];
  const widths = chars.map((ch) => ctx.measureText(ch).width);
  const total = widths.reduce((a, b) => a + b, 0);
  // Spread the legend evenly once around the whole ring.
  const gap = Math.max(0, (2 * Math.PI * baseline - total) / chars.length);
  ctx.translate(n / 2, n / 2);
  let along = 0;
  chars.forEach((ch, k) => {
    const w = widths[k]!;
    ctx.save();
    ctx.rotate((along + w / 2) / baseline);
    ctx.fillText(ch, 0, -baseline);
    ctx.restore();
    along += w + gap;
  });
  const rgba = ctx.getImageData(0, 0, n, n).data;
  const out = new Uint8Array(n * n);
  for (let k = 0; k < out.length; k++) out[k] = rgba[k * 4 + 3]!;
  return out;
}

function inWorker(n: number, legend: Uint8Array): Promise<FaceMapData> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./maps.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e: MessageEvent<FaceMapData>) => {
      worker.terminate();
      resolve(e.data);
    };
    worker.onerror = (e) => {
      worker.terminate();
      reject(new Error(e.message || "the face-map worker failed"));
    };
    worker.postMessage({ n, legend }, [legend.buffer]);
  });
}

/** Draw the face maps at n x n pixels. */
export async function drawFaceMaps(n: number, legend: string): Promise<FaceMapData> {
  const mask = legendMask(n, legend);
  if (typeof Worker === "function") {
    try {
      return await inWorker(n, mask.slice());
    } catch (err) {
      console.warn("Verdict: drawing the seal's face here instead of in a worker.", err);
    }
  }
  return computeFaceMaps(n, mask);
}
