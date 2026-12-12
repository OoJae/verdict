import { useEffect, useRef, useState } from "react";
import { DemoBanner, TryDemoLink } from "./components/DemoMode";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Mark } from "./components/Mark";
import { NoticeProvider } from "./components/Notices";
import { PracticeBar } from "./components/practice/PracticeBar";
import { PracticeLink } from "./components/practice/PracticeLink";
import { PracticePage } from "./components/practice/PracticePage";
import { ProviderPill } from "./components/ProviderPill";
import { SettingsModal } from "./components/SettingsModal";
import { NO_COLLATERAL_NOTE, WalletButton } from "./components/WalletButton";
import { ClientProvider } from "./data/ClientContext";
import { deployment } from "./deployments";
import { DATA_MODE, NETWORK } from "./env";
import { ADA_FAUCET_URL } from "./lib/faucet";
import { useDocumentTitle, useHeadingFocus } from "./lib/page";
import { href, pageTitle, routeKey, useRoute, type Route } from "./lib/router";
import { watchScrollRegions } from "./lib/scroll-regions";
import { installStorageFallback } from "./lib/storage";
import { useTheme } from "./lib/theme";
import { AttacksPage } from "./pages/Attacks";
import { CoverPage } from "./pages/Cover";
import { CreatePage } from "./pages/Create";
import { MarketDetailPage } from "./pages/MarketDetail";
import { MarketsPage } from "./pages/Markets";
import { PortfolioPage } from "./pages/Portfolio";
import { ProtocolPage } from "./pages/Protocol";
import { ProviderProvider } from "./provider/ProviderContext";
import { WalletProvider, useWallet } from "./wallet/WalletContext";

// With all site data blocked, reading localStorage throws. Code that reads it
// directly (the wallet's last connection) then gets an in-memory stand-in for
// this visit instead of failing.
installStorageFallback();

/** The banner about the connected wallet, when there is something to say. */
function walletBanner(w: ReturnType<typeof useWallet>) {
  if (w.status !== "connected") return null;
  if (w.wrongNetwork) {
    return (
      <div key="wallet" className="banner err">
        Your wallet is on {w.networkId === 1 ? "mainnet" : `network id ${w.networkId}`}. Switch it to {NETWORK} and reconnect.
      </div>
    );
  }
  if (w.lovelace === 0n && NETWORK !== "mainnet" && DATA_MODE === "chain") {
    return (
      <div key="wallet" className="banner warn">
        This wallet has no ADA, which every transaction needs for its network fee.{" "}
        <a href={ADA_FAUCET_URL} target="_blank" rel="noreferrer">
          Get test ADA from the Cardano testnet faucet
        </a>{" "}
        (choose {NETWORK}), then refresh the wallet from its menu.
      </div>
    );
  }
  if (w.hasCollateral === false && DATA_MODE === "chain") {
    return (
      <div key="wallet" className="banner info">
        {NO_COLLATERAL_NOTE}
      </div>
    );
  }
  if (w.warnings.length) return <div key="wallet" className="banner warn">{w.warnings[0]}</div>;
  return null;
}

function Page({ route }: { route: Route }) {
  switch (route.page) {
    case "markets":
      // Keyed by phase: a link to one phase opens on it, even from the list.
      return <MarketsPage key={route.phase ?? "All"} phase={route.phase} />;
    case "market":
      // Keyed by id: a new market starts from a clean page instead of showing
      // the previous market while its initial read is in flight.
      return <MarketDetailPage key={route.id} id={route.id} />;
    case "portfolio":
      return <PortfolioPage />;
    case "protocol":
      return <ProtocolPage section={route.section} />;
    case "attacks":
      return <AttacksPage />;
    case "practice":
      return <PracticePage />;
    case "create":
      return <CreatePage />;
    case "cover":
      return <CoverPage market={route.market} />;
    case "notfound":
      return (
        <section>
          <div className="page-head">
            <div>
              <span className="eyebrow">No such page</span>
              <h1>Page not found</h1>
              <p className="lede">
                There is no page at this address. <a href={href.markets}>Go to markets</a>
              </p>
            </div>
          </div>
        </section>
      );
  }
}

/** Each page's title, except a market's: the market page sets its question as the title once it is read. */
function RouteTitle({ route }: { route: Route }) {
  useDocumentTitle(pageTitle(route));
  return null;
}

/** Where the brand links: the landing page, which the production build serves at the site root. */
const HOME_HREF = "/";

function Shell() {
  const route = useRoute();
  const [settings, setSettings] = useState(false);
  const [theme, setTheme] = useTheme();
  const [menu, setMenu] = useState(false);
  const wallet = useWallet();
  const main = useRef<HTMLElement>(null);
  const header = useRef<HTMLElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const siteMenu = useRef<HTMLDivElement>(null);
  const key = routeKey(route);
  useHeadingFocus(main, key);
  // A table too wide for the screen scrolls in its wrapper; the wrapper takes focus so a keyboard can scroll it.
  useEffect(() => (main.current ? watchScrollRegions(main.current) : undefined), []);
  // The site menu (narrow screens) closes on a change of page, on Escape, on a click outside the header
  // (the scrim below it included), and when keyboard focus moves out of it.
  useEffect(() => setMenu(false), [key]);
  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setMenu(false);
      toggle.current?.focus();
    };
    const onDown = (e: MouseEvent) => {
      if (header.current && e.target instanceof Node && !header.current.contains(e.target)) setMenu(false);
    };
    const onFocus = (e: FocusEvent) => {
      const t = e.target;
      if (!(t instanceof Node) || siteMenu.current?.contains(t) || toggle.current?.contains(t)) return;
      setMenu(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("focusin", onFocus);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("focusin", onFocus);
    };
  }, [menu]);
  const current = (p: Route["page"][]) =>
    p.includes(route.page) ? { className: "active", "aria-current": "page" as const } : {};
  const skip = (e: React.MouseEvent) => {
    // The router owns the hash, so the skip link moves focus itself.
    e.preventDefault();
    const target = main.current?.querySelector<HTMLElement>("h1") ?? main.current;
    if (!target) return;
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.focus();
  };

  const banners = [
    DATA_MODE === "mock" && <DemoBanner key="mock" />,
    DATA_MODE === "chain" && !deployment && (
      <div key="deploy" className="banner warn">
        Verdict is not deployed on {NETWORK} in this build, so there is nothing to read yet. Set VITE_DATA=mock to explore
        with demo data.
      </div>
    ),
    walletBanner(wallet),
  ].filter(Boolean);

  return (
    <div className="app">
      <a className="skip-link" href="#main" onClick={skip}>
        Skip to content
      </a>
      <header className="header" ref={header}>
        <div className="header-inner">
          <a href={HOME_HREF} className="brand">
            <Mark />
            <span className="brand-name">Verdict</span>
          </a>
          {/* The landing page's menu button: a word, no icon (the header view transition morphs one into the other). */}
          <button
            ref={toggle}
            type="button"
            className="menu-toggle"
            aria-expanded={menu}
            aria-controls="site-menu"
            onClick={() => setMenu((m) => !m)}
          >
            Menu
          </button>
          <div className="header-menu" id="site-menu" data-open={menu} ref={siteMenu}>
            <nav className="nav" aria-label="Main">
              <a href={href.markets} {...current(["markets", "market"])}>Markets</a>
              <a href={href.create} {...current(["create"])}>Create</a>
              <a href={href.portfolio} {...current(["portfolio"])}>Portfolio</a>
              <a href={href.protocol} {...current(["protocol"])}>Protocol</a>
              <a href={href.attacks} {...current(["attacks"])}>Attacks</a>
              <PracticeLink current={route.page === "practice"} />
            </nav>
            {/* The pill opens Settings, which holds the theme and the chain provider. */}
            <div className="header-tools">
              <ProviderPill onClick={() => setSettings(true)} />
              <TryDemoLink />
            </div>
          </div>
          <div className="header-end">
            <WalletButton />
          </div>
        </div>
      </header>
      {/* Below the open site menu on phones and tablets: dims the page, and a click on it closes the menu. */}
      {menu && <div className="menu-scrim" aria-hidden="true" />}

      <PracticeBar />
      {banners.length > 0 && <section aria-label="Notices about this build and your wallet">{banners}</section>}

      <main className="main" id="main" ref={main}>
        {route.page !== "market" && <RouteTitle route={route} />}
        {/* Keyed by page: navigating away from a page that failed shows the next one. */}
        <ErrorBoundary key={key} scope="page">
          <Page route={route} />
        </ErrorBoundary>
      </main>

      <footer className="footer">
        <Mark size={22} />
        <p className="footer-name">Verdict · conditional-token markets on Cardano ({NETWORK})</p>
        <p>
          Experimental test deployment, not audited; ContractsLibrary is a 0.x preview and is not audited either. tUSD is
          a test asset with no value.
        </p>
      </footer>

      {settings && <SettingsModal onClose={() => setSettings(false)} theme={theme} onTheme={setTheme} />}
    </div>
  );
}

export function App() {
  return (
    <ErrorBoundary scope="app">
      <ProviderProvider>
        <WalletProvider>
          <ClientProvider>
            <NoticeProvider>
              <Shell />
            </NoticeProvider>
          </ClientProvider>
        </WalletProvider>
      </ProviderProvider>
    </ErrorBoundary>
  );
}
