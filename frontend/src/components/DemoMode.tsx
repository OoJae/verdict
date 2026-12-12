// The demo switch of a build that reads the chain: a link into the demo for a
// visitor with no wallet connected, and the banner that says which data the
// page shows. Switching reloads the page (see ../data/mode.ts). Leaving goes
// back to the same page without the parameter; the link's own href (demo=0)
// serves a copy opened in another tab.

import type { MouseEvent } from "react";
import { useClient } from "../data/ClientContext";
import { DEMO_KEY, demoHref } from "../data/mode";
import { DATA_MODE, DEMO_SWITCHABLE, NETWORK } from "../env";
import { useWallet } from "../wallet/WalletContext";

function leaveDemo(e: MouseEvent<HTMLAnchorElement>) {
  // A new tab or window follows the link's own href.
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  try {
    sessionStorage.removeItem(DEMO_KEY);
  } catch {
    // Blocked storage never held the demo; the URL did.
  }
  // This entry stops asking for the demo; the reload reads the chain.
  history.replaceState(null, "", demoHref(location.href, null));
  location.reload();
}

/**
 * "Try the demo", while the page reads the chain and no wallet is connected.
 * The header holds it from 601 px; a phone's header has no room beside
 * "Connect wallet", so there the Markets page head holds it instead
 * (`place`, shown or hidden by the stylesheet). `body` is shown at every
 * width: the Portfolio's empty state offers it beside Connect wallet.
 */
export function TryDemoLink({ place = "header" }: { place?: "header" | "page" | "body" }) {
  const w = useWallet();
  const { practice } = useClient();
  // Practice mode is already a place to try things without a wallet.
  if (!DEMO_SWITCHABLE || DATA_MODE !== "chain" || w.status !== "disconnected" || practice) return null;
  return (
    <a
      className={`btn small ghost demo-link demo-link-${place}`}
      href={demoHref(location.href, true)}
      title="Sample markets with simulated transactions, no wallet needed"
    >
      Try the demo
    </a>
  );
}

/** Says so when the page shows demo data. */
export function DemoBanner() {
  if (DATA_MODE !== "mock") return null;
  if (DEMO_SWITCHABLE) {
    return (
      <div className="banner info" role="status">
        Demo data: nothing here is on chain.{" "}
        <a href={demoHref(location.href, false)} onClick={leaveDemo}>
          Leave the demo
        </a>
      </div>
    );
  }
  return (
    <div className="banner info">
      Demo data. Markets and positions are local fixtures and transactions are simulated; nothing is signed or sent to
      {` ${NETWORK}`}.
    </div>
  );
}
