import { ActionPanel } from "../components/ActionPanel";
import { AttestorPanel } from "../components/AttestorPanel";
import { DaoPollPanel } from "../components/DaoPollPanel";
import { MarketWarningsCard } from "../components/MarketWarnings";
import { OrderBookCard } from "../components/OrderBook";
import { QuestionPanel } from "../components/QuestionPanel";
import { TradePanel } from "../components/TradePanel";
import { Copy } from "../components/Copy";
import { Countdown } from "../components/Countdown";
import { PhaseBadge } from "../components/PhaseBadge";
import { Timeline } from "../components/Timeline";
import { groupLabel } from "../data/attestor";
import { useClient } from "../data/ClientContext";
import { nextDeadline, phaseOf } from "../data/phase";
import type { Credential, DaoInfo, Market, Resolver } from "../data/types";
import {
  credentialKind,
  formatBps,
  collateralSymbol,
  formatCollateral,
  formatCount,
  formatDateTime,
  formatWindow,
  shortAddress,
  shortHex,
} from "../lib/format";
import { useNow, useQuery } from "../lib/hooks";
import { href } from "../lib/router";
import { useActor } from "../wallet/useActor";

function Cred({ c }: { c: Credential }) {
  return (
    <span>
      <span className="tag">{credentialKind(c)}</span> <Copy value={c.hash} display={shortHex(c.hash)} />
    </span>
  );
}

function PerOutcome({ r, tight }: { r: Extract<Resolver, { type: "PerOutcome" }>; tight?: boolean }) {
  return (
    <div className={tight ? "stack tight" : "stack"}>
      <div>Yes: <Cred c={r.yes} /></div>
      <div>No: <Cred c={r.no} /></div>
      <div>Void: <Cred c={r.void} /></div>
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
          <Cred c={r.type === "Single" ? r.credential : { type: "Script", hash: m.attestor.hash }} />
        </details>
      </div>
    );
  }
  if (r.type === "Single") return <Cred c={r.credential} />;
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
    ["Collateral asset", <Copy key="c" value={d.collateral.policy + d.collateral.name} display={`${shortHex(d.collateral.policy)}.${collateralSymbol(d.collateral)}`} />],
    ["Mint fee", formatBps(d.mintFeeBps)],
    ["Creator share of residual", formatBps(d.creatorShareBps)],
    ["Cutoff", formatDateTime(d.cutoff)],
    ["Resolve after", formatDateTime(d.resolveAfter)],
    ["Resolution timeout", formatDateTime(d.resolutionTimeout)],
    ["Challenge window", formatWindow(d.challengeWindow)],
    ["Claim deadline", formatDateTime(d.claimDeadline)],
    ["Creator", <Copy key="cr" value={d.creator} display={shortAddress(d.creator)} />],
    ["Fee address", <Copy key="fa" value={d.feeAddress} display={shortAddress(d.feeAddress)} />],
  ];
  return (
    <dl className="kv">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function MarketDetailPage({ id }: { id: string }) {
  const { client, version } = useClient();
  const now = useNow(1000);
  const actor = useActor();
  const mq = useQuery(() => client.getMarket(id), [client, id, version]);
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

  if (mq.error) return <div className="card err">{mq.error}</div>;
  if (mq.loading && !mq.data) return <div className="card muted">Loading market…</div>;
  const m = mq.data;
  if (!m) {
    return (
      <div className="card">
        Market not found. <a href={href.markets}>Back to markets</a>
      </div>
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
  const book = (
    <OrderBookCard
      symbol={collateralSymbol(m.datum.collateral)}
      venue={venue}
      book={bookQ.data}
      error={bookQ.error}
      loading={bookQ.loading}
      trading={info.phase === "Trading"}
    />
  );

  return (
    <section>
      <a href={href.markets} className="back">← Markets</a>
      <div className="page-head">
        <div>
          <div className="row gap wrap">
            <PhaseBadge phase={info.phase} effective={info.effective} />
            {nd && <Countdown at={nd.at} now={now} label={nd.label} />}
          </div>
          <h1>{m.question?.title ?? "Untitled market"}</h1>
          <div className="muted small">
            Market <Copy value={d.marketId} display={shortHex(d.marketId, 10, 8)} />
          </div>
        </div>
      </div>

      <div className="detail-grid">
        <div className="stack">
          <MarketWarningsCard m={m} />
          {info.phase === "Trading" ? (
            <>
              {book}
              {question}
              {poll}
            </>
          ) : (
            <>
              {question}
              {poll}
              {book}
            </>
          )}

          <div className="card">
            <h2>Resolver, guardian and timeline</h2>
            <dl className="kv">
              <div>
                <dt>Resolver{m.labels.resolver && !m.dao && !m.attestor ? ` · ${m.labels.resolver}` : ""}</dt>
                <dd><ResolverView m={m} dao={dao} /></dd>
              </div>
              <div>
                <dt>Guardian{m.labels.guardian ? ` · ${m.labels.guardian}` : ""}</dt>
                <dd><Cred c={d.guardian} /></dd>
              </div>
            </dl>
            <p className="muted small">
              {m.dao
                ? "Ending a DAO poll proposes its winner inside [resolve after, resolution timeout]."
                : m.attestor
                  ? "A proposal carrying the attestor group's signature can be submitted by anyone inside [resolve after, resolution timeout]."
                  : "The resolver proposes inside [resolve after, resolution timeout]."}{" "}
              The proposal becomes final after the challenge window unless the guardian vetoes; a vetoed market is
              Disputed until the guardian arbitrates, or Void if it does not decide in time. With no proposal by the
              timeout, every token pays half a unit.
            </p>
            <Timeline m={d} now={now} createdAt={m.createdAt} />
          </div>

          <div className="card">
            <h2>Terms</h2>
            <Terms m={m} />
          </div>

          <div className="card">
            <h2>Pools</h2>
            <div className="row gap wrap stats">
              <div><div className="muted small">Collateral</div><div className="mono">{formatCollateral(total, m.datum.collateral)}</div></div>
              <div><div className="muted small">YES supply</div>{m.supply ? <div className="mono">{formatCount(m.supply.yes)}</div> : <div className="muted" title="The supply could not be read">unknown</div>}</div>
              <div><div className="muted small">NO supply</div>{m.supply ? <div className="mono">{formatCount(m.supply.no)}</div> : <div className="muted" title="The supply could not be read">unknown</div>}</div>
              <div><div className="muted small">Pool UTxOs</div><div className="mono">{m.pools.length}</div></div>
            </div>
            {m.pools.length > 0 ? (
              <table className="table">
                <thead>
                  <tr><th>UTxO</th><th className="num">Collateral</th></tr>
                </thead>
                <tbody>
                  {m.pools.map((p) => (
                    <tr key={`${p.ref.txHash}#${p.ref.outputIndex}`}>
                      <td className="mono">{shortHex(p.ref.txHash)}#{p.ref.outputIndex}</td>
                      <td className="num mono">{formatCollateral(p.collateral, m.datum.collateral)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="muted small">No pools: the market has been swept.</p>
            )}
          </div>
        </div>

        <div className="stack sticky side-col">
          <ActionPanel
            key={d.marketId}
            market={m}
            info={info}
            position={position}
            collateralBalance={bq.data?.collateral ?? null}
          />
          <TradePanel
            key={`trade:${d.marketId}`}
            market={m}
            info={info}
            position={position}
            collateralBalance={bq.data?.collateral ?? null}
            book={bookQ.data}
            venue={venue}
          />
        </div>
      </div>
    </section>
  );
}
