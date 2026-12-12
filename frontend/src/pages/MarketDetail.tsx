import { useEffect, useState } from "react";
import { ActionPanel } from "../components/ActionPanel";
import { AttestorPanel } from "../components/AttestorPanel";
import { DaoPollPanel } from "../components/DaoPollPanel";
import { DisputePanel } from "../components/DisputePanel";
import { MarketWarningsCard } from "../components/MarketWarnings";
import { KeeperCard } from "../components/practice/Keeper";
import { PracticeMarketTools } from "../components/practice/PracticeMarketTools";
import { OrderBookCard } from "../components/OrderBook";
import { QuestionPanel } from "../components/QuestionPanel";
import { TradePanel } from "../components/TradePanel";
import { CurvesCard } from "../components/liquidity/Curves";
import { WadaNote } from "../components/liquidity/Wada";
import { Copy } from "../components/Copy";
import { CoverLink } from "../components/data/CoverLink";
import { TradeTape } from "../components/data/TradeTape";
import { Countdown } from "../components/Countdown";
import { LoadState } from "../components/LoadState";
import { PhaseBadge } from "../components/PhaseBadge";
import { PriceSeal } from "../components/PriceSeal";
import { Timeline } from "../components/Timeline";
import { groupLabel } from "../data/attestor";
import { useClient } from "../data/ClientContext";
import { nextDeadline, phaseOf } from "../data/phase";
import type { Credential, DaoInfo, Market, Resolver } from "../data/types";
import { NETWORK } from "../env";
import {
  credentialKind,
  formatBps,
  collateralSymbol,
  formatCollateral,
  formatCount,
  formatDateTime,
  formatRelative,
  formatWindow,
  shortAddress,
  shortHex,
  txUrl,
} from "../lib/format";
import { useNow, useQuery } from "../lib/hooks";
import { isWadaAsset } from "../lib/faucet";
import { keepTogether } from "../lib/keep";
import { noPoolsNote } from "../lib/market";
import { useDocumentTitle, useStickyTop } from "../lib/page";
import { explorerTx } from "../lib/explorer";
import { forgetPending, pendingMarket } from "../lib/pending";
import { href, pageTitle, QUESTION_TRANSITION, rememberedTitle } from "../lib/router";
import { useActor } from "../wallet/useActor";

/** The market id, and a link to the transaction that holds the market's UTxO now. */
export function MarketIdLine({ m }: { m: Market }) {
  const tx = explorerTx(m.beaconRef?.txHash);
  return (
    <>
      <span className="label">Market</span> <Copy value={m.datum.marketId} display={shortHex(m.datum.marketId, 10, 8)} label="market id" />
      {tx && (
        <>
          {" · "}
          <a href={tx} target="_blank" rel="noreferrer">
            market UTxO on the explorer
          </a>
        </>
      )}
    </>
  );
}

/** The pool's UTxOs, each linked to the transaction that made it. */
export function PoolTable({ m }: { m: Market }) {
  return (
    <table className="table">
      <thead>
        <tr><th>UTxO</th><th className="num">Collateral</th></tr>
      </thead>
      <tbody>
        {m.pools.map((p) => {
          const ref = `${shortHex(p.ref.txHash)}#${p.ref.outputIndex}`;
          const tx = explorerTx(p.ref.txHash);
          return (
            <tr key={`${p.ref.txHash}#${p.ref.outputIndex}`}>
              <td className="mono">
                {tx ? (
                  <a href={tx} target="_blank" rel="noreferrer">
                    {ref}
                  </a>
                ) : (
                  ref
                )}
              </td>
              <td className="num mono">{formatCollateral(p.collateral, m.datum.collateral)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Cred({ c, label }: { c: Credential; label?: string }) {
  return (
    <span>
      <span className="tag">{credentialKind(c)}</span> <Copy value={c.hash} display={shortHex(c.hash)} label={label} />
    </span>
  );
}

function PerOutcome({ r, tight }: { r: Extract<Resolver, { type: "PerOutcome" }>; tight?: boolean }) {
  return (
    <div className={tight ? "stack tight" : "stack"}>
      <div>Yes: <Cred c={r.yes} label="Yes resolver hash" /></div>
      <div>No: <Cred c={r.no} label="No resolver hash" /></div>
      <div>Void: <Cred c={r.void} label="Void resolver hash" /></div>
    </div>
  );
}

function ResolverView({ m, dao }: { m: Market; dao: DaoInfo | null }) {
  const r = m.datum.resolver;
  if (m.attestor) {
    return (
      <div className="stack tight">
        <div>Attestor group: any {groupLabel(m.attestor)} attestors sign</div>
        <details className="hashes">
          <summary className="muted small">Group credential</summary>
          <Cred c={r.type === "Single" ? r.credential : { type: "Script", hash: m.attestor.hash }} label="resolver hash" />
        </details>
      </div>
    );
  }
  if (r.type === "Single") return <Cred c={r.credential} label="resolver hash" />;
  if (!m.dao) return <PerOutcome r={r} />;
  return (
    <div className="stack tight">
      <div>
        DAO poll: {dao?.stakeToken.label ?? "DAO"} stakers decide{m.dao.version === "v1" ? " · original effects build" : ""}
      </div>
      <details className="hashes">
        <summary className="muted small">Effect scripts, one per side</summary>
        <PerOutcome r={r} tight />
      </details>
    </div>
  );
}

function Terms({ m }: { m: Market }) {
  const d = m.datum;
  const rows: [string, React.ReactNode][] = [
    ["Unit", formatCollateral(d.unit, d.collateral)],
    ["Collateral asset", <Copy key="c" value={d.collateral.policy + d.collateral.name} display={`${shortHex(d.collateral.policy)}.${collateralSymbol(d.collateral)}`} label="collateral asset id" />],
    ["Mint fee", formatBps(d.mintFeeBps)],
    ["Creator share of residual", formatBps(d.creatorShareBps)],
    ["Cutoff", formatDateTime(d.cutoff)],
    ["Resolve after", formatDateTime(d.resolveAfter)],
    ["Resolution timeout", formatDateTime(d.resolutionTimeout)],
    ["Challenge window", formatWindow(d.challengeWindow)],
    ["Claim deadline", formatDateTime(d.claimDeadline)],
    ["Creator", <Copy key="cr" value={d.creator} display={shortAddress(d.creator)} label="creator address" />],
    ["Fee address", <Copy key="fa" value={d.feeAddress} display={shortAddress(d.feeAddress)} label="fee address" />],
  ];
  return (
    <>
      <dl className="kv ledger">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <WadaNote asset={d.collateral} />
    </>
  );
}

/** Where the sticky side column sits below the header (64 px) when it fits in the viewport. */
const SIDE_TOP_PX = 88;

/**
 * The market's question as its page title: the shared element of the page
 * change from its row. Its dates, pair and amounts never break across lines.
 */
function CaseTitle({ children }: { children: string }) {
  return (
    <h1 className="case-title" style={{ viewTransitionName: QUESTION_TRANSITION }}>
      {keepTogether(children)}
    </h1>
  );
}
/** How often a market just created from this browser is looked for while its transaction is not in a block. */
const PENDING_POLL_MS = 5_000;

export function MarketDetailPage({ id }: { id: string }) {
  const { client, version } = useClient();
  const now = useNow(1000);
  const actor = useActor();
  // A market created here a moment ago may not be in a block yet: look for it more often until it is.
  const pending = pendingMarket(id, now);
  const [waiting, setWaiting] = useState(false);
  const mq = useQuery(() => client.getMarket(id), [client, id, version, waiting], waiting ? PENDING_POLL_MS : 20_000);
  useEffect(() => {
    setWaiting(mq.data === null && pending !== null);
    if (mq.data) forgetPending(id);
  }, [mq.data, pending !== null, id]); // eslint-disable-line react-hooks/exhaustive-deps
  const [side, setSide] = useState<HTMLDivElement | null>(null);
  const sideTop = useStickyTop(side, SIDE_TOP_PX);
  useDocumentTitle(
    pageTitle({ page: "market", id }, mq.data?.question?.title ?? (mq.data === null ? (pending ? "Waiting for the market" : "Market not found") : null)),
  );
  // Read through the action context: every address of the connected account, not only its change address.
  const pq = useQuery(
    () => (actor.ctx ? client.positionsOf(actor.ctx) : Promise.resolve([])),
    [client, actor.ctx?.address, version],
  );
  const held = mq.data?.datum.collateral;
  const bq = useQuery(
    () => (actor.ctx && held ? client.balancesOf(actor.ctx, held) : Promise.resolve(null)),
    [client, actor.ctx?.address, version, held && held.policy + held.name],
  );
  const venue = client.venueStatus();
  const bookQ = useQuery(
    () => (venue.deployed ? client.orderBook(id, actor.ctx?.address ?? null) : Promise.resolve(undefined)),
    [client, id, actor.ctx?.address, version, venue.deployed],
  );
  const isDao = !!mq.data?.dao;
  const daoQ = useQuery(() => (isDao ? client.daoInfo() : Promise.resolve(null)), [client, version, isDao]);

  if (mq.data === undefined) {
    // Opened from the list: its question shows at once, while the rest of the market is read.
    const known = mq.error ? null : rememberedTitle(id);
    return (
      <section>
        <a href={href.markets} className="back">← Markets</a>
        {known ? (
          <div className="case-head">
            <div className="case-main">
              <div className="case-meta">
                <span className="muted small">Reading the market…</span>
              </div>
              <CaseTitle>{known}</CaseTitle>
            </div>
          </div>
        ) : (
          <h1>{mq.error ? "The market could not be read" : "Loading market…"}</h1>
        )}
        <LoadState q={mq} label="Reading the market from the chain…" />
      </section>
    );
  }
  const m = mq.data;
  if (!m && pending) {
    return (
      <section>
        <a href={href.markets} className="back">← Markets</a>
        <div className="page-head">
          <div>
            <span className="eyebrow">Market <span className="keep">{shortHex(id, 8, 6)}</span></span>
            <h1>Waiting for the market to appear on chain…</h1>
          </div>
        </div>
        <div className="card">
          <p>
            You created this market {formatRelative(pending.at, now)} in transaction{" "}
            <a href={txUrl(NETWORK, pending.txHash)} target="_blank" rel="noreferrer" className="mono">
              {shortHex(pending.txHash)}
            </a>
            . It shows here once that transaction is in a block, usually within a minute. This page checks again every
            few seconds.
          </p>
          {/* Announced when it changes; the time above ticks every second, so it stays out of the live region. */}
          <p className="muted small" aria-live="polite">
            {mq.error ? `The last check could not read the chain (${mq.error}); trying again.` : ""}
          </p>
        </div>
      </section>
    );
  }
  if (!m && mq.error) {
    return (
      <section>
        <a href={href.markets} className="back">← Markets</a>
        <h1>The market could not be read</h1>
        <LoadState q={mq} label="" />
      </section>
    );
  }
  if (!m) {
    return (
      <section>
        <a href={href.markets} className="back">← Markets</a>
        <div className="page-head">
          <div>
            <span className="eyebrow">Market <span className="keep">{shortHex(id, 8, 6)}</span></span>
            <h1>Market not found</h1>
          </div>
        </div>
        <div className="card">
          <p>
            No market with this id was found. <a href={href.markets}>Back to markets</a>
          </p>
        </div>
      </section>
    );
  }
  const d = m.datum;
  const info = phaseOf(d, now);
  const nd = nextDeadline(d, now);
  const position = pq.data?.find((p) => p.marketId === d.marketId) ?? null;
  const total = m.pools.reduce((s, p) => s + p.collateral, 0n);
  // Keyed by market: a check run on one market must not show on the next.
  const question = <QuestionPanel key={`question:${d.marketId}`} m={m} now={now} />;
  const dao = daoQ.data ?? null;
  const poll = m.dao ? (
    <DaoPollPanel m={m} dao={dao} now={now} />
  ) : m.attestor ? (
    <AttestorPanel key={`attestor:${d.marketId}`} m={m} now={now} />
  ) : null;
  const tradeFirst = info.phase === "Trading" && venue.deployed;
  // On a wADA market what an action pays is wrapped from ADA in the same transaction: the ADA balance is what counts.
  const wallet = bq.data ? (isWadaAsset(d.collateral) ? bq.data.lovelace : bq.data.collateral) : null;
  const positionPanel = (
    <ActionPanel key={d.marketId} market={m} info={info} position={position} collateralBalance={wallet} />
  );
  const trade = (
    <TradePanel
      key={`trade:${d.marketId}`}
      market={m}
      info={info}
      position={position}
      collateralBalance={wallet}
      book={bookQ.data}
      venue={venue}
    />
  );
  const book = (
    <OrderBookCard
      symbol={collateralSymbol(m.datum.collateral)}
      unit={m.datum.unit}
      collateral={m.datum.collateral}
      venue={venue}
      book={bookQ.data}
      error={bookQ.error}
      loading={bookQ.loading}
      trading={info.phase === "Trading"}
    />
  );
  const curves = <CurvesCard key={`curves:${d.marketId}`} market={m} info={info} position={position} />;

  // The trade tape follows the book and the curves: in the lead while it trades, in the rest after.
  const tape = <TradeTape key={`tape:${d.marketId}`} m={m} now={now} />;

  return (
    <section>
      <a href={href.markets} className="back">← Markets</a>
      <div className="case-head">
        <div className="case-main">
          <div className="case-meta">
            <PhaseBadge phase={info.phase} effective={info.effective} />
            {nd && <Countdown at={nd.at} now={now} label={nd.label} />}
            <span className="copy">
              <MarketIdLine m={m} />
            </span>
          </div>
          <CaseTitle>{m.question?.title ?? "Untitled market"}</CaseTitle>
          {mq.error && <p className="warn small case-note">Could not refresh this market ({mq.error}); showing the last read.</p>}
        </div>
        {(info.phase === "Trading" || info.phase === "Closed") && (
          <div className="case-price">
            <span className="label">Implied price</span>
            <PriceSeal yes={m.impliedYes} unit={d.unit} collateral={d.collateral} />
          </div>
        )}
      </div>

      <PracticeMarketTools m={m} />

      {/* Wide screens: the warnings and (while trading) the book lead the left
          column, the rest follows, and the side column holds the panels. The
          left column reads as one document; the side column's cards are the
          page's only raised surfaces. Narrow screens stack them (styles.css,
          900 px): the warnings, the side column, then the book and the rest. */}
      <div className="detail-grid ordered">
        {(info.phase === "Trading" || (m.warnings?.length ?? 0) > 0) && (
          <div className="stack lead">
            <MarketWarningsCard m={m} />
            {info.phase === "Trading" && book}
            {info.phase === "Trading" && curves}
            {info.phase === "Trading" && tape}
          </div>
        )}

        <div ref={setSide} className="stack side-col sticky" style={{ top: sideTop }}>
          {/* While the book trades, Trade leads; once it cannot (no order script,
              or past the cutoff) the position's own actions come first. */}
          {tradeFirst ? [trade, positionPanel] : [positionPanel, trade]}
          <CoverLink m={m} now={now} />
        </div>

        <div className="stack rest">
          {question}
          {poll}
          <KeeperCard m={m} />
          <DisputePanel key={`dispute:${d.marketId}`} m={m} now={now} />
          {info.phase !== "Trading" && book}
          {info.phase !== "Trading" && curves}
          {info.phase !== "Trading" && tape}

          <div className="card">
            <h2>Resolver, guardian and timeline</h2>
            <dl className="kv">
              <div>
                <dt>Resolver{m.labels.resolver && !m.dao && !m.attestor ? ` · ${m.labels.resolver}` : ""}</dt>
                <dd><ResolverView m={m} dao={dao} /></dd>
              </div>
              <div>
                <dt>Guardian{m.labels.guardian ? ` · ${m.labels.guardian}` : ""}</dt>
                <dd><Cred c={d.guardian} label="guardian hash" /></dd>
              </div>
            </dl>
            <p className="muted small">
              {m.dao
                ? "Ending a DAO poll proposes its winner inside [resolve after, resolution timeout]."
                : m.attestor
                  ? "A proposal carrying the attestor group's signature can be submitted by anyone inside [resolve after, resolution timeout]."
                  : "The resolver proposes inside [resolve after, resolution timeout]."}{" "}
              {m.dispute
                ? "The proposal becomes final after the challenge window unless someone disputes it by locking a bond; a disputed market waits for the arbiter, and if the arbiter does not decide, anyone can let the proposal stand near the end."
                : "The proposal becomes final after the challenge window unless the guardian vetoes; a vetoed market is Disputed until the guardian arbitrates, or Void if it does not decide in time."}{" "}
              With no proposal by the timeout, every token pays half a unit.
            </p>
            <Timeline m={d} now={now} createdAt={m.createdAt} disputes={!!m.dispute} />
          </div>

          <div className="card">
            <h2>Terms</h2>
            <Terms m={m} />
          </div>

          <div className="card">
            <h2>Pools</h2>
            <div className="figures compact">
              <div className="figure"><div className="label">Collateral</div><div className="mono">{formatCollateral(total, m.datum.collateral)}</div></div>
              <div className="figure"><div className="label">YES supply</div>{m.supply ? <div className="mono">{formatCount(m.supply.yes)}</div> : <div className="muted" title="The supply could not be read">unknown</div>}</div>
              <div className="figure"><div className="label">NO supply</div>{m.supply ? <div className="mono">{formatCount(m.supply.no)}</div> : <div className="muted" title="The supply could not be read">unknown</div>}</div>
              <div className="figure"><div className="label">Pool UTxOs</div><div className="mono">{m.pools.length}</div></div>
            </div>
            {m.pools.length > 0 ? (
              <PoolTable m={m} />
            ) : (
              <p className="muted small">{noPoolsNote(info.phase, m.supply)}</p>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
