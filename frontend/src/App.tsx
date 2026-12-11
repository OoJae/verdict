import { useEffect, useState } from "react";
import { NoticeProvider } from "./components/Notices";
import { SettingsModal } from "./components/SettingsModal";
import { WalletButton } from "./components/WalletButton";
import { ClientProvider } from "./data/ClientContext";
import { deployment } from "./deployments";
import { DATA_MODE, NETWORK } from "./env";
import { href, useRoute, type Route } from "./lib/router";
import { AttacksPage } from "./pages/Attacks";
import { CreatePage } from "./pages/Create";
import { MarketDetailPage } from "./pages/MarketDetail";
import { MarketsPage } from "./pages/Markets";
import { PortfolioPage } from "./pages/Portfolio";
import { ProtocolPage } from "./pages/Protocol";
import { ProviderProvider, useProvider } from "./provider/ProviderContext";
import { sourceLabel } from "./provider/resolve";
import { WalletProvider, useWallet } from "./wallet/WalletContext";

type Theme = "light" | "dark" | "system";
const THEME_KEY = "verdict.theme";

function useTheme(): [Theme, (t: Theme) => void] {
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem(THEME_KEY) as Theme) || "system");
  useEffect(() => {
    const root = document.documentElement;
    if (theme === "system") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", theme);
    localStorage.setItem(THEME_KEY, theme);
  }, [theme]);
  return [theme, setTheme];
}

function ProviderPill({ onClick }: { onClick: () => void }) {
  const { choice, health } = useProvider();
  const cls = health === null ? "" : health.ok ? "ok" : "err";
  const name = choice.kind === "koios" ? "Koios" : "Blockfrost";
  return (
    <button type="button" className="pill" onClick={onClick} title={`Provider from ${sourceLabel(choice.source)}. Click to change.`}>
      <span className={`dot-status ${cls}`} />
      {NETWORK} · {name}
    </button>
  );
}

function WalletBanner() {
  const w = useWallet();
  if (w.status !== "connected") return null;
  if (w.wrongNetwork) {
    return (
      <div className="banner err">
        Your wallet is on {w.networkId === 1 ? "mainnet" : `network id ${w.networkId}`}. Switch it to {NETWORK} and reconnect.
      </div>
    );
  }
  if (w.hasCollateral === false && DATA_MODE === "chain") {
    return (
      <div className="banner info">
        Your wallet has no collateral set, so one of its UTxOs is put up as collateral for script transactions. It is
        returned unless a script fails, and every transaction is checked against the scripts before you sign.
      </div>
    );
  }
  if (w.warnings.length) return <div className="banner warn">{w.warnings[0]}</div>;
  return null;
}

function Page({ route }: { route: Route }) {
  switch (route.page) {
    case "markets":
      return <MarketsPage />;
    case "market":
      // Keyed by id: a new market starts from a clean page instead of showing
      // the previous market while its first read is in flight.
      return <MarketDetailPage key={route.id} id={route.id} />;
    case "portfolio":
      return <PortfolioPage />;
    case "protocol":
      return <ProtocolPage />;
    case "attacks":
      return <AttacksPage />;
    case "create":
      return <CreatePage />;
    case "notfound":
      return (
        <div className="card">
          Page not found. <a href={href.markets}>Go to markets</a>
        </div>
      );
  }
}

function Shell() {
  const route = useRoute();
  const [settings, setSettings] = useState(false);
  const [theme, setTheme] = useTheme();
  const active = (p: Route["page"][]) => (p.includes(route.page) ? "active" : "");

  return (
    <div className="app">
      <header className="header">
        <div className="header-inner">
          <a href={href.markets} className="brand">
            <svg width="22" height="22" viewBox="0 0 32 32" aria-hidden="true">
              <rect width="32" height="32" rx="7" className="brand-bg" />
              <path d="M9 10l7 13 7-13" fill="none" className="brand-fg" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            Verdict
          </a>
          <nav className="nav">
            <a href={href.markets} className={active(["markets", "market"])}>Markets</a>
            <a href={href.create} className={active(["create"])}>Create</a>
            <a href={href.portfolio} className={active(["portfolio"])}>Portfolio</a>
            <a href={href.protocol} className={active(["protocol"])}>Protocol</a>
            <a href={href.attacks} className={active(["attacks"])}>Attacks</a>
          </nav>
          <div className="header-right">
            <ProviderPill onClick={() => setSettings(true)} />
            <select
              className="theme-select"
              aria-label="Theme"
              value={theme}
              onChange={(e) => setTheme(e.target.value as Theme)}
            >
              <option value="system">Auto</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
            <WalletButton />
          </div>
        </div>
      </header>

      {DATA_MODE === "mock" && (
        <div className="banner info">
          Demo data. Markets and positions are local fixtures and transactions are simulated; nothing is signed or sent to
          {` ${NETWORK}`}.
        </div>
      )}
      {DATA_MODE === "chain" && !deployment && (
        <div className="banner warn">
          Verdict is not deployed on {NETWORK} in this build, so there is nothing to read yet. Set VITE_DATA=mock to explore
          with demo data.
        </div>
      )}
      <WalletBanner />

      <main className="main">
        <Page route={route} />
      </main>

      <footer className="footer">
        <span>Verdict · conditional-token markets on Cardano ({NETWORK})</span>
        <span>Experimental test deployment, not audited; ContractsLibrary is a 0.x preview and is not audited either. tUSD is a test asset with no value.</span>
      </footer>

      {settings && <SettingsModal onClose={() => setSettings(false)} />}
    </div>
  );
}

export function App() {
  return (
    <ProviderProvider>
      <WalletProvider>
        <ClientProvider>
          <NoticeProvider>
            <Shell />
          </NoticeProvider>
        </ClientProvider>
      </WalletProvider>
    </ProviderProvider>
  );
}
