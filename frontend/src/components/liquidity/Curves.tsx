// A market's curves (spec §5, `curve`): each maker's reserves, the YES price
// it quotes, its fee and what a buy of YES through it costs; the maker's own
// curves can be closed. A holder of complete sets can open one here. On a
// market with no curve, and nobody holding sets to open one, nothing shows.

import { useState } from "react";
import { openingReserves } from "verdict-off-chain";

import { useClient } from "../../data/ClientContext";
import { liquidityOf, MAX_CURVE_FEE_BPS, parseFeeBps, parseShareBps } from "../../data/liquidity";
import type { PhaseInfo } from "../../data/phase";
import type { CurveView, Market, OutRef, Position } from "../../data/types";
import { formatPrice } from "../../data/venue";
import { collateralSymbol, formatBps, formatCollateral, formatCount, parseCount, shortAddress } from "../../lib/format";
import { useQuery } from "../../lib/hooks";
import { formatImplied } from "../../lib/price";
import { useActor } from "../../wallet/useActor";
import { NETWORK_FEE_ROW, Quote } from "../ActionPanel";
import { Copy } from "../Copy";
import { UnitInput } from "../UnitInput";
import { useRunner } from "../useRunner";

/** "0.62 tUSD (62%)": a YES price in collateral per token, with the share of the unit it implies. */
function yesPriceText(c: CurveView, m: Market): string {
  const pct = formatImplied(c.yesPrice, m.datum.unit);
  return `${formatPrice(c.yesPrice)} ${collateralSymbol(m.datum.collateral)}${pct ? ` (${pct})` : ""}`;
}

/**
 * "about 1.20 tUSD (60%)": the YES price a new curve starts at. Whole sets
 * rarely split into reserves at exactly the typed price, so it is rounded to
 * a cent of the collateral, as the other prices on the page are shown.
 */
function startingPriceText(m: Market, yes: bigint, no: bigint): string {
  const exact = { num: m.datum.unit * no, den: yes + no };
  const cent = 10_000n;
  const rounded = ((exact.num + (exact.den * cent) / 2n) / (exact.den * cent)) * cent;
  const pct = formatImplied(exact, m.datum.unit);
  const approx = rounded * exact.den === exact.num ? "" : "about ";
  return `${approx}${formatPrice(rounded)} ${collateralSymbol(m.datum.collateral)}${pct ? ` (${pct})` : ""}`;
}

/** The market's curves as a list: one receipt per curve, the viewer's own with a Close button. */
export function CurveList({
  curves,
  market,
  onClose,
  busy = false,
}: {
  curves: CurveView[];
  market: Market;
  onClose?: (ref: OutRef) => void;
  busy?: boolean;
}) {
  if (curves.length === 0) return null;
  const d = market.datum;
  return (
    <ul className="curve-list">
      {curves.map((c) => (
        <li key={`${c.ref.txHash}#${c.ref.outputIndex}`} className="curve-item">
          <div className="curve-head">
            <span className="small">
              <span className="label">Maker</span> <Copy value={c.owner} display={shortAddress(c.owner)} label="maker address" />
              {c.mine && <span className="tag mine">Yours</span>}
            </span>
            {c.mine && onClose && (
              <button type="button" className="btn small" disabled={busy} onClick={() => onClose(c.ref)}>
                {busy ? "Working…" : "Close curve"}
              </button>
            )}
          </div>
          <Quote
            rows={[
              ["Reserves", `${formatCount(c.yes)} YES · ${formatCount(c.no)} NO`],
              ["YES price now", yesPriceText(c, market)],
              ["Fee on what a trade pays in", formatBps(c.feeBps)],
              ...c.costs.map(
                (k): [string, string] => [
                  `${formatCount(k.qty)} YES through this curve`,
                  k.collateral === null ? "more than it holds" : formatCollateral(k.collateral, d.collateral),
                ],
              ),
            ]}
          />
        </li>
      ))}
    </ul>
  );
}

/** Open a curve from complete sets the wallet holds: how many sets, YES's starting price and the fee. */
export function OpenCurveForm({
  market,
  sets,
  onOpen,
  busy = false,
  blocked = null,
}: {
  market: Market;
  /** Complete sets the wallet holds. */
  sets: bigint;
  /** Opens the curve; a result of false (the runner's, on failure) keeps the form as it is. */
  onOpen: (req: { sets: bigint; priceBps: number; feeBps: number }) => Promise<boolean> | void;
  busy?: boolean;
  blocked?: string | null;
}) {
  const [setsIn, setSetsIn] = useState("");
  const [priceIn, setPriceIn] = useState("0.5");
  const [feeIn, setFeeIn] = useState("0.3");
  const k = parseCount(setsIn || sets.toString());
  const priceBps = parseShareBps(priceIn);
  const feeBps = parseFeeBps(feeIn);
  const errors: string[] = [];
  if (k === null || k <= 0n) errors.push("Enter a whole number of sets.");
  else if (k > sets) errors.push(`You hold ${formatCount(sets)} complete set(s).`);
  if (priceBps === null) errors.push("The starting YES price is a share of the unit above 0 and below 1, at most 4 decimals (0.62).");
  if (feeBps === null) errors.push(`The fee is a percentage from 0 to ${formatBps(MAX_CURVE_FEE_BPS)}, at most 2 decimals.`);
  const valid = errors.length === 0;
  const r = valid ? openingReserves(k!, priceBps!) : null;
  return (
    <div className="stack tight curve-open">
      <h3>Open a curve from your sets</h3>
      <p className="muted small">
        The curve holds every token of your sets on one side and fewer on the other, so that YES starts at your price;
        the rest stay in your wallet. Buyers and sellers trade with it at every size, and each trade pays the fee into
        it, so what it holds changes as they trade. Only you can close it, at any time, to take back what it holds then.
      </p>
      <div className="grid2">
        <label className="field">
          <span>Sets (of {formatCount(sets)})</span>
          <UnitInput unit="sets" inputMode="numeric" placeholder={sets.toString()} value={setsIn} onChange={(e) => setSetsIn(e.target.value)} />
        </label>
        <label className="field">
          <span>Starting YES price (share of the unit)</span>
          <UnitInput unit="of 1" inputMode="decimal" value={priceIn} onChange={(e) => setPriceIn(e.target.value)} />
        </label>
        <label className="field">
          <span>Fee</span>
          <UnitInput unit="%" inputMode="decimal" value={feeIn} onChange={(e) => setFeeIn(e.target.value)} />
        </label>
      </div>
      {r && (
        <Quote
          rows={[
            ["The curve holds", `${formatCount(r.yes)} YES · ${formatCount(r.no)} NO`, true],
            ["You keep", `${formatCount(k! - r.yes)} YES · ${formatCount(k! - r.no)} NO`],
            ["YES starts at", startingPriceText(market, r.yes, r.no)],
            ["ADA locked (returned on close)", "the ledger minimum, shown by your wallet"],
            NETWORK_FEE_ROW,
          ]}
        />
      )}
      {errors.map((e) => (
        <p key={e} className="warn small">{e}</p>
      ))}
      <button
        type="button"
        className="btn block"
        disabled={!!blocked || !valid || busy}
        onClick={() => {
          if (!valid) return;
          // Once opened, the sets field goes back to what the wallet holds then.
          void Promise.resolve(onOpen({ sets: k!, priceBps: priceBps!, feeBps: feeBps! })).then((ok) => ok !== false && setSetsIn(""));
        }}
      >
        {busy ? "Working…" : "Open curve"}
      </button>
      {blocked && <p className="muted small">{blocked}</p>}
    </div>
  );
}

/**
 * The market page's curves card. Renders nothing for a client with no
 * curves (the demo), and on a market with no curve where the viewer cannot
 * open one (no complete sets, or trading has closed).
 */
export function CurvesCard({ market, info, position }: { market: Market; info: PhaseInfo; position: Position | null }) {
  const { client, version } = useClient();
  const actor = useActor();
  const { run, busy } = useRunner();
  const lc = liquidityOf(client);
  const id = market.datum.marketId;
  const viewer = actor.ctx?.address ?? null;
  const q = useQuery(() => (lc ? lc.curvesOf(id, viewer) : Promise.resolve([] as CurveView[])), [client, id, viewer, version]);
  if (!lc) return null;
  const curves = q.data ?? [];
  const yes = position?.yes ?? 0n;
  const no = position?.no ?? 0n;
  const sets = yes < no ? yes : no;
  const canOpen = info.phase === "Trading" && sets > 0n && !!actor.ctx;
  if (curves.length === 0 && !canOpen) return null;
  const trading = info.phase === "Trading";
  return (
    <div className="card curves">
      <h2>Curves</h2>
      <p className="muted small">
        A curve is one UTxO of a maker's YES and NO that quotes both sides at every size, along a constant product with
        a fee on what each trade pays in. {trading ? "Buy and Sell use the best curve when it is the cheaper route." : "Curves stopped trading at the cutoff; their makers can still close them."}
      </p>
      {q.error && <p className="err small">{q.error}</p>}
      <CurveList
        curves={curves}
        market={market}
        busy={busy}
        onClose={(ref) => actor.ctx && run("Closed the curve", () => lc.closeCurve(actor.ctx!, ref))}
      />
      {canOpen && (
        <OpenCurveForm
          market={market}
          sets={sets}
          busy={busy}
          blocked={actor.blocked}
          onOpen={(req) => (actor.ctx ? run(`Opened a curve of ${req.sets} set(s)`, () => lc.openCurve(actor.ctx!, { marketId: id, ...req })) : undefined)}
        />
      )}
      <p className="muted small">Curves need no deployment: each curve transaction carries the script whole. Not audited.</p>
    </div>
  );
}
