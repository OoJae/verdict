// The connected wallet's limit orders: open ones, and filled-out or expired
// ones still holding proceeds. Cancelling returns what is left of the offer
// and the proceeds; several orders cancel in one transaction.

import { useClient } from "../data/ClientContext";
import type { Market, OrderView } from "../data/types";
import { formatPrice, sideLabel } from "../data/venue";
import { priceWithImplied } from "../lib/price";
import { formatCollateral, formatCount, formatDateTime, shortHex } from "../lib/format";
import { useNow, useQuery } from "../lib/hooks";
import { keepTogether } from "../lib/keep";
import { href } from "../lib/router";
import type { ActionContext } from "../data/client";
import { useRunner } from "./useRunner";

function stateOf(o: OrderView, now: number): { label: string; cls: string } {
  const expired = o.validUntil !== null && o.validUntil <= now;
  const filledOut = o.size === 0n;
  if (filledOut) return { label: "Filled: holds proceeds", cls: "ok" };
  if (expired) return { label: o.proceeds > 0n ? "Expired, partly filled" : "Expired", cls: "warn" };
  if (o.proceeds > 0n) return { label: "Open, partly filled", cls: "" };
  return { label: "Open", cls: "" };
}

const key = (o: OrderView) => `${o.ref.txHash}#${o.ref.outputIndex}`;

export function MyOrders({ ctx, markets }: { ctx: ActionContext; markets: Map<string, Market> }) {
  const { client, version } = useClient();
  const { run, busy } = useRunner();
  const now = useNow(5000);
  const venue = client.venueStatus();
  const q = useQuery(
    () => (venue.deployed ? client.ordersOf(ctx.address) : Promise.resolve([] as OrderView[])),
    [client, ctx.address, version, venue.deployed],
  );

  if (!venue.deployed) {
    return (
      <div className="card">
        <h2>My orders</h2>
        <p className="muted">Order book not deployed on this network.</p>
      </div>
    );
  }
  const orders = q.data ?? [];
  const cancel = (os: OrderView[]) =>
    run(
      os.length > 1
        ? `Cancelled ${os.length} orders`
        : os[0]?.size === 0n
          ? "Collected the order's proceeds"
          : "Cancelled the order",
      () =>
      client.cancelOrders(ctx, { refs: os.map((o) => o.ref) }),
    );

  return (
    <div className="card table-wrap">
      <div className="row between wrap gap">
        <h2>My orders</h2>
        {orders.length > 1 && (
          <button type="button" className="btn small" disabled={busy} onClick={() => cancel(orders)}>
            {busy ? "Working…" : `Cancel all ${orders.length} in one transaction`}
          </button>
        )}
      </div>
      {q.error && <p className="err small">{q.error}</p>}
      {q.loading && !q.data && <p className="muted small">Loading orders…</p>}
      {q.data && orders.length === 0 && (
        <p className="muted small">No orders. Place one from a trading market's Trade panel.</p>
      )}
      {orders.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>Market</th>
              <th>Order</th>
              <th className="num">Price</th>
              <th className="num">Left</th>
              <th className="num">Proceeds</th>
              <th>State</th>
              <th className="num">
                <span className="sr-only">Action</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {orders.map((o) => {
              const m = o.marketId ? markets.get(o.marketId) : undefined;
              const st = stateOf(o, now);
              const side = o.side ? sideLabel(o.side) : "?";
              return (
                <tr key={key(o)}>
                  <td className="title-cell">
                    {o.marketId ? (
                      <a href={href.market(o.marketId)}>{m?.question?.title ? keepTogether(m.question.title) : `Market ${o.marketId.slice(0, 12)}…`}</a>
                    ) : (
                      <span className="muted">Not a market order</span>
                    )}
                    <div className="muted small mono">{shortHex(o.ref.txHash)}#{o.ref.outputIndex}</div>
                  </td>
                  <td>
                    {o.kind === "ask" ? `Sell ${side}` : o.kind === "bid" ? `Buy ${side}` : "Other"}
                    {o.minFill > 1n && <div className="muted small">min fill {formatCount(o.minFill)}</div>}
                  </td>
                  <td className="num mono">{o.price ? (m ? priceWithImplied(o.price, m.datum.unit) : formatPrice(o.price)) : "—"}</td>
                  <td className="num mono">
                    {o.kind === "bid" ? (
                      <>
                        {formatCollateral(o.offered, o.collateral ?? undefined)}
                        <div className="muted small">buys {formatCount(o.size)} more</div>
                      </>
                    ) : (
                      `${formatCount(o.offered)} ${side}`
                    )}
                  </td>
                  <td className="num mono">
                    {o.kind === "bid" ? `${formatCount(o.proceeds)} ${side}` : formatCollateral(o.proceeds, o.collateral ?? undefined)}
                  </td>
                  <td className="small">
                    <span className={st.cls}>{st.label}</span>
                    {o.validUntil !== null && st.label.startsWith("Open") && (
                      <div className="muted">until {formatDateTime(o.validUntil)}</div>
                    )}
                  </td>
                  <td className="num">
                    <button type="button" className="btn small" disabled={busy} onClick={() => cancel([o])}>
                      {busy ? "Working…" : o.size === 0n ? "Collect" : "Cancel"}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <p className="muted small">
        Cancelling returns the offer left and the proceeds to this wallet, with the ADA the order locked. Each cancel,
        of one order or all of them, is one transaction and one signature.
      </p>
    </div>
  );
}
