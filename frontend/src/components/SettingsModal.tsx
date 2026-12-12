import { useState } from "react";
import { EXPECTED_MAGIC, KOIOS_PROXY, NETWORK } from "../env";
import { meshOptions, useProvider } from "../provider/ProviderContext";
import { checkProvider, createMeshProvider, type ProviderHealth } from "../provider/mesh";
import {
  describeProvider,
  detectKind,
  resolveProvider,
  sourceLabel,
  validateStored,
  type ProviderKind,
  type StoredProvider,
} from "../provider/resolve";
import { THEME_CHOICES, type Theme } from "../lib/theme";
import { Modal } from "./Modal";
import { RadioChips } from "./Tabs";

// Short enough for the select at 375 px; the note under it names what else a URL can be.
const KIND_LABEL: Record<ProviderKind, string> = {
  "blockfrost-url": "Blockfrost URL (Demeter)",
  blockfrost: "Blockfrost project id",
  koios: "Koios (token optional)",
};

const PLACEHOLDER: Record<ProviderKind, string> = {
  "blockfrost-url": `https://<key>.cardano-${NETWORK}.blockfrost-m1.dmtr.host/api/v0`,
  blockfrost: `${NETWORK}…`,
  koios: "Leave empty for the public tier",
};

/**
 * The provider types this build can use. Koios does not allow direct browser
 * reads, so it is offered only with this server's Koios proxy, or when it is
 * the saved choice and so must stay visible.
 */
export function offeredKinds(koiosProxy: boolean, saved: ProviderKind | null): ProviderKind[] {
  return (Object.keys(KIND_LABEL) as ProviderKind[]).filter((k) => k !== "koios" || koiosProxy || saved === "koios");
}

/** Which provider is used, in order. Keyless Koios is the last resort only where the proxy makes it work. */
export function orderText(koiosProxy: boolean, network: string): string {
  return koiosProxy
    ? `Reads and submissions go through one provider: a key saved here, else the provider this site was built with, else public keyless Koios (${network}).`
    : "Reads and submissions go through one provider: a key saved here, else the provider this site was built with.";
}

/**
 * Settings, opened from the provider pill in the header: the colour theme,
 * which applies at once, and the chain provider, which applies on Save.
 */
export function SettingsModal({ onClose, theme, onTheme }: { onClose: () => void; theme: Theme; onTheme: (t: Theme) => void }) {
  const { choice, stored, health, save, recheck } = useProvider();
  const [kind, setKind] = useState<ProviderKind>(stored?.kind ?? "blockfrost-url");
  const [value, setValue] = useState(stored?.value ?? "");
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<ProviderHealth | null>(null);

  const draft: StoredProvider = { kind, value };
  const problem = kind === "koios" || value.trim() ? validateStored(draft, NETWORK) : null;
  const canSave = !problem && (kind === "koios" || value.trim().length > 0);

  const onPaste = (v: string) => {
    setValue(v);
    setTest(null);
    const k = detectKind(v);
    if (k) setKind(k);
  };

  const runTest = async () => {
    setTesting(true);
    setTest(null);
    try {
      const c = resolveProvider(draft, {}, NETWORK);
      setTest(await checkProvider(c, createMeshProvider(c, meshOptions()), EXPECTED_MAGIC));
    } finally {
      setTesting(false);
    }
  };

  return (
    <Modal title="Settings" onClose={onClose}>
      <div className="settings-section">
        <h3 className="label">Theme</h3>
        <RadioChips label="Theme" items={THEME_CHOICES} value={theme} onChange={onTheme} />
        <p className="muted small">Auto follows this device's light or dark setting.</p>
      </div>

      <div className="settings-section">
        <h3 className="label">Chain provider</h3>
        <p className="muted small">{orderText(KOIOS_PROXY, NETWORK)}</p>

        <div className="card inset">
          <div className="row between">
            <span className="muted small">In use</span>
            <span className="small">{sourceLabel(choice.source)}</span>
          </div>
          <div>{describeProvider(choice)}</div>
          <div className="small">
            {health === null ? (
              <span className="muted">Checking…</span>
            ) : health.ok ? (
              <span className="ok">Reachable{health.networkMagic !== null ? ` · network magic ${health.networkMagic}` : ""}</span>
            ) : (
              <span className="err">{health.message}</span>
            )}{" "}
            <button type="button" className="link-btn" onClick={recheck}>
              Check again
            </button>
          </div>
        </div>

        <form onSubmit={(e) => { e.preventDefault(); if (canSave) { save(draft); onClose(); } }}>
        <label className="field">
          <span>Provider type</span>
          <select value={kind} onChange={(e) => { setKind(e.target.value as ProviderKind); setTest(null); }}>
            {offeredKinds(KOIOS_PROXY, stored?.kind ?? null).map((k) => (
              <option key={k} value={k}>{KIND_LABEL[k]}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{kind === "koios" ? "Token" : kind === "blockfrost" ? "Project id" : "URL"}</span>
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={PLACEHOLDER[kind]}
            value={value}
            onChange={(e) => onPaste(e.target.value)}
          />
        </label>
        {kind === "koios" && (
          <p className="muted small">
            {KOIOS_PROXY
              ? "Koios requests go through this server's /koios proxy, because Koios does not allow direct browser reads."
              : "Koios does not allow direct browser reads; without a proxy, use a Blockfrost or Demeter key."}
          </p>
        )}
        {kind === "blockfrost-url" && (
          <p className="muted small">
            Any Blockfrost-compatible URL: Demeter's, or a Blockfrost backend you host. Demeter-style URLs carry the key
            in the host name, so no header is sent.
          </p>
        )}
        {problem && <p className="err small">{problem}</p>}
        {test && <p className={test.ok ? "ok small" : "err small"}>{test.ok ? `Reachable${test.networkMagic !== null ? ` · network magic ${test.networkMagic}` : ""}` : test.message}</p>}

        <p className="muted small">
          Saved only in this browser (localStorage). A key used from a web page is visible to anyone with access to this
          browser; use a key you can rotate.
        </p>

        <div className="row gap end">
          {stored && (
            <button type="button" className="btn ghost" onClick={() => { save(null); setValue(""); setTest(null); }}>
              Clear saved key
            </button>
          )}
          <button type="button" className="btn" disabled={!canSave || testing} onClick={runTest}>
            {testing ? "Testing…" : "Test"}
          </button>
          <button type="submit" className="btn primary" disabled={!canSave}>
            Save
          </button>
        </div>
        </form>
      </div>
    </Modal>
  );
}
