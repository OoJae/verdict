import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { DATA_MODE, NETWORK } from "../env";
import { deployment } from "../deployments";
import { useProvider } from "../provider/ProviderContext";
import { forgetReads } from "../provider/reads";
import { type LoadedAttestor, loadAttestor } from "./chain/attestor";
import { ChainClient } from "./chain/ChainClient";
import { type LoadedDao, loadDao } from "./chain/dao";
import { questionIndex } from "./chain/questions";
import type { VerdictClient } from "./client";
import { MockClient } from "./mock/MockClient";
import { parseStage } from "./stage";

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

// Optional stage record: deployments/<network>.stage.json (see ./stage.ts). A
// running keeper may still be writing it, so it is parsed leniently.
const stageFiles = import.meta.glob<unknown>("../../../deployments/*.stage.json", { eager: true, import: "default" });
const loadStage = () => parseStage(stageFiles[`../../../deployments/${NETWORK}.stage.json`]);

// Optional DAO record: deployments/<network>.dao.json (see ./chain/dao.ts). It
// is ignored unless its parameters rebuild to the scripts it names; checked
// once per page load.
const daoFiles = import.meta.glob<unknown>("../../../deployments/*.dao.json", { eager: true, import: "default" });
let daoChecked: { dao: LoadedDao | null } | null = null;
const loadDaoRecord = (): LoadedDao | null => {
  daoChecked ??= { dao: loadDao(daoFiles[`../../../deployments/${NETWORK}.dao.json`], NETWORK) };
  return daoChecked.dao;
};

// Optional attestor record: deployments/<network>.attestor.json (see
// ./chain/attestor.ts). It is ignored unless the group's credential, rebuilt
// from its key, network tag and this deployment's outcome policy, is the one
// it names; checked once per page load.
const attestorFiles = import.meta.glob<unknown>("../../../deployments/*.attestor.json", { eager: true, import: "default" });
let attestorChecked: { attestor: LoadedAttestor | null } | null = null;
const loadAttestorRecord = (): LoadedAttestor | null => {
  attestorChecked ??= {
    attestor: loadAttestor(attestorFiles[`../../../deployments/${NETWORK}.attestor.json`], NETWORK, deployment?.hashes.outcome),
  };
  return attestorChecked.attestor;
};

export function ClientProvider({ children }: { children: ReactNode }) {
  const { provider } = useProvider();
  const [version, setVersion] = useState(0);
  // Drop the reads the provider kept (./provider/reads.ts) so the refetch reads the chain.
  const invalidate = useCallback(() => {
    forgetReads(provider);
    setVersion((v) => v + 1);
  }, [provider]);
  const invalidateRef = useRef(invalidate);
  invalidateRef.current = invalidate;

  const client = useMemo<VerdictClient>(() => {
    if (DATA_MODE === "chain") {
      return new ChainClient({
        provider,
        network: NETWORK,
        deployment,
        questions: loadQuestions,
        stage: loadStage,
        dao: loadDaoRecord,
        attestor: loadAttestorRecord,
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
