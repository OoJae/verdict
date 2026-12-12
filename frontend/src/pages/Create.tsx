// Page 5: open a market on an ADA/USD threshold, resolved by the attestor
// group. The creator signs one transaction; no resolver key co-signs, because
// the group's credential is a script (C11 asks consent of keys only). The
// preview shows the exact question text the market commits to.

import { useMemo, useState } from "react";
import { adaUsdQuestion, adaUsdTimeline, DEFAULT_TTL_MS } from "verdict-off-chain";

import { Quote } from "../components/ActionPanel";
import { LoadState } from "../components/LoadState";
import { useNotices } from "../components/Notices";
import { UnitInput } from "../components/UnitInput";
import { CLAIM_MS } from "../data/chain/ChainClient";
import { useClient } from "../data/ClientContext";
import { type CreatedMarket, VerdictError } from "../data/client";
import { challengeOf, finalityText, type Guardian, guardianLabel, guardianOf } from "../data/guardian";
import { guardianMultisig } from "../deployments";
import { NETWORK } from "../env";
import { formatAda, formatBps, formatCollateral, formatRelative, formatWindow, shortHex, txUrl } from "../lib/format";
import { useNow, useQuery } from "../lib/hooks";
import { keepTogether } from "../lib/keep";
import { rememberPending } from "../lib/pending";
import { href } from "../lib/router";
import { friendlyWalletError } from "../wallet/errors";
import { useActor } from "../wallet/useActor";
import { useWallet } from "../wallet/WalletContext";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TRADING = [10 * MIN, 30 * MIN, HOUR, 6 * HOUR, DAY, 7 * DAY];
const RESOLUTION = [30 * MIN, HOUR, 6 * HOUR, DAY];

/** What a market opened here locks per complete set (the client's MARKET_UNIT). */
const UNIT = 2_000_000n;
/** Lovelace the market UTxO holds until the creator retires it (the SDK's DEFAULT_MARKET_LOVELACE). */
const MARKET_LOVELACE = 3_000_000n;
const THRESHOLD = /^[0-9]{1,6}(\.[0-9]{1,6})?$/;

/** A time as the question states it: "2026-12-11 19:41 UTC". */
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";

/** The mean of both sources' closes, to four decimals, or null when neither answered. */
function spotOf(o: { kraken: number | null; coinbase: number | null } | undefined): string | null {
  if (!o) return null;
  const xs = [o.kraken, o.coinbase].filter((x): x is number => x !== null && x > 0);
  if (xs.length === 0) return null;
  return (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(4);
}

/**
 * What happens after the cutoff, under the live config's guardian. A market
 * with no proposal times out: every token pays half a unit, and it has no
 * result, so nothing that waits on its result (a when_verdict grant) pays.
 */
export function ChallengeNote({ guardian }: { guardian: Guardian }) {
  return (
    <p className="muted small">
      {finalityText(guardian)} If no proposal lands in time, the market times out and every YES and every NO pays half a
      unit. A market that times out has no result, so a contract that waits on its result, such as a when_verdict grant,
      never pays out. After the claim deadline you can take back the market's ADA by retiring it with Verdict's
      command-line tool.
    </p>
  );
}

export function CreatePage() {
  const { client, version, invalidate } = useClient();
  const actor = useActor();
  const wallet = useWallet();
  const { notify } = useNotices();
  const now = useNow(1000);
  const config = useQuery(() => client.readConfig(), [client, version]);
  const group = useQuery(() => client.attestorInfo(), [client]);
  const dispute = useQuery(() => client.disputeInfo(), [client]);
  // The latest closes: the minute candles that opened before this minute.
  const spot = useQuery(() => client.observe(Math.floor(Date.now() / MIN) * MIN), [client], 60_000);

  const [threshold, setThreshold] = useState("");
  const [tradingMs, setTradingMs] = useState(HOUR);
  const [resolutionMs, setResolutionMs] = useState(HOUR);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<CreatedMarket | null>(null);

  const cfg = config.data?.current ?? null;
  // The text says how a proposal can be challenged, from the live config's guardian.
  const disputeRead = dispute.data !== undefined || dispute.error !== null;
  const guardian = cfg && disputeRead ? guardianOf(cfg.guardian, { multisig: guardianMultisig(), dispute: dispute.data ?? null }) : null;
  const spotText = spotOf(spot.data);
  const typed = threshold.trim();
  const valid = THRESHOLD.test(typed) && Number(typed) > 0;

  // The preview's times use this clock; the transaction fixes them from the
  // chain's time when it is built, a few seconds later.
  const minuteNow = Math.floor(now / 5_000) * 5_000;
  const challenge = guardian ? challengeOf(guardian) : null;
  const preview = useMemo(() => {
    if (!cfg || !challenge) return null;
    const t = adaUsdTimeline(cfg, minuteNow, { tradingMs, resolutionMs, claimMs: CLAIM_MS });
    return { t, question: adaUsdQuestion(valid ? typed : "<threshold>", t.cutoff, challenge) };
  }, [cfg, challenge, minuteNow, tradingMs, resolutionMs, typed, valid]);

  const blocked =
    actor.blocked ??
    (group.data === null ? "This build has no attestor group, so it cannot open markets here." : null) ??
    (cfg?.paused ? "Governance has paused new markets." : null);

  const create = async () => {
    if (!actor.ctx || !valid) return;
    setBusy(true);
    try {
      const r = await client.createMarket(actor.ctx, { threshold: typed, tradingMs, resolutionMs });
      // Its page waits for the block instead of saying the market does not exist.
      if (client.mode === "chain") rememberPending(r.marketId, r.txHash);
      setCreated(r);
      notify({ kind: "success", title: "Market created", txHash: r.txHash, simulated: client.mode === "mock" });
      invalidate();
      void wallet.refresh();
    } catch (e) {
      notify({
        kind: "error",
        title: "Creating the market failed",
        detail: e instanceof VerdictError ? e.message : friendlyWalletError(e, "sign"),
      });
    } finally {
      setBusy(false);
    }
  };

  const windowOptions = (all: number[], min: number | undefined, value: number, set: (v: number) => void, label: string) => (
    <label className="field">
      <span>{label}</span>
      <select value={value} onChange={(e) => set(Number(e.target.value))}>
        {all.map((ms) => (
          <option key={ms} value={ms} disabled={min !== undefined && ms < min}>
            {formatWindow(ms)}
            {min !== undefined && ms < min ? " (below the protocol's minimum)" : ""}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <section>
      <div className="page-head">
        <div>
          <span className="eyebrow">
            {NETWORK} · ADA/USD · attestor group{group.data ? ` ${group.data.threshold} of ${group.data.size}` : ""}
          </span>
          <h1>Create a market</h1>
          <p className="lede">
            Open a market on whether ADA/USD is at or above a price at a set minute. The attestor group resolves it: each
            member reads the same two exchanges at that minute on its own, and the group can propose only when
            {group.data ? ` ${group.data.threshold} of its ${group.data.size}` : " a threshold of its"} members agree.
            You sign one transaction; no resolver co-signs.
          </p>
        </div>
      </div>

      {created && (
        <div className="card created">
          <h2>Market created</h2>
          <p>
            Market <span className="mono">{shortHex(created.marketId, 10, 8)}</span>
            {client.mode === "chain" ? (
              <>
                {" "}in transaction{" "}
                <a href={txUrl(NETWORK, created.txHash)} target="_blank" rel="noreferrer" className="mono">
                  {shortHex(created.txHash)}
                </a>
                . It appears in the list once the transaction is in a block, usually within a minute; its page waits
                for that.
              </>
            ) : (
              <> (simulated).</>
            )}
          </p>
          <a className="btn primary" href={href.market(created.marketId)}>
            Open the market
          </a>
        </div>
      )}

      <div className="detail-grid">
        <div className="stack">
          <div className="card">
            <h2>Question</h2>
            <label className="field">
              <span>
                Threshold, USD per ADA
                {spotText && (
                  <>
                    {" "}
                    · now about {spotText}{" "}
                    <button type="button" className="link-btn" onClick={() => setThreshold(spotText)}>
                      use
                    </button>
                  </>
                )}
              </span>
              <UnitInput
                unit="USD"
                inputMode="decimal"
                placeholder={spotText ?? "0.4500"}
                value={threshold}
                onChange={(e) => setThreshold(e.target.value)}
              />
            </label>
            {typed !== "" && !valid && <p className="warn small">Up to six digits on each side of the point, like 0.4500.</p>}
            <p className="muted small">
              The digits are part of the question as written: 0.4500 and 0.45 are different questions with different hashes.
            </p>
            {windowOptions(TRADING, cfg?.minTradingWindow, tradingMs, setTradingMs, "Trading closes after")}
            {preview && (
              <p className="muted small">
                That is {utc(preview.t.cutoff)}, {formatRelative(preview.t.cutoff, now)}: the time counts from the end of
                the transaction's validity, up to {formatWindow(DEFAULT_TTL_MS)} after you sign, and is rounded up to a
                whole minute.
              </p>
            )}
            {windowOptions(RESOLUTION, cfg?.minResolutionWindow, resolutionMs, setResolutionMs, "Then a proposal may land within")}
          </div>

          {preview && (
            <div className="card">
              <h2>What the market commits to</h2>
              <p className="q-title preview-title">{keepTogether(preview.question.title)}</p>
              <p className="muted small">{preview.question.description}</p>
              <dl className="kv">
                <div>
                  <dt>Sources</dt>
                  <dd>
                    <ul className="plain small">
                      {preview.question.sources.map((s) => (
                        <li key={s} className="mono">{s}</li>
                      ))}
                    </ul>
                  </dd>
                </div>
                <div>
                  <dt>Void rule</dt>
                  <dd className="small">{preview.question.voidRule}</dd>
                </div>
              </dl>
              <p className="muted small">
                The market stores the SHA-256 of this text. The transaction's CIP-20 message states the threshold and the
                minute, so anyone can rebuild the text from the chain and check it against that hash.
              </p>
            </div>
          )}
        </div>

        <div className="stack">
          <div className="card">
            <h2>Terms</h2>
            {cfg && preview && guardian ? (
              <Quote
                rows={[
                  ["Trading closes and the price is read", utc(preview.t.cutoff)],
                  ["Proposals accepted until", utc(preview.t.resolutionTimeout)],
                  ["Challenge window", formatWindow(cfg.challengeWindow)],
                  ["Guardian", guardianLabel(guardian)],
                  ["Claims until", utc(preview.t.claimDeadline)],
                  ["Collateral per set", formatCollateral(UNIT > cfg.minUnit ? UNIT : cfg.minUnit)],
                  [`Mint fee (your share ${formatBps(cfg.creatorShareBps)})`, formatBps(cfg.mintFeeBps)],
                  ["Resolver", group.data ? `attestor group, ${group.data.threshold} of ${group.data.size}` : "attestor group"],
                  ["Creation fee", formatAda(cfg.creationFeeLovelace)],
                  ["Held by the market until you retire it", formatAda(MARKET_LOVELACE)],
                ]}
              />
            ) : (
              <LoadState q={config} label="Reading the governed configuration…" inline />
            )}
            {guardian && <ChallengeNote guardian={guardian} />}
            {actor.note && <p className="muted small">{actor.note}</p>}
            {blocked && <p className="warn small">{blocked}</p>}
            <button type="button" className="btn primary block" disabled={!!blocked || !valid || busy || !cfg} onClick={create}>
              {busy ? "Working…" : "Create market"}
            </button>
          </div>
          {group.data && (
            <div className="card">
              <h2>The attestor group</h2>
              <p className="muted small">
                Members hold shares of one BLS key, dealt {group.data.threshold} of {group.data.size}. Each signs only what
                it read from the sources; {group.data.threshold} partial signatures combine into the group's signature,
                which the market checks on chain in one pairing. The group answers while its members' keeper program
                runs.
              </p>
              <dl className="kv">
                <div>
                  <dt>Credential</dt>
                  <dd className="mono small">{shortHex(group.data.hash, 10, 8)}</dd>
                </div>
                <div>
                  <dt>Messages start with</dt>
                  <dd className="mono small">{group.data.networkTag}</dd>
                </div>
              </dl>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
