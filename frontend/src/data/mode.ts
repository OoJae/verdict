// Which VerdictClient serves the app.

export type DataMode = "mock" | "chain";

/**
 * `VITE_DATA=mock` or `VITE_DATA=chain` decides. Unset (or anything else),
 * the app reads the chain when a deployment record is bundled and serves demo
 * fixtures otherwise.
 */
export function resolveDataMode(value: string | undefined, deployed: boolean): DataMode {
  const v = value?.trim().toLowerCase();
  if (v === "mock" || v === "chain") return v;
  return deployed ? "chain" : "mock";
}
