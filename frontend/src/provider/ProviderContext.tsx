import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { EXPECTED_MAGIC, KOIOS_PROXY, NETWORK, PROVIDER_ENV } from "../env";
import { checkProvider, createMeshProvider, type MeshProvider, type ProviderHealth } from "./mesh";
import { STORAGE_KEY, loadStored, resolveProvider, type ProviderChoice, type StoredProvider } from "./resolve";

interface ProviderApi {
  choice: ProviderChoice;
  provider: MeshProvider;
  stored: StoredProvider | null;
  health: ProviderHealth | null;
  save: (s: StoredProvider | null) => void;
  recheck: () => void;
}

const Ctx = createContext<ProviderApi | null>(null);

export function meshOptions() {
  return { koiosProxyBase: KOIOS_PROXY ? `${window.location.origin}/koios` : null };
}

function storage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function ProviderProvider({ children }: { children: ReactNode }) {
  const [stored, setStored] = useState<StoredProvider | null>(() => loadStored(storage()));
  const choice = useMemo(() => resolveProvider(stored, PROVIDER_ENV, NETWORK), [stored]);
  const provider = useMemo(() => createMeshProvider(choice, meshOptions()), [choice]);
  const [health, setHealth] = useState<ProviderHealth | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let live = true;
    setHealth(null);
    checkProvider(choice, provider, EXPECTED_MAGIC).then((h) => live && setHealth(h));
    return () => {
      live = false;
    };
  }, [choice, provider, tick]);

  const save = useCallback((s: StoredProvider | null) => {
    const st = storage();
    if (s) st?.setItem(STORAGE_KEY, JSON.stringify(s));
    else st?.removeItem(STORAGE_KEY);
    setStored(s);
  }, []);

  const recheck = useCallback(() => setTick((t) => t + 1), []);

  const api = useMemo(() => ({ choice, provider, stored, health, save, recheck }), [choice, provider, stored, health, save, recheck]);
  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}

export function useProvider(): ProviderApi {
  const v = useContext(Ctx);
  if (!v) throw new Error("useProvider outside ProviderProvider");
  return v;
}
