// Browser storage that never throws. With all site data blocked (a browser
// setting, or a sandboxed frame), reading `window.localStorage` itself throws
// a SecurityError; a page that touches it while rendering goes blank.

/** A Storage kept in memory: what is saved lasts until the page is closed. */
export function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => (m.has(k) ? m.get(k)! : null),
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, String(v)),
  };
}

type Kind = "localStorage" | "sessionStorage";

/** The browser's storage of that kind, or undefined when it is blocked or missing. */
export function storageOf(kind: Kind, w: unknown = typeof window === "undefined" ? undefined : window): Storage | undefined {
  try {
    const s = (w as Record<Kind, Storage | undefined> | undefined)?.[kind];
    // Some browsers hand out a storage object that throws when used.
    s?.getItem("verdict.probe");
    return s ?? undefined;
  } catch {
    return undefined;
  }
}

/** `getItem`, or null when storage is blocked. */
export function readItem(key: string, kind: Kind = "localStorage"): string | null {
  try {
    return storageOf(kind)?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

/** `setItem`, or `removeItem` for null; does nothing when storage is blocked or full. */
export function writeItem(key: string, value: string | null, kind: Kind = "localStorage"): void {
  try {
    const s = storageOf(kind);
    if (value === null) s?.removeItem(key);
    else s?.setItem(key, value);
  } catch {
    // blocked or over quota: the value is simply not kept
  }
}

/**
 * When storage is blocked, put an in-memory one in its place, so code that
 * reads `localStorage` directly (the wallet's last connection, say) keeps
 * working for this visit instead of throwing. Returns whether it did.
 */
export function installStorageFallback(w: unknown = typeof window === "undefined" ? undefined : window): boolean {
  if (!w) return false;
  let replaced = false;
  for (const kind of ["localStorage", "sessionStorage"] as const) {
    if (storageOf(kind, w)) continue;
    try {
      Object.defineProperty(w, kind, { value: memoryStorage(), configurable: true });
      replaced = true;
    } catch {
      // not configurable here; the guarded helpers above still work
    }
  }
  return replaced;
}
