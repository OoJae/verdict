// Open a market in practice mode: an ADA/USD threshold market whose resolver
// is the acting practice wallet's own key, so its whole life can be tried
// here, the proposal included; or the practice keeper's, which proposes from
// the Kraken and Coinbase closes once the clock is a minute past the
// observation time (spec §10, PM10). The keeper is offered only for a market
// whose minute the sources serve now in real time; otherwise the form says
// why, and where the clock would have to be. The trading and resolution
// windows have the protocol's minimums.

import { type FormEvent, useEffect, useId, useState } from "react";

import { useClient } from "../../data/ClientContext";
import type { PracticeResolver } from "../../data/practice";
import { formatWindow } from "../../lib/format";
import { clockMoved, useNow, useQuery } from "../../lib/hooks";
import { href } from "../../lib/router";
import { UnitInput } from "../UnitInput";
import { useRunner } from "../useRunner";
import "../../practice.css";
import { keeperOffer } from "./keeperView";
import { utcMinute } from "./time";

const MIN = 60_000;
const THRESHOLD = /^[0-9]{1,6}(\.[0-9]{1,6})?$/;

/** Whole minutes typed in a field, or null. */
const minutes = (v: string) => (/^[0-9]{1,6}$/.test(v.trim()) ? Number(v.trim()) * MIN : null);

export function PracticeCreate() {
  const { client, version, practice, practiceAccount, invalidate } = useClient();
  const config = useQuery(() => client.readConfig(), [client, version], 0);
  const { run, busy } = useRunner();
  const [threshold, setThreshold] = useState("");
  const [trading, setTrading] = useState("");
  const [resolution, setResolution] = useState("");
  const [tried, setTried] = useState(false);
  const [resolver, setResolver] = useState<PracticeResolver>("wallet");
  const [moving, setMoving] = useState(false);
  const [moveError, setMoveError] = useState<string | null>(null);
  const now = useNow(1000);
  const resolverName = useId();
  // What the sources serve moves with real time, not the practice clock: look again each half minute.
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 30_000);
    return () => clearInterval(id);
  }, []);

  const cfg = config.data?.current ?? null;
  const minTrading = cfg?.minTradingWindow ?? null;
  const minResolution = cfg?.minResolutionWindow ?? null;
  // Empty fields take the protocol's minimum.
  const tradingMs = trading.trim() === "" ? minTrading : minutes(trading);
  const resolutionMs = resolution.trim() === "" ? minResolution : minutes(resolution);
  const observed = useQuery(
    () => (practice && tradingMs !== null && resolutionMs !== null ? practice.observationOf({ tradingMs, resolutionMs }) : Promise.resolve(null)),
    [practice, version, tradingMs, resolutionMs, now],
    0,
  );
  if (!practice || !practiceAccount) return null;

  const minMinutes = (ms: number | null) => (ms === null ? 1 : Math.ceil(ms / MIN));
  const offer = keeperOffer(practice.keeper, observed.data ?? null, now);
  const chosen: PracticeResolver = offer.offered ? resolver : "wallet";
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
      const made = await practice.createMarket(practiceAccount.ctx, { threshold: typed, tradingMs, resolutionMs }, { resolver: chosen });
      marketId = made.marketId;
      return made.txHash;
    });
    if (ok && marketId) window.location.hash = href.market(marketId);
  };

  /** Move the practice clock to where a market opened would be observed at a minute the keeper answers. */
  const moveTo = async (at: number) => {
    setMoving(true);
    setMoveError(null);
    try {
      await practice.jumpTo(at);
      clockMoved();
    } catch (e) {
      setMoveError(e instanceof Error ? e.message : String(e));
    } finally {
      setMoving(false);
      invalidate();
    }
  };

  return (
    <form className="card practice-create" onSubmit={submit} noValidate aria-labelledby="practice-create-title">
      <h2 id="practice-create-title">Open a practice market</h2>
      <p className="muted small">
        Will ADA/USD be at or above a threshold when trading closes? Choose who proposes the result once trading has
        closed: the practice wallet's own key, so you propose it yourself, or the practice keeper.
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
      <fieldset className="practice-resolver">
        <legend className="label">Who proposes the result</legend>
        <label className="check-row small">
          <input type="radio" name={resolverName} value="wallet" checked={chosen === "wallet"} onChange={() => setResolver("wallet")} />
          This practice wallet, by hand
        </label>
        {offer.offered ? (
          <label className="check-row small">
            <input type="radio" name={resolverName} value="keeper" checked={chosen === "keeper"} onChange={() => setResolver("keeper")} />
            The practice keeper, from the Kraken and Coinbase closes
          </label>
        ) : (
          <div className="practice-resolver-note small muted">
            <p>{offer.note}</p>
            {offer.jumpTo !== null && (
              <button type="button" className="btn small" disabled={moving || busy} onClick={() => void moveTo(offer.jumpTo!)}>
                {moving ? "Moving…" : `Move the clock to ${utcMinute(offer.jumpTo)}`}
              </button>
            )}
            {moveError && (
              <p className="err" role="alert">
                {moveError}
              </p>
            )}
          </div>
        )}
        {chosen === "keeper" && (
          <p className="small muted">
            The keeper reads the closes the question names from a minute after trading closes, when the clock moves past it
            or when you run it, and proposes from them. Its proposal faces the challenge window like any other.
          </p>
        )}
      </fieldset>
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
