// Collect orders ("Collect orders" under `order`, spec §5): a holder leaves an
// ask of their YES or NO at 0.99 of the unit, valid until the claim deadline,
// from the position panel; once the market is final a keeper fills it and
// redeems the tokens, and the holder cancels it once to receive the proceeds.
// The portfolio lists the holder's collect orders; with none, nothing shows.

import { useState } from "react";

import type { ActionContext } from "../../data/client";
import { useClient } from "../../data/ClientContext";
import { COLLECT_TIP_BPS, collectPriceOf, isCollectOrder, liquidityOf } from "../../data/liquidity";
import type { PhaseInfo } from "../../data/phase";
import type { Market, OrderView, OutRef, Position, Side } from "../../data/types";
import { formatPrice, sideLabel } from "../../data/venue";
import { collateralSymbol, formatBps, formatCollateral, formatCount, formatDateTime, parseCount, shortHex } from "../../lib/format";
import { useNow, useQuery } from "../../lib/hooks";
import { keepTogether } from "../../lib/keep";
import { href } from "../../lib/router";
import { useActor } from "../../wallet/useActor";
import { NETWORK_FEE_ROW, Quote } from "../ActionPanel";
import { RadioChips } from "../Tabs";
import { UnitInput } from "../UnitInput";
import { useRunner } from "../useRunner";

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** The form: which side, how many, and what the order asks; `onPlace` leaves it. */
export function CollectOrderForm({
  market,
  position,
  onPlace,
  busy = false,
  blocked = null,
}: {
  market: Market;
  position: Position;
  onPlace: (req: { side: Side; qty: bigint }) => void;
  busy?: boolean;
  blocked?: string | null;
}) {
  const d = market.datum;
  const sides = (["Yes", "No"] as const).filter((s) => (s === "Yes" ? position.yes : position.no) > 0n);
  const [side, setSide] = useState<Side>(sides[0] ?? "Yes");
  const [qtyIn, setQtyIn] = useState("");
  const holding = side === "Yes" ? position.yes : position.no;
  const qty = parseCount(qtyIn || holding.toString());
  const valid = qty !== null && qty > 0n && qty <= holding;
  const price = collectPriceOf(d.unit);
  const sym = collateralSymbol(d.collateral);
  return (
    <div className="stack tight">
      <p className="muted small">
        If you will not be around when this market resolves, leave your tokens in an ask at {formatPrice(price)} {sym},{" "}
        {formatBps(10_000 - COLLECT_TIP_BPS)} of the unit, valid until the claim deadline. Once the market is final, a
        collect keeper can fill it and redeem the tokens in one transaction, paying the order {formatPrice(price)} per
        winning token and keeping {formatBps(COLLECT_TIP_BPS)} of the unit. The proceeds stay in the order: cancel it
        once, from your portfolio, to receive them, whenever you like.
      </p>
      <p className="muted small">
        Until the result is final, anyone may buy the tokens from the order at that price. On a Void market it is never
        filled, since a token then pays half a unit. The project's hosted keeper does not run collect rounds; anyone can
        run one with the CLI's collect-run.
      </p>
      {sides.length > 1 && (
        <RadioChips label="Side" items={sides.map((s) => ({ id: s, label: sideLabel(s) }))} value={side} onChange={setSide} />
      )}
      <label className="field">
        <span>{sideLabel(side)} to leave (of {formatCount(holding)})</span>
        <UnitInput unit={sideLabel(side)} inputMode="numeric" placeholder={holding.toString()} value={qtyIn} onChange={(e) => setQtyIn(e.target.value)} />
      </label>
      <Quote
        rows={[
          ["Asks", `${formatPrice(price)} ${sym} per token`],
          ["Keeper's tip", `${formatBps(COLLECT_TIP_BPS)} of the unit per token`],
          [`If ${sideLabel(side)} wins, the order collects`, valid ? formatCollateral(ceilDiv(qty! * price.num, price.den), d.collateral) : "—", true],
          ["Valid until", formatDateTime(d.claimDeadline)],
          ["ADA locked (returned on cancel)", "the ledger minimum, shown by your wallet"],
          NETWORK_FEE_ROW,
        ]}
      />
      {qty !== null && qty > holding && <p className="warn small">You hold {formatCount(holding)} {sideLabel(side)}.</p>}
      <button type="button" className="btn block" disabled={!!blocked || !valid || busy} onClick={() => valid && onPlace({ side, qty: qty! })}>
        {busy ? "Working…" : "Leave collect order"}
      </button>
    </div>
  );
}

/**
 * The position panel's collect-order section: while the result is pending
 * and the holder has YES or NO. Nothing for a client with no collect orders
 * (the demo) or without the order venue.
 */
export function CollectOrderSection({ market, info, position }: { market: Market; info: PhaseInfo; position: Position | null }) {
  const { client } = useClient();
  const actor = useActor();
  const { run, busy } = useRunner();
  const lc = liquidityOf(client);
  if (!lc || !client.venueStatus().deployed || !position || (position.yes === 0n && position.no === 0n)) return null;
  if (info.phase === "Expired" || info.effective.type !== "Pending") return null;
  const id = market.datum.marketId;
  return (
    <details className="collect-order">
      <summary>Leave a collect order</summary>
      <CollectOrderForm
        market={market}
        position={position}
        busy={busy}
        blocked={actor.blocked}
        onPlace={(req) =>
          actor.ctx && run(`Left a collect order of ${req.qty} ${sideLabel(req.side)}`, () => lc.placeCollectOrder(actor.ctx!, { marketId: id, ...req }))
        }
      />
    </details>
  );
}

function stateOf(o: OrderView, now: number): string {
  if (o.size === 0n) return "Collected: cancel to receive the proceeds";
  if (o.validUntil !== null && o.validUntil <= now) return o.proceeds > 0n ? "Expired, partly collected" : "Expired";
  if (o.proceeds > 0n) return "Partly collected";
  return "Waiting for the result";
}

/** The holder's collect orders, each with what it collected and a button to receive it. */
export function CollectOrderList({
  orders,
  markets,
  now,
  onCancel,
  busy = false,
}: {
  orders: OrderView[];
  markets: Map<string, Market>;
  now: number;
  onCancel: (ref: OutRef, collected: boolean) => void;
  busy?: boolean;
}) {
  const mine = orders.filter((o) => {
    const m = o.marketId ? markets.get(o.marketId) : undefined;
    return !!m && isCollectOrder(o, m);
  });
  if (mine.length === 0) return null;
  return (
    <div className="card collect-orders">
      <h2>Collect orders</h2>
      <ul className="collect-list">
        {mine.map((o) => {
          const m = markets.get(o.marketId!)!;
          const side = sideLabel(o.side!);
          return (
            <li key={`${o.ref.txHash}#${o.ref.outputIndex}`} className="collect-item">
              <div className="collect-head">
                <a href={href.market(m.datum.marketId)}>{m.question?.title ? keepTogether(m.question.title) : `Market ${m.datum.marketId.slice(0, 12)}…`}</a>
                <span className="muted small mono">{shortHex(o.ref.txHash)}#{o.ref.outputIndex}</span>
              </div>
              <Quote
                rows={[
                  ["Tokens left", `${formatCount(o.offered)} ${side}`],
                  ["Collected", formatCollateral(o.proceeds, m.datum.collateral), o.proceeds > 0n],
                  ["State", stateOf(o, now)],
                  ["Valid until", o.validUntil !== null ? formatDateTime(o.validUntil) : "never"],
                ]}
              />
              <button type="button" className="btn small" disabled={busy} onClick={() => onCancel(o.ref, o.proceeds > 0n)}>
                {busy ? "Working…" : o.proceeds > 0n ? "Receive the proceeds" : "Cancel"}
              </button>
            </li>
          );
        })}
      </ul>
      <p className="muted small">
        What a keeper pays a collect order stays in it until you cancel it: cancelling sends the proceeds and any tokens
        left to this wallet, with the ADA the order locked, in one transaction. Cancelling has no deadline.
      </p>
    </div>
  );
}

/** The portfolio's collect orders: nothing when the holder has none, or the client has none (the demo). */
export function CollectOrdersCard({ ctx, markets }: { ctx: ActionContext; markets: Map<string, Market> }) {
  const { client, version } = useClient();
  const { run, busy } = useRunner();
  const now = useNow(5000);
  const lc = liquidityOf(client);
  const deployed = client.venueStatus().deployed;
  const q = useQuery(
    () => (lc && deployed ? client.ordersOf(ctx.address) : Promise.resolve([] as OrderView[])),
    [client, ctx.address, version, deployed],
  );
  if (!lc || !deployed) return null;
  return (
    <CollectOrderList
      orders={q.data ?? []}
      markets={markets}
      now={now}
      busy={busy}
      onCancel={(ref, collected) =>
        run(collected ? "Received the collect order's proceeds" : "Cancelled the collect order", () => client.cancelOrders(ctx, { refs: [ref] }))
      }
    />
  );
}
