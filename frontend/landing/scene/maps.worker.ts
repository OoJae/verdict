// Computes the seal's face maps off the main thread (maps-core.ts) and hands
// the pixel buffers back without copying them.
import { computeFaceMaps } from "./maps-core";

self.onmessage = (e: MessageEvent<{ n: number; legend: Uint8Array }>) => {
  const m = computeFaceMaps(e.data.n, e.data.legend);
  const buffers = [m.normal, m.yesColor, m.yesOrm, m.noColor, m.noOrm].map((a) => a.buffer as ArrayBuffer);
  (self as unknown as Worker).postMessage(m, buffers);
};
