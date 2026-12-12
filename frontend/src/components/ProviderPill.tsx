// The header pill that names the chain provider and opens Settings (the
// theme and the provider). In the demo nothing is read from the chain, so the
// pill says "demo" instead of naming a network and provider the page does not
// use.

import type { DataMode } from "../data/mode";
import { DATA_MODE, NETWORK } from "../env";
import { useProvider } from "../provider/ProviderContext";
import { sourceLabel } from "../provider/resolve";
import type { ProviderHealth } from "../provider/mesh";

export interface PillText {
  main: string;
  detail: string;
  label: string;
  /** The status dot's class: none in the demo, where no provider is used. */
  dot: string;
}

export function pillText(mode: DataMode, network: string, name: string, health: ProviderHealth | null): PillText {
  if (mode === "mock") {
    return { main: "demo", detail: " · simulated", label: "Demo data, not read from the chain. Settings", dot: "" };
  }
  const reach = health === null ? "" : health.ok ? ", reachable" : ", not reachable";
  return {
    main: network,
    detail: ` · ${name}`,
    label: `Chain provider: ${network}, ${name}${reach}. Settings`,
    dot: health === null ? "" : health.ok ? "ok" : "err",
  };
}

export function ProviderPill({ onClick }: { onClick: () => void }) {
  const { choice, health } = useProvider();
  const t = pillText(DATA_MODE, NETWORK, choice.kind === "koios" ? "Koios" : "Blockfrost", health);
  return (
    <button
      type="button"
      className="pill"
      onClick={onClick}
      title={
        DATA_MODE === "mock"
          ? "This page shows demo data. Settings: theme and chain provider."
          : `Provider from ${sourceLabel(choice.source)}. Settings: theme and chain provider.`
      }
      aria-label={t.label}
    >
      <span className={`dot-status ${t.dot}`} aria-hidden="true" />
      {t.main}
      <span className="pill-detail">{t.detail}</span>
    </button>
  );
}
