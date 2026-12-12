// Trading on the L1 venue: buy or sell YES/NO by the cheaper route (the
// book, mint-and-sell / buy-and-burn, or a maker's curve), and placing limit
// orders. Each is one transaction and one wallet signature, through the same
// path as the position actions (useRunner -> client -> ChainClient.send).

import { useMemo, useState } from "react";
import { useClient } from "../data/ClientContext";
import type { PhaseInfo } from "../data/phase";
import type { Market, OrderBook, OrderKind, Position, Side, TradeAction, VenueStatus } from "../data/types";
import { describeQuote, formatPrice, parsePrice, perToken, sideLabel } from "../data/venue";
import { TUSD_FAUCET_HREF } from "../lib/faucet";
import { collateralSymbol, formatAda, formatCollateral, formatCount, formatDateTime, isFaucetAsset, parseCount } from "../lib/format";
import { clockNow, useDebounced, useQuery } from "../lib/hooks";
import { defaultLimitPrice, formatImplied } from "../lib/price";
import { routeNotice } from "../lib/quote";
import { useActor } from "../wallet/useActor";
import { LowBalance, NETWORK_FEE_ROW, Quote } from "./ActionPanel";
import { WadaNote } from "./liquidity/Wada";
import { LoadState } from "./LoadState";
import { RadioChips, Tabs } from "./Tabs";
import { UnitInput } from "./UnitInput";
import { useRunner } from "./useRunner";

type Tab = "buy" | "sell" | "limit";

const TAB_LABEL: Record<Tab, string> = { buy: "Buy", sell: "Sell", limit: "Limit order" };

const HOUR = 3_600_000;
const EXPIRY: { label: string; ms: number | null }[] = [
  { label: "At the cutoff", ms: null },
  { label: "In 1 hour", ms: HOUR },
  { label: "In 1 day", ms: 24 * HOUR },
  { label: "In 1 week", ms: 7 * 24 * HOUR },
];

const SIDES = (["Yes", "No"] as const).map((s) => ({ id: s, label: sideLabel(s) }));

function SidePicker({ side, onChange }: { side: Side; onChange: (s: Side) => void }) {
  return <RadioChips label="Side" items={SIDES} value={side} onChange={onChange} />;
}

const KINDS: { id: OrderKind; label: string }[] = [
  { id: "bid", label: "Bid (buy)" },
  { id: "ask", label: "Ask (sell)" },
];

function MarketTrade({
  market,
  action,
  held,
  collateralBalance,
  blocked,
}: {
  market: Market;
  action: TradeAction;
  held: { yes: bigint; no: bigint };
  collateralBalance: bigint | null;
  blocked: string | null;
}) {
  const { client, version } = useClient();
  const actor = useActor();
  const { run, busy } = useRunner();
  const [side, setSide] = useState<Side>("Yes");
  const [qtyIn, setQtyIn] = useState("10");
  const qty = parseCount(qtyIn);
  const valid = qty !== null && qty > 0n;
  const debounced = useDebounced(`${side}:${qtyIn}`);
  const id = market.datum.marketId;
  const q = useQuery(
    () => {
      const [s, n] = debounced.split(":");
      const k = parseCount(n ?? "");
      if (k === null || k <= 0n) return Promise.resolve(null);
      return client.quoteTrade({ marketId: id, action, side: s as Side, qty: k });
    },
    [client, id, action, debounced, version],
  );
  const fresh = q.data && q.data.side === side && q.data.qty === qty;
  const summary = fresh && q.data ? describeQuote(q.data, market.datum.collateral) : null;
  const holding = side === "Yes" ? held.yes : held.no;
  const short = action === "sell" && valid && qty! > holding;
  const cost = summary?.limit && action === "buy" && q.data?.chosen ? q.data.chosen.collateral : null;
  const poor = cost !== null && collateralBalance !== null && collateralBalance < cost;
  const notice = summary ? routeNotice(summary, !!q.data?.chosen) : null;
  // The chosen route's average price as a share of the unit, beside "Per token".
  const rows: [string, string, boolean?][] = [];
  if (summary && fresh && q.data?.chosen) {
    const implied = formatImplied(perToken(q.data.chosen.collateral, q.data.qty), market.datum.unit);
    const impliedRow: [string, string] = ["Implied probability", implied];
    for (const r of summary.rows) {
      rows.push([r.label, r.value, r.strong]);
      if (r.label === "Per token" && implied) rows.push(impliedRow);
    }
    if (implied && !rows.includes(impliedRow)) rows.push(impliedRow);
    rows.push(NETWORK_FEE_ROW);
  }

  return (
    <>
      <SidePicker side={side} onChange={setSide} />
      <label className="field">
        <span>
          {sideLabel(side)} to {action}
          {action === "sell" && (
            <>
              {" "}
              <button type="button" className="link-btn" onClick={() => setQtyIn(holding.toString())}>
                max {formatCount(holding)}
              </button>
            </>
          )}
        </span>
        <UnitInput
          unit={sideLabel(side)}
          inputMode="numeric"
          aria-label={`${sideLabel(side)} to ${action}`}
          value={qtyIn}
          onChange={(e) => setQtyIn(e.target.value)}
        />
      </label>
      {valid && !summary && <LoadState q={q} label="Quoting…" inline />}
      {summary && q.error && <p className="err small">{q.error}</p>}
      {rows.length > 0 && <Quote rows={rows} />}
      <WadaNote asset={market.datum.collateral} for={action} />
      {notice && <p className="warn small">{notice.warning}</p>}
      {notice && notice.reasons.length > 0 && (
        <div className="alts small">
          <div className="muted">Why each route cannot fill it</div>
          {notice.reasons.map((a) => (
            <div key={a}>{a}</div>
          ))}
        </div>
      )}
      {summary && !notice && summary.alternatives.length > 0 && (
        <div className="alts small">
          <div className="muted">{summary.alternatives.length === 1 ? "Alternative" : "Alternatives"}</div>
          {summary.alternatives.map((a) => (
            <div key={a}>{a}</div>
          ))}
        </div>
      )}
      {short && <p className="warn small">You hold {formatCount(holding)} {sideLabel(side)}.</p>}
      {poor && <LowBalance asset={market.datum.collateral} />}
      <button
        type="button"
        className="btn primary block"
        disabled={!!blocked || !valid || !summary?.limit || short || poor || busy}
        onClick={() =>
          actor.ctx &&
          summary?.limit &&
          run(`${action === "buy" ? "Bought" : "Sold"} ${qty} ${sideLabel(side)}`, () =>
            client.trade(actor.ctx!, { marketId: id, action, side, qty: qty!, limit: summary.limit! }),
          )
        }
      >
        {busy ? "Working…" : `${action === "buy" ? "Buy" : "Sell"} ${valid ? formatCount(qty!) : ""} ${sideLabel(side)}`}
      </button>
      <p className="muted small">
        One transaction, one signature. It is refused rather than filled at a worse average price than quoted.
      </p>
    </>
  );
}

function LimitOrder({
  market,
  book,
  held,
  collateralBalance,
  blocked,
}: {
  market: Market;
  book: OrderBook | undefined;
  held: { yes: bigint; no: bigint };
  collateralBalance: bigint | null;
  blocked: string | null;
}) {
  const { client, version } = useClient();
  const actor = useActor();
  const { run, busy } = useRunner();
  const d = market.datum;
  const symbol = collateralSymbol(d.collateral);
  const [side, setSide] = useState<Side>("Yes");
  const [kind, setKind] = useState<OrderKind>("bid");
  const [qtyIn, setQtyIn] = useState("10");
  const [priceIn, setPriceIn] = useState("");
  const [minIn, setMinIn] = useState("");
  const [expiry, setExpiry] = useState(0);
  const sideBook = book ? (side === "Yes" ? book.yes : book.no) : null;
  // Default price: the best price on the order's own side, else half the unit (an even chance).
  const placeholder = useMemo(() => {
    const p = kind === "bid" ? sideBook?.bid?.price : sideBook?.ask?.price;
    return p ? formatPrice(p) : defaultLimitPrice(d.unit);
  }, [sideBook, kind, d.unit]);
  const qty = parseCount(qtyIn);
  const price = parsePrice(priceIn || placeholder);
  const minFill = minIn.trim() === "" ? undefined : parseCount(minIn);
  const ms = EXPIRY[expiry]!.ms;
  // Previews count the expiry from when the form opened; placing counts it from the click.
  const [base] = useState(() => clockNow());
  const validUntil = ms === null ? null : base + ms;
  const errors: string[] = [];
  if (qty === null || qty <= 0n) errors.push("Enter a whole number of tokens.");
  if (price === null) errors.push(`Enter a price in ${symbol} per token (at most 6 decimals).`);
  else if (price >= d.unit) errors.push(`The price must be below the unit (${formatCollateral(d.unit, d.collateral)}): a complete set always pays one unit until the claim deadline.`);
  if (minFill === null) errors.push("The minimum fill is a whole number of tokens.");
  else if (minFill !== undefined && qty !== null && (minFill < 1n || minFill > qty)) errors.push("The minimum fill must be between 1 and the quantity.");
  const valid = errors.length === 0;
  const req = valid
    ? { marketId: d.marketId, side, kind, qty: qty!, price: price!, minFill: minFill ?? undefined, validUntil }
    : null;
  const key = useDebounced(req ? `${side}:${kind}:${qty}:${price}:${minFill ?? ""}:${validUntil ?? ""}` : "");
  const pv = useQuery(() => (req && key ? client.previewOrder(req) : Promise.resolve(null)), [client, key, version], 0);

  const holding = side === "Yes" ? held.yes : held.no;
  const short = kind === "ask" && qty !== null && qty > holding;
  const cost = kind === "bid" && qty !== null && price !== null ? qty * price : null;
  const poor = cost !== null && collateralBalance !== null && collateralBalance < cost;
  // The venue does not match orders: a crossing order rests, and Buy / Sell is cheaper.
  const crosses =
    price !== null &&
    (kind === "bid"
      ? sideBook?.ask?.price && price * sideBook.ask.price.den >= sideBook.ask.price.num
      : sideBook?.bid?.price && price * sideBook.bid.price.den <= sideBook.bid.price.num);

  return (
    <>
      <SidePicker side={side} onChange={setSide} />
      <RadioChips label="Order kind" items={KINDS} value={kind} onChange={setKind} />
      <div className="grid2">
        <label className="field">
          <span>Quantity ({sideLabel(side)})</span>
          <UnitInput unit={sideLabel(side)} inputMode="numeric" value={qtyIn} onChange={(e) => setQtyIn(e.target.value)} />
        </label>
        <label className="field">
          <span>Price ({symbol} per token{price !== null && price < d.unit ? `, ${formatImplied(price, d.unit)}` : ""})</span>
          <UnitInput unit={symbol} inputMode="decimal" placeholder={placeholder} value={priceIn} onChange={(e) => setPriceIn(e.target.value)} />
        </label>
        <label className="field">
          <span>Min fill (optional)</span>
          <UnitInput unit={sideLabel(side)} inputMode="numeric" placeholder="1" value={minIn} onChange={(e) => setMinIn(e.target.value)} />
        </label>
        <label className="field">
          <span>Expires</span>
          <select value={expiry} onChange={(e) => setExpiry(Number(e.target.value))}>
            {EXPIRY.map((x, i) => (
              <option key={x.label} value={i}>
                {x.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {valid && (
        <Quote
          rows={[
            [
              "Locks",
              kind === "bid" ? formatCollateral(qty! * price!, d.collateral) : `${formatCount(qty!)} ${sideLabel(side)}`,
              true,
            ],
            ["Price", `${formatPrice(price!)} ${symbol} (${formatImplied(price!, d.unit)} of the ${formatCollateral(d.unit, d.collateral)} unit)`],
            ["ADA locked (returned on cancel)", pv.data ? formatAda(pv.data.lovelace) : "…"],
            ["Expires", pv.data ? (pv.data.validUntil === null ? "never" : formatDateTime(pv.data.validUntil)) : "…"],
            NETWORK_FEE_ROW,
          ]}
        />
      )}
      <WadaNote asset={d.collateral} for={kind} />
      {errors.map((e) => (
        <p key={e} className="warn small">{e}</p>
      ))}
      {pv.error && <p className="err small">{pv.error}</p>}
      {crosses && (
        <p className="warn small">
          This {kind} crosses the book (best {kind === "bid" ? "ask" : "bid"}{" "}
          {formatPrice((kind === "bid" ? sideBook!.ask!.price : sideBook!.bid!.price)!)}). Orders are not matched
          automatically: it would rest. Use {kind === "bid" ? "Buy" : "Sell"} to trade now.
        </p>
      )}
      {short && <p className="warn small">An ask locks the tokens it sells; you hold {formatCount(holding)} {sideLabel(side)}.</p>}
      {poor && (
        <p className="warn small">
          A bid locks its {symbol}; your balance is lower than {formatCollateral(cost!, d.collateral)}.
          {isFaucetAsset(d.collateral) && (
            <>
              {" "}
              <a href={TUSD_FAUCET_HREF}>Get tUSD from the faucet on the Protocol page.</a>
            </>
          )}
        </p>
      )}
      <button
        type="button"
        className="btn primary block"
        disabled={!!blocked || !valid || short || busy}
        onClick={() =>
          actor.ctx &&
          req &&
          run(`Placed a ${sideLabel(side)} ${kind}: ${qty} at ${formatPrice(price!)}`, () =>
            client.placeOrder(actor.ctx!, { ...req, validUntil: ms === null ? null : clockNow() + ms }),
          )
        }
      >
        {busy ? "Working…" : `Place ${kind}`}
      </button>
      <p className="muted small">
        The order rests at the venue until it is filled, it expires (at the cutoff at the latest), or you cancel it from
        your portfolio. Fills pay into the order; cancelling returns what is left and the proceeds.
      </p>
    </>
  );
}

export function TradePanel({
  market,
  info,
  position,
  collateralBalance,
  book,
  venue,
}: {
  market: Market;
  info: PhaseInfo;
  position: Position | null;
  collateralBalance: bigint | null;
  book: OrderBook | undefined;
  venue: VenueStatus;
}) {
  const [tab, setTab] = useState<Tab>("buy");
  const actor = useActor();
  const held = { yes: position?.yes ?? 0n, no: position?.no ?? 0n };

  if (!venue.deployed) {
    return (
      <div className="card">
        <h2>Trade</h2>
        <p className="muted">Order book not deployed on this network.</p>
        <p className="muted small">Buying, selling and limit orders need the order script. Mint and burn complete sets above.</p>
      </div>
    );
  }
  if (info.phase !== "Trading") {
    // Orders on position tokens expire at the cutoff and minting closes there, so no route is left.
    return (
      <div className="card">
        <h2>Trade</h2>
        <p className="muted">Trading closed at the cutoff.</p>
        <p className="muted small">
          Orders on position tokens expire at the cutoff and minting closes, so the book no longer trades. Use the
          position actions above; owners of expired orders cancel them from the portfolio.
        </p>
      </div>
    );
  }
  const blocked = actor.blocked;
  return (
    <div className="card">
      <h2>Trade</h2>
      <Tabs
        label="Trade"
        items={(Object.keys(TAB_LABEL) as Tab[]).map((t) => ({ id: t, label: TAB_LABEL[t] }))}
        selected={tab}
        onSelect={setTab}
      >
        {tab === "limit" ? (
          <LimitOrder market={market} book={book} held={held} collateralBalance={collateralBalance} blocked={blocked} />
        ) : (
          <MarketTrade key={tab} market={market} action={tab} held={held} collateralBalance={collateralBalance} blocked={blocked} />
        )}
        {blocked && <p className="muted small">{blocked}</p>}
        {!blocked && actor.note && <p className="muted small">{actor.note}</p>}
      </Tabs>
    </div>
  );
}
