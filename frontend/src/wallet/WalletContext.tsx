// CIP-30 wallet connection through Mesh's BrowserWallet, with network and
// collateral checks.

import { BrowserWallet } from "@meshsdk/core";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { EXPECTED_NETWORK_ID, NETWORK } from "../env";
import { collateralUnit } from "../deployments";
import { useProvider } from "../provider/ProviderContext";
import { friendlyWalletError } from "./errors";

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
              const msg = typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e);
              if (/404|not.?found/i.test(msg)) {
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
      setState((s) => (s.wallet === w ? { ...s, error: friendlyWalletError(e, "read") } : s));
    }
  }, [state.wallet, inspect]);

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
