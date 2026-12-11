import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { DATA_MODE, NETWORK } from "../env";
import { deployment } from "../deployments";
import { useProvider } from "../provider/ProviderContext";
import { ChainClient } from "./chain/ChainClient";
import { questionIndex } from "./chain/questions";
import type { VerdictClient } from "./client";
import { MockClient } from "./mock/MockClient";

interface ClientApi {
  client: VerdictClient;
  /** Bumped after every action so readers refetch. */
  version: number;
  invalidate: () => void;
}

const Ctx = createContext<ClientApi | null>(null);

// One mock instance per page load so demo actions persist across pages.
let mockSingleton: MockClient | null = null;

// Optional question texts: deployments/<network>.questions.json (see ./chain/questions.ts).
const questionFiles = import.meta.glob<unknown>("../../../deployments/*.questions.json", {
  eager: true,
  import: "default",
});
const loadQuestions = () => questionIndex(questionFiles[`../../../deployments/${NETWORK}.questions.json`] ?? []);

export function ClientProvider({ children }: { children: ReactNode }) {
  const { provider } = useProvider();
  const [version, setVersion] = useState(0);
  const invalidate = useCallback(() => setVersion((v) => v + 1), []);
  const invalidateRef = useRef(invalidate);
  invalidateRef.current = invalidate;

  const client = useMemo<VerdictClient>(() => {
    if (DATA_MODE === "chain") {
      return new ChainClient({
        provider,
        network: NETWORK,
        deployment,
        questions: loadQuestions,
        // Refetch once a submitted transaction is in a block.
        onSettled: () => invalidateRef.current(),
      });
    }
    mockSingleton ??= new MockClient();
    return mockSingleton;
  }, [provider]);

  const api = useMemo(() => ({ client, version, invalidate }), [client, version, invalidate]);
  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}

export function useClient(): ClientApi {
  const v = useContext(Ctx);
  if (!v) throw new Error("useClient outside ClientProvider");
  return v;
}
