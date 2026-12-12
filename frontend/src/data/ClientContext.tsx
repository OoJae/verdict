import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { DATA_MODE, NETWORK } from "../env";
import { deployment } from "../deployments";
import { isOwnProxy } from "../provider/mesh";
import { useProvider } from "../provider/ProviderContext";
import { forgetReads } from "../provider/reads";
import { type LoadedAttestor, loadAttestor } from "./chain/attestor";
import { ChainClient } from "./chain/ChainClient";
import { type LoadedDao, loadDao } from "./chain/dao";
import { type LoadedDispute, loadDispute } from "./chain/dispute";
import { type KeeperRecord, loadKeeper } from "./chain/keeper";
import { questionIndex } from "./chain/questions";
import type { VerdictClient } from "./client";
import { type DerivedRecordEntry, parseDerivedRecord } from "./derived";
import { MockClient } from "./mock/MockClient";
import { type PracticeAccount, type PracticeOptions, type PracticeSession, startPractice } from "./practice";
import { clientOf, PRACTICE_OFF, type PracticeState, PracticeSwitch } from "./practice/switch";
import { parseStage } from "./stage";
import { useWallet } from "../wallet/WalletContext";

interface ClientApi {
  client: VerdictClient;
  /** Bumped after every action so readers refetch. */
  version: number;
  invalidate: () => void;
  /** Transactions sent from this page that are in a block. */
  settled: ReadonlySet<string>;
  /**
   * Practice mode's session while it is on, else null. While it is on,
   * `client` is the session's: every read and action goes to the practice
   * ledger, and `useActor` acts as `practiceAccount`, never as the
   * connected wallet.
   */
  practice: PracticeSession | null;
  /** The practice wallet actions are signed with (one of `practice.accounts`), or null. */
  practiceAccount: PracticeAccount | null;
  /**
   * Turn practice mode on (its engine loads now), or start it again from the
   * snapshot. A later call, or `leavePractice`, supersedes one still opening.
   */
  enterPractice: (options?: Partial<PracticeOptions>) => Promise<PracticeSession>;
  /** Back to the chain (or the demo); everything done in practice is gone. */
  leavePractice: () => void;
  /** Act as another wallet of the practice session (see `PracticeSession.newAccount`). */
  actAs: (account: PracticeAccount) => void;
}

/** When to read the chain again after a transaction is in a block. */
const SETTLE_REFETCH_MS = [5_000, 12_000];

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
// The open-dispute demo (`dispute-demo.json`, same market shape) staged its markets with the same operator key.
const disputeDemoFiles = import.meta.glob<unknown>("../../../deployments/*.dispute-demo.json", { eager: true, import: "default" });
const loadStage = () => {
  const staged = parseStage(stageFiles[`../../../deployments/${NETWORK}.stage.json`]);
  const seen = new Set(staged.map((s) => s.marketId));
  const disputes = parseStage(disputeDemoFiles[`../../../deployments/${NETWORK}.dispute-demo.json`]).filter((s) => !seen.has(s.marketId));
  return [...staged, ...disputes];
};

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

// Optional dispute record: deployments/<network>.dispute.json (see
// ./chain/dispute.ts). It is ignored unless the dispute script, rebuilt from
// this deployment's outcome policy, its arbiter and its bond, has the hash and
// addresses it names; checked once per page load.
const disputeFiles = import.meta.glob<unknown>("../../../deployments/*.dispute.json", { eager: true, import: "default" });
let disputeChecked: { dispute: LoadedDispute | null } | null = null;
const loadDisputeRecord = (): LoadedDispute | null => {
  disputeChecked ??= {
    dispute: loadDispute(disputeFiles[`../../../deployments/${NETWORK}.dispute.json`], NETWORK, deployment?.hashes.outcome),
  };
  return disputeChecked.dispute;
};

// Optional keeper record: deployments/<network>.keeper.json (see
// ./chain/keeper.ts). It is ignored unless its resolver credential rebuilds
// from its key hash; checked once per page load.
const keeperFiles = import.meta.glob<unknown>("../../../deployments/*.keeper.json", { eager: true, import: "default" });
let keeperChecked: { keeper: KeeperRecord | null } | null = null;
const loadKeeperRecord = (): KeeperRecord | null => {
  keeperChecked ??= { keeper: loadKeeper(keeperFiles[`../../../deployments/${NETWORK}.keeper.json`], NETWORK) };
  return keeperChecked.keeper;
};

// Optional derived record: deployments/<network>.derived.json (see
// ./derived.ts), the formulas of the derived markets the CLI created. Each is
// used only when its instance hashes to its market's resolver; parsed once
// per page load.
const derivedFiles = import.meta.glob<unknown>("../../../deployments/*.derived.json", { eager: true, import: "default" });
let derivedParsed: DerivedRecordEntry[] | null = null;
const loadDerivedRecord = (): DerivedRecordEntry[] => {
  derivedParsed ??= parseDerivedRecord(derivedFiles[`../../../deployments/${NETWORK}.derived.json`]);
  return derivedParsed;
};

export function ClientProvider({ children }: { children: ReactNode }) {
  const { provider, choice } = useProvider();
  const [version, setVersion] = useState(0);
  // Drop the reads the provider kept (./provider/reads.ts) so the refetch reads the chain.
  const invalidate = useCallback(() => {
    forgetReads(provider);
    setVersion((v) => v + 1);
  }, [provider]);
  const [settled, setSettled] = useState<ReadonlySet<string>>(new Set());
  const wallet = useWallet();
  // A transaction is in a block: refetch, and read the wallet's balance again.
  const onSettled = (txHash: string) => {
    invalidate();
    void wallet.refresh();
    setSettled((s) => new Set(s).add(txHash));
  };
  // Again a little later: Blockfrost-compatible providers report a transaction
  // a few seconds before their address balances include it.
  const refetchRef = useRef(invalidate);
  refetchRef.current = () => {
    invalidate();
    void wallet.refresh();
  };
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;
  // An action found the wallet on another account or network: read the wallet again.
  const walletRefreshRef = useRef(wallet.refresh);
  walletRefreshRef.current = wallet.refresh;

  // Practice mode (./practice/switch.ts): a new session, or none, starts the
  // settled set afresh; any change, a switch of acting wallet too, rereads.
  const [practiceState, setPracticeState] = useState<PracticeState>(PRACTICE_OFF);
  const practiceSettledRef = useRef<(txHash: string) => void>(() => undefined);
  practiceSettledRef.current = (txHash: string) => {
    invalidate();
    setSettled((s) => new Set(s).add(txHash));
  };
  const practiceSwitch = useMemo(
    () =>
      new PracticeSwitch(
        (next, prev) => {
          setPracticeState(next);
          if (next.session !== prev.session) setSettled(new Set());
          setVersion((v) => v + 1);
        },
        (options) =>
          startPractice({
            ...options,
            onSettled: (txHash) => {
              practiceSettledRef.current(txHash);
              options.onSettled?.(txHash);
            },
          }),
      ),
    [],
  );
  const enterPractice = useCallback((options: Partial<PracticeOptions> = {}) => practiceSwitch.enter(options), [practiceSwitch]);
  const leavePractice = useCallback(() => practiceSwitch.leave(), [practiceSwitch]);
  const actAs = useCallback((account: PracticeAccount) => practiceSwitch.actAs(account), [practiceSwitch]);

  const chainClient = useMemo<VerdictClient>(() => {
    if (DATA_MODE === "chain") {
      return new ChainClient({
        provider,
        network: NETWORK,
        deployment,
        questions: loadQuestions,
        stage: loadStage,
        dao: loadDaoRecord,
        attestor: loadAttestorRecord,
        dispute: loadDisputeRecord,
        keeper: loadKeeperRecord,
        derived: loadDerivedRecord,
        onSettled: (txHash) => {
          onSettledRef.current(txHash);
          for (const ms of SETTLE_REFETCH_MS) setTimeout(() => refetchRef.current(), ms);
        },
        ownProxy: isOwnProxy(choice),
        onAccountChange: () => void walletRefreshRef.current(),
      });
    }
    mockSingleton ??= new MockClient();
    return mockSingleton;
    // `choice` changes only together with `provider`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider]);

  const client = clientOf(practiceState, chainClient);
  const practice = practiceState.session;
  const practiceAccount = practiceState.account;
  const api = useMemo(
    () => ({ client, version, invalidate, settled, practice, practiceAccount, enterPractice, leavePractice, actAs }),
    [client, version, invalidate, settled, practice, practiceAccount, enterPractice, leavePractice, actAs],
  );
  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}

export function useClient(): ClientApi {
  const v = useContext(Ctx);
  if (!v) throw new Error("useClient outside ClientProvider");
  return v;
}
