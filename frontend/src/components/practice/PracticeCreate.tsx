// Open a market in practice mode: an ADA/USD threshold market whose resolver
// is the acting practice wallet's own key, so its whole life can be tried
// here, the proposal included (the keepers do not run in practice). The
// trading and resolution windows have the protocol's minimums.

import { type FormEvent, useState } from "react";

import { useClient } from "../../data/ClientContext";
import { formatWindow } from "../../lib/format";
import { useQuery } from "../../lib/hooks";
import { href } from "../../lib/router";
import { UnitInput } from "../UnitInput";
import { useRunner } from "../useRunner";
import "../../practice.css";

const MIN = 60_000;
const THRESHOLD = /^[0-9]{1,6}(\.[0-9]{1,6})?$/;

/** Whole minutes typed in a field, or null. */
const minutes = (v: string) => (/^[0-9]{1,6}$/.test(v.trim()) ? Number(v.trim()) * MIN : null);

export function PracticeCreate() {
  const { client, version, practice, practiceAccount } = useClient();
  const config = useQuery(() => client.readConfig(), [client, version], 0);
  const { run, busy } = useRunner();
  const [threshold, setThreshold] = useState("");
  const [trading, setTrading] = useState("");
  const [resolution, setResolution] = useState("");
  const [tried, setTried] = useState(false);
  if (!practice || !practiceAccount) return null;

  const cfg = config.data?.current ?? null;
  const minTrading = cfg?.minTradingWindow ?? null;
  const minResolution = cfg?.minResolutionWindow ?? null;
  const minMinutes = (ms: number | null) => (ms === null ? 1 : Math.ceil(ms / MIN));
  // Empty fields take the protocol's minimum.
  const tradingMs = trading.trim() === "" ? minTrading : minutes(trading);
  const resolutionMs = resolution.trim() === "" ? minResolution : minutes(resolution);
  const typed = threshold.trim();
  const problems = [
    !(THRESHOLD.test(typed) && Number(typed) > 0) && "Enter the threshold in USD per ADA, like 0.4500.",
    (tradingMs === null || (minTrading !== null && tradingMs < minTrading)) &&
      `Trading must last at least ${minTrading === null ? "the protocol's minimum" : formatWindow(minTrading)}, in whole minutes.`,
    (resolutionMs === null || (minResolution !== null && resolutionMs < minResolution)) &&
      `The resolution window must be at least ${minResolution === null ? "the protocol's minimum" : formatWindow(minResolution)}, in whole minutes.`,
  ].filter((p): p is string => typeof p === "string");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (problems.length > 0 || tradingMs === null || resolutionMs === null) return;
    let marketId = "";
    const ok = await run("Practice market opened", async () => {
      const made = await practice.createMarket(practiceAccount.ctx, { threshold: typed, tradingMs, resolutionMs });
      marketId = made.marketId;
      return made.txHash;
    });
    if (ok && marketId) window.location.hash = href.market(marketId);
  };

  return (
    <form className="card practice-create" onSubmit={submit} noValidate aria-labelledby="practice-create-title">
      <h2 id="practice-create-title">Open a practice market</h2>
      <p className="muted small">
        Will ADA/USD be at or above a threshold when trading closes? The resolver is the practice wallet's own key, so you
        propose the result yourself once the clock reaches the proposal time.
      </p>
      <label className="field">
        <span>Threshold, USD per ADA</span>
        <UnitInput unit="USD" inputMode="decimal" placeholder="0.4500" value={threshold} onChange={(e) => setThreshold(e.target.value)} />
      </label>
      <div className="practice-create-windows">
        <label className="field">
          <span>Trading lasts{minTrading !== null ? `, at least ${formatWindow(minTrading)}` : ""}</span>
          <UnitInput
            unit="min"
            inputMode="numeric"
            placeholder={String(minMinutes(minTrading))}
            value={trading}
            onChange={(e) => setTrading(e.target.value)}
          />
        </label>
        <label className="field">
          <span>Then a proposal may land within{minResolution !== null ? `, at least ${formatWindow(minResolution)}` : ""}</span>
          <UnitInput
            unit="min"
            inputMode="numeric"
            placeholder={String(minMinutes(minResolution))}
            value={resolution}
            onChange={(e) => setResolution(e.target.value)}
          />
        </label>
      </div>
      {tried && problems.length > 0 && (
        <ul className="warn small practice-problems" role="alert">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {config.error && <p className="err small">The market settings could not be read: {config.error}</p>}
      <button type="submit" className="btn primary" disabled={busy || !cfg}>
        {busy ? "Opening…" : "Open the practice market"}
      </button>
    </form>
  );
}
