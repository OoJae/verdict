import { useState } from "react";
import { Countdown } from "../components/Countdown";
import { TryDemoLink } from "../components/DemoMode";
import { MyOrders } from "../components/MyOrders";
import { CollectOrdersCard } from "../components/liquidity/CollectOrders";
import { PhaseBadge } from "../components/PhaseBadge";
import { useNotices } from "../components/Notices";
import { WalletButton } from "../components/WalletButton";
import { useClient } from "../data/ClientContext";
import { VerdictError } from "../data/client";
import type { Market } from "../data/types";
import { formatCollateral, formatCount } from "../lib/format";
import { NETWORK } from "../env";
import { useNow, useQuery } from "../lib/hooks";
import { keepTogether } from "../lib/keep";
import { holdingsOf, summaryOf } from "../lib/portfolio";
import { href } from "../lib/router";
import { useActor } from "../wallet/useActor";
import { useWallet } from "../wallet/WalletContext";
import { friendlyWalletError } from "../wallet/errors";

/** The empty state. The link sits in a paragraph, where links are underlined, and opens the trading markets. */
export function NoPositions() {
  return (
    <p className="empty">
      No positions yet. Mint a set on a <a href={href.marketsIn("Trading")}>trading market</a>.
    </p>
  );
}

/** With no wallet: what the page will show, a way to connect, and the demo, which needs none. */
function NoWallet() {
  return (
    <div className="empty-state">
      <p>Connect a wallet to see the YES and NO you hold, what you can claim now, and your open orders.</p>
      <div className="row gap wrap">
        <WalletButton place="page" />
        <TryDemoLink place="body" />
      </div>
    </div>
  );
}

export function PortfolioPage() {
  const { client, version, invalidate } = useClient();
  const { notify } = useNotices();
  const actor = useActor();
  const wallet = useWallet();
  const now = useNow(1000);
  const address = actor.ctx?.address ?? null;
  const mq = useQuery(() => client.listMarkets(), [client, version]);
  // Read through the action context: every address of the connected account, not only its change address.
  const pq = useQuery(() => (actor.ctx ? client.positionsOf(actor.ctx) : Promise.resolve([])), [client, address, version]);
  const bq = useQuery(() => (actor.ctx ? client.balancesOf(actor.ctx) : Promise.resolve(null)), [client, address, version]);
  const [busy, setBusy] = useState<string | null>(null);

  if (!actor.ctx) {
    // No wallet: the empty state. A connected wallet that cannot act (the wrong network) says why instead.
    const noWallet = wallet.status !== "connected";
    return (
      <section>
        <div className="page-head">
          <div>
            <span className="eyebrow">{NETWORK} · positions and orders</span>
            <h1>Portfolio</h1>
            {!noWallet && actor.blocked && <p className="lede">{actor.blocked}</p>}
          </div>
        </div>
        {noWallet && <NoWallet />}
      </section>
    );
  }

  const markets = new Map<string, Market>((mq.data ?? []).map((m) => [m.datum.marketId, m]));
  // Null until both reads have answered once: a failed read is not "nothing held".
  const rows = holdingsOf(pq.data, mq.data, now);
  // Both reads usually fail together, with the same words.
  const readErrors = [...new Set([pq.error, mq.error].filter((e): e is string => !!e))];
  // A read that failed after an earlier one answered still has its data.
  const summary = summaryOf(rows, { positions: !pq.data && !!pq.error, markets: !mq.data && !!mq.error });
  const unknownTitle = summary.why ?? undefined;

  const act = async (r: NonNullable<typeof rows>[number]) => {
    const ctx = actor.ctx!;
    const id = r.m.datum.marketId;
    setBusy(id);
    try {
      let tx: string;
      let title: string;
      if (r.claim.allClaimable && r.info.phase !== "Expired" && (r.info.effective.type !== "Pending")) {
        tx = await client.redeem(ctx, { marketId: id, yes: r.p.yes, no: r.p.no });
        title = `Redeemed ${formatCollateral(r.claim.now, r.m.datum.collateral)}`;
      } else {
        tx = await client.burn(ctx, { marketId: id, sets: r.claim.sets });
        title = `Burned ${formatCount(r.claim.sets)} set(s)`;
      }
      notify({ kind: "success", title, txHash: tx, simulated: client.mode === "mock" });
      invalidate();
    } catch (e) {
      notify({ kind: "error", title: "Action failed", detail: e instanceof VerdictError ? e.message : friendlyWalletError(e, "sign") });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section>
      <div className="page-head">
        <div>
          <span className="eyebrow">
            {NETWORK} · {actor.isDemoAccount ? "demo account" : "positions and orders"}
          </span>
          <h1>Portfolio</h1>
          <p className="lede">
            {actor.isDemoAccount ? "Demo account. " : ""}Complete sets are always worth one unit until the claim deadline;
            unpaired tokens are worth their payout once the market is final. Nothing is payable after a market's claim
            deadline.
          </p>
        </div>
      </div>

      <div className="figures">
        <div className="figure">
          <div className="label">Claimable now</div>
          <div className={`big mono${summary.known ? "" : " muted"}`} title={unknownTitle}>{summary.claimable}</div>
        </div>
        <div className="figure">
          <div className="label">Wallet tUSD</div>
          {bq.data ? (
            <div className="big mono">{formatCollateral(bq.data.collateral)}</div>
          ) : (
            <div className="big mono muted" title={bq.error ? "The wallet's balance could not be read" : undefined}>
              {bq.error ? "unknown" : "—"}
            </div>
          )}
        </div>
        <div className="figure">
          <div className="label">Markets held</div>
          <div className={`big mono${summary.known ? "" : " muted"}`} title={unknownTitle}>{summary.held}</div>
        </div>
      </div>

      {readErrors.map((e) => (
        <div key={e} className="card err">{e}</div>
      ))}
      {!rows && readErrors.length === 0 && <p className="empty">Loading positions…</p>}
      {rows && rows.length === 0 && (
        <NoPositions />
      )}

      {rows && rows.length > 0 && (
        <div className="card table-wrap">
          <h2>Positions</h2>
          <table className="table">
            <thead>
              <tr>
                <th>Market</th>
                <th>Phase</th>
                <th className="num">YES</th>
                <th className="num">NO</th>
                <th className="num">Claimable now</th>
                <th>Claim deadline</th>
                <th className="num">
                  <span className="sr-only">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const id = r.m.datum.marketId;
                const final = r.info.effective.type !== "Pending" && r.info.phase !== "Expired";
                const canAct = r.claim.now > 0n;
                return (
                  <tr key={id}>
                    <td className="title-cell">
                      <a href={href.market(id)}>{r.m.question?.title ? keepTogether(r.m.question.title) : id.slice(0, 16)}</a>
                      {!r.claim.allClaimable && r.info.phase !== "Expired" && (r.claim.unpairedYes > 0n || r.claim.unpairedNo > 0n) && (
                        <div className="muted small">
                          {formatCount(r.claim.unpairedYes + r.claim.unpairedNo)} unpaired, pays once final
                        </div>
                      )}
                    </td>
                    <td><PhaseBadge phase={r.info.phase} effective={r.info.effective} /></td>
                    <td className="num mono">{formatCount(r.p.yes)}</td>
                    <td className="num mono">{formatCount(r.p.no)}</td>
                    <td className="num mono">{formatCollateral(r.claim.now, r.m.datum.collateral)}</td>
                    <td className="small">
                      {r.info.phase === "Expired" ? <span className="muted">passed</span> : <Countdown at={r.m.datum.claimDeadline} now={now} />}
                    </td>
                    <td className="num">
                      {canAct && (
                        <button type="button" className="btn small" disabled={busy !== null} onClick={() => act(r)}>
                          {busy === id ? "Working…" : final ? "Redeem all" : `Burn ${formatCount(r.claim.sets)} set(s)`}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="section-gap">
        <MyOrders ctx={actor.ctx} markets={markets} />
        <CollectOrdersCard ctx={actor.ctx} markets={markets} />
      </div>
      {actor.note && <p className="muted small">{actor.note}</p>}
    </section>
  );
}
