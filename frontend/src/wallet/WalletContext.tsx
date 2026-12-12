// CIP-30 wallet connection through Mesh's BrowserWallet, with network and
// collateral checks.
//
// The user can switch accounts (or networks) in the extension at any time,
// and CIP-30 has no standard event for it. The wallet is looked at again
// when the page gets focus or is shown, every WALLET_POLL_MS while it is
// visible (a side panel switch never blurs the page), and when the wallet
// reports a change (the `experimental.on` events some wallets offer). A
// look that finds another change address or network reads the wallet again,
// so the page acts and reads for the account the wallet speaks for now.
// Actions check again just before building (ChainClient.checkAccount).

import { BrowserWallet } from "@meshsdk/core";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { EXPECTED_NETWORK_ID, NETWORK } from "../env";
import { collateralUnit } from "../deployments";
import { isNotFoundError } from "../provider/httpError";
import { useProvider } from "../provider/ProviderContext";
import { accountMoved } from "./account";
import { friendlyWalletError, isAccountChange } from "./errors";

export interface InstalledWallet {
  id: string;
  name: string;
  icon: string;
}

export interface WalletState {
  status: "disconnected" | "connecting" | "connected";
  wallet: BrowserWallet | null;
  walletId: string | null;
  walletName: string | null;
  walletIcon: string | null;
  address: string | null;
  lovelace: bigint | null;
  /** tUSD in the wallet, when the collateral policy is known. */
  collateral: bigint | null;
  networkId: number | null;
  wrongNetwork: boolean;
  hasCollateral: boolean | null;
  /** Non-blocking notes (e.g. the wallet may be on another testnet). */
  warnings: string[];
  error: string | null;
}

interface WalletApi extends WalletState {
  installed: InstalledWallet[];
  refreshInstalled: () => void;
  connect: (id: string) => Promise<void>;
  disconnect: () => void;
  refresh: () => Promise<void>;
  /** True when the wallet can be used to sign Verdict transactions. */
  ready: boolean;
}

const LAST_WALLET = "verdict.wallet";

/** How often a visible page looks at which account the wallet speaks for (a local CIP-30 call, no chain read). */
export const WALLET_POLL_MS = 10_000;


type WalletEvents = { on?: (event: string, cb: () => void) => void; off?: (event: string, cb: () => void) => void };

const initial: WalletState = {
  status: "disconnected",
  wallet: null,
  walletId: null,
  walletName: null,
  walletIcon: null,
  address: null,
  lovelace: null,
  collateral: null,
  networkId: null,
  wrongNetwork: false,
  hasCollateral: null,
  warnings: [],
  error: null,
};

const Ctx = createContext<WalletApi | null>(null);

function listInstalled(): InstalledWallet[] {
  try {
    return BrowserWallet.getInstalledWallets().map((w) => ({ id: w.id, name: w.name, icon: w.icon }));
  } catch {
    return [];
  }
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const { provider } = useProvider();
  const [state, setState] = useState<WalletState>(initial);
  const [installed, setInstalled] = useState<InstalledWallet[]>(listInstalled);
  const generation = useRef(0);

  const refreshInstalled = useCallback(() => setInstalled(listInstalled()), []);

  // Wallet extensions inject window.cardano asynchronously; look again shortly after load.
  useEffect(() => {
    const t1 = setTimeout(refreshInstalled, 500);
    const t2 = setTimeout(refreshInstalled, 2000);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [refreshInstalled]);

  const inspect = useCallback(
    async (wallet: BrowserWallet): Promise<Partial<WalletState>> => {
      const networkId = await wallet.getNetworkId();
      const wrongNetwork = networkId !== EXPECTED_NETWORK_ID;
      const address = await wallet.getChangeAddress();
      const lovelace = BigInt(await wallet.getLovelace());
      const cu = collateralUnit();
      let collateral: bigint | null = null;
      if (cu) {
        const bal = await wallet.getBalance();
        collateral = BigInt(bal.find((a) => a.unit === cu)?.quantity ?? "0");
      }
      let hasCollateral: boolean | null = null;
      try {
        hasCollateral = (await wallet.getCollateral()).length > 0;
      } catch {
        hasCollateral = null;
      }
      const warnings: string[] = [];
      if (!wrongNetwork && NETWORK !== "mainnet") {
        // networkId 0 covers every testnet. Look up one wallet transaction
        // on the provider to tell preprod from preview.
        try {
          const utxos = await wallet.getUtxos();
          if (utxos.length > 0) {
            try {
              await provider.fetchTxInfo(utxos[0].input.txHash);
            } catch (e) {
              // By the answer's status: header values can hold "404" in any error.
              if (isNotFoundError(e)) {
                warnings.push(`This wallet's funds were not found on ${NETWORK}. It may be set to a different testnet.`);
              }
            }
          }
        } catch {
          // best effort only
        }
      }
      return { networkId, wrongNetwork, address, lovelace, collateral, hasCollateral, warnings };
    },
    [provider],
  );

  const connect = useCallback(
    async (id: string) => {
      const gen = ++generation.current;
      const meta = listInstalled().find((w) => w.id === id);
      setState((s) => ({ ...s, status: "connecting", error: null }));
      try {
        const wallet = await BrowserWallet.enable(id);
        const info = await inspect(wallet);
        if (gen !== generation.current) return;
        localStorage.setItem(LAST_WALLET, id);
        setState({
          ...initial,
          ...info,
          status: "connected",
          wallet,
          walletId: id,
          walletName: meta?.name ?? id,
          walletIcon: meta?.icon ?? null,
        });
      } catch (e) {
        if (gen !== generation.current) return;
        setState({ ...initial, error: friendlyWalletError(e, "connect") });
      }
    },
    [inspect],
  );

  const disconnect = useCallback(() => {
    generation.current++;
    localStorage.removeItem(LAST_WALLET);
    setState(initial);
  }, []);

  const refresh = useCallback(async () => {
    const w = state.wallet;
    if (!w) return;
    try {
      const info = await inspect(w);
      setState((s) => (s.wallet === w ? { ...s, ...info, error: null } : s));
    } catch (e) {
      // CIP-30 AccountChange: the connection must be enabled again (no prompt for a site already approved).
      if (isAccountChange(e) && state.walletId) return connect(state.walletId);
      setState((s) => (s.wallet === w ? { ...s, error: friendlyWalletError(e, "read") } : s));
    }
  }, [state.wallet, state.walletId, inspect, connect]);

  // Look at which account and network the wallet speaks for now; read it again when they moved.
  const stateRef = useRef(state);
  stateRef.current = state;
  const looking = useRef(false);
  const recheck = useCallback(async () => {
    const s = stateRef.current;
    const w = s.wallet;
    if (!w || s.status !== "connected" || looking.current) return;
    looking.current = true;
    try {
      let now: { address: string; networkId: number };
      try {
        const [networkId, address] = await Promise.all([w.getNetworkId(), w.getChangeAddress()]);
        now = { address, networkId };
      } catch (e) {
        if (isAccountChange(e) && s.walletId) await connect(s.walletId);
        return;
      }
      if (!accountMoved(s, now)) return;
      try {
        const info = await inspect(w);
        setState((cur) => (cur.wallet === w ? { ...cur, ...info, error: null } : cur));
      } catch (e) {
        if (isAccountChange(e) && s.walletId) await connect(s.walletId);
        else setState((cur) => (cur.wallet === w ? { ...cur, error: friendlyWalletError(e, "read") } : cur));
      }
    } finally {
      looking.current = false;
    }
  }, [inspect, connect]);

  useEffect(() => {
    const w = state.wallet;
    if (!w) return;
    const look = () => void recheck();
    const onVisibility = () => {
      if (!document.hidden) look();
    };
    window.addEventListener("focus", look);
    document.addEventListener("visibilitychange", onVisibility);
    const poll = setInterval(() => {
      if (!document.hidden) look();
    }, WALLET_POLL_MS);
    // Wallets that report changes (Nami-style `experimental.on`); others are caught by the looks above.
    const events = (w.walletInstance as unknown as { experimental?: WalletEvents } | undefined)?.experimental;
    try {
      events?.on?.("accountChange", look);
      events?.on?.("networkChange", look);
    } catch {
      // not offered by this wallet
    }
    return () => {
      window.removeEventListener("focus", look);
      document.removeEventListener("visibilitychange", onVisibility);
      clearInterval(poll);
      try {
        events?.off?.("accountChange", look);
        events?.off?.("networkChange", look);
      } catch {
        // not offered by this wallet
      }
    };
  }, [state.wallet, recheck]);

  // Reconnect silently to a wallet the user already approved.
  useEffect(() => {
    const last = localStorage.getItem(LAST_WALLET);
    if (!last) return;
    const t = setTimeout(async () => {
      try {
        const api = (window as unknown as { cardano?: Record<string, { isEnabled?: () => Promise<boolean> }> }).cardano?.[last];
        if (api?.isEnabled && (await api.isEnabled())) await connect(last);
      } catch {
        // ignore; the user can connect manually
      }
    }, 600);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const api = useMemo<WalletApi>(
    () => ({
      ...state,
      installed,
      refreshInstalled,
      connect,
      disconnect,
      refresh,
      ready: state.status === "connected" && !state.wrongNetwork,
    }),
    [state, installed, refreshInstalled, connect, disconnect, refresh],
  );

  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}

export function useWallet(): WalletApi {
  const v = useContext(Ctx);
  if (!v) throw new Error("useWallet outside WalletProvider");
  return v;
}
