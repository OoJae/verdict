// Price cover (spec §13). A holder of ADA worried about a fall picks a price
// and a date; the page finds verified ADA/USD markets that ask about them,
// quotes NO from the live book with a payoff table, and buys it with one
// signature (an ordinary buy of NO). A writer mints sets on such a market and
// rests an ask for the NO at a premium, keeping the YES: one transaction.

import { useEffect, useState } from "react";

import { NETWORK_FEE_ROW, Quote } from "../components/ActionPanel";
import {
  COVER_DATE_SPAN,
  COVER_PRICE_SPAN,
  type CoverForm,
  coverOutcomes,
  coverRequestOf,
  coverTermsOf,
  dayOf,
  matchNote,
  payoffCase,
  signedCollateral,
  utcText,
  writableMarkets,
  writerCase,
} from "../components/data/cover-view";
import { LoadState } from "../components/LoadState";
import { UnitInput } from "../components/UnitInput";
import { useRunner } from "../components/useRunner";
import { useClient } from "../data/ClientContext";
import type { CoverRequest, WriteCoverRequest } from "../data/client";
import type { CoverMatch, CoverQuote, Hex } from "../data/types";
import { routeLabel } from "../data/venue";
import { NETWORK } from "../env";
import { collateralSymbol, formatAda, formatBps, formatCollateral, formatCount, formatDateTime, formatUnits, parseCount, parseUnits } from "../lib/format";
import { useDebounced, useNow, useQuery } from "../lib/hooks";
import { href } from "../lib/router";
import { useActor } from "../wallet/useActor";

/** The question a match asks, in the words the questions use. */
function matchTitle(m: CoverMatch): string {
  return `ADA/USD at or above ${m.threshold} at ${utcText(m.observeAt)}`;
}

/** The buyer's quote on one market: what it costs, what it pays, the ladder, and the buy. */
export function CoverQuoteView({
  quote,
  match,
  onBuy,
  busy,
  blocked,
}: {
  quote: CoverQuote;
  match: CoverMatch;
  onBuy?: () => void;
  busy?: boolean;
  blocked?: string | null;
}) {
  const a = match.collateral;
  const chosen = quote.quote.chosen;
  return (
    <div className="cover-quote">
      <Quote
        rows={[
          ["Cover", `${formatCount(quote.qty)} NO on this market`],
          [
            "You pay now",
            quote.premium === null ? "—" : `${formatCollateral(quote.premium, a)} (${formatBps(quote.premiumBps ?? 0)} of the payout)`,
            true,
          ],
          ...(chosen ? [["Route", routeLabel(chosen.route, "buy", "No", quote.qty)] as [string, string]] : []),
          NETWORK_FEE_ROW,
        ]}
      />
      {quote.error && <p className="warn small">{quote.error}</p>}
      <h3 className="label cover-ladder-head">What it pays you back</h3>
      <Quote rows={coverOutcomes(quote, match.threshold, match.observeAt, a)} />
      <h3 className="label cover-ladder-head">At each price on the date</h3>
      <div className="table-wrap" tabIndex={0} role="region" aria-label="Payoff at each price">
        <table className="table cover-ladder">
          <thead>
            <tr>
              <th>ADA/USD</th>
              <th className="num">Your ADA, USD</th>
              <th className="num">Cover pays, {collateralSymbol(a)}</th>
              <th className="num">Both, less the premium</th>
            </tr>
          </thead>
          <tbody>
            {quote.payoff.map((r) => (
              <tr key={r.case}>
                <td className="mono">{payoffCase(r.case)}</td>
                <td className="num mono">{r.holding === null ? "—" : formatUnits(r.holding)}</td>
                <td className="num mono">{formatUnits(r.coverPays)}</td>
                <td className="num mono">{r.withCover === null ? "—" : formatUnits(r.withCover)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted small">
        The last column is in US dollars, counting one {collateralSymbol(a)} as one dollar
        {collateralSymbol(a) === "tUSD" ? " (tUSD is a test asset with no value)" : ""}. Void and no proposal pay half a unit
        per token whatever the price.
      </p>
      {onBuy && (
        <button type="button" className="btn primary block" disabled={!!blocked || !quote.buy || busy} onClick={onBuy}>
          {busy ? "Working…" : quote.premium === null ? "Nothing to buy now" : `Buy cover: ${formatCount(quote.qty)} NO for ${formatCollateral(quote.premium, a)}`}
        </button>
      )}
    </div>
  );
}

/** Markets that cover the request, one to pick. */
export function CoverMatches({ found, selected, onSelect }: { found: CoverMatch[]; selected: Hex | null; onSelect: (id: Hex) => void }) {
  return (
    <fieldset className="cover-matches">
      <legend className="label">Markets that cover it</legend>
      {found.map((m) => (
        <label key={m.marketId} className={`cover-match${selected === m.marketId ? " active" : ""}`}>
          <input type="radio" name="cover-market" checked={selected === m.marketId} onChange={() => onSelect(m.marketId)} />
          <span className="cover-match-text">
            <span className="cover-match-title">{matchTitle(m)}</span>
            <span className="small muted">
              {matchNote(m)} · trades until {formatDateTime(m.cutoff)} ·{" "}
              <a href={href.market(m.marketId)} onClick={(e) => e.stopPropagation()}>
                market page
              </a>
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

function BuyCover({ initial }: { initial: Partial<CoverForm> }) {
  const { client, version } = useClient();
  const actor = useActor();
  const { run, busy } = useRunner();
  const [form, setForm] = useState<CoverForm>({ holding: "1000", worry: "", date: "", payout: "", ...initial });
  useEffect(() => setForm((f) => ({ ...f, ...initial })), [initial.worry, initial.date]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (k: keyof CoverForm) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const parsed = coverRequestOf(useDebounced(form));
  const req: CoverRequest | null = "req" in parsed ? parsed.req : null;
  const reqKey = req ? `${req.holding}|${req.worry}|${req.date}|${req.payout ?? ""}` : "";
  const found = useQuery(() => (req ? client.findCover(req) : Promise.resolve(null)), [client, version, reqKey], 0);
  const [picked, setPicked] = useState<Hex | null>(null);
  const list = found.data ?? [];
  const selected = list.find((m) => m.marketId === picked) ?? list[0] ?? null;
  const quote = useQuery(
    () => (req && selected ? client.quoteCover(selected.marketId, req) : Promise.resolve(null)),
    [client, version, reqKey, selected?.marketId],
    30_000,
  );
  const q = quote.data && selected && quote.data.marketId === selected.marketId ? quote.data : null;

  return (
    <div className="card">
      <h2>Buy cover</h2>
      <div className="cover-form">
        <label className="field">
          <span>ADA you hold</span>
          <UnitInput unit="ADA" inputMode="decimal" value={form.holding} onChange={set("holding")} />
        </label>
        <label className="field">
          <span>Worried it ends below</span>
          <UnitInput unit="USD" inputMode="decimal" placeholder="0.30" value={form.worry} onChange={set("worry")} />
        </label>
        <label className="field">
          <span>On (UTC date)</span>
          <input type="date" value={form.date} onChange={set("date")} />
        </label>
        <label className="field">
          <span>Cover pays if it does (optional)</span>
          <UnitInput unit="USD" inputMode="decimal" placeholder="a further 10% fall" value={form.payout} onChange={set("payout")} />
        </label>
      </div>
      {"error" in parsed && parsed.error && <p className="warn small">{parsed.error}</p>}
      {!req && !("error" in parsed && parsed.error) && (
        <p className="muted small">
          Enter a price and a date. Left empty, the payout is what a further 10% fall below your price would take off the
          holding.
        </p>
      )}
      {/* Before the first answer for a request the query still holds its earlier null: show loading or the error. */}
      {req && !found.data && <LoadState q={found} label="Looking for markets…" inline />}
      {req && found.data && list.length === 0 && (
        <p className="tape-none">
          No verified ADA/USD market still trading reads a price within {COVER_PRICE_SPAN} of {req.worry} USD within{" "}
          {COVER_DATE_SPAN} of that date. <a href={href.create}>Create one</a>, then write cover on it below.
        </p>
      )}
      {list.length > 0 && selected && (
        <>
          <CoverMatches found={list} selected={selected.marketId} onSelect={setPicked} />
          {!q ? (
            <LoadState q={quote} label="Quoting from the book…" inline />
          ) : (
            <CoverQuoteView
              quote={q}
              match={selected}
              busy={busy}
              blocked={actor.blocked}
              onBuy={() => actor.ctx && q.buy && void run(`Bought cover: ${formatCount(q.qty)} NO`, () => client.trade(actor.ctx!, q.buy!))}
            />
          )}
          {actor.blocked && <p className="muted small">{actor.blocked}</p>}
          {!actor.blocked && actor.note && <p className="muted small">{actor.note}</p>}
          <p className="muted small">
            One transaction, one signature: an ordinary buy of NO, refused rather than filled above the quoted premium.
            Cover is NO on a market, not insurance: it pays what the market's redemption pays once its result is final.
          </p>
        </>
      )}
    </div>
  );
}

function WriteCover({ initial }: { initial: Hex | null }) {
  const { client, version } = useClient();
  const actor = useActor();
  const now = useNow(30_000);
  const { run, busy } = useRunner();
  const markets = useQuery(() => client.listMarkets(), [client, version], 60_000);
  const options = writableMarkets(markets.data ?? [], now);
  const [picked, setPicked] = useState<Hex | null>(initial);
  const chosen = options.find((o) => o.m.datum.marketId === picked) ?? options[0] ?? null;
  const [setsIn, setSets] = useState("10");
  const [premiumIn, setPremium] = useState("");
  const sets = parseCount(setsIn);
  const premium = parseUnits(premiumIn);
  const unit = chosen?.m.datum.unit ?? 0n;
  const valid = chosen !== null && sets !== null && sets > 0n && premium !== null && premium > 0n && premium < unit;
  const req: WriteCoverRequest | null = valid ? { marketId: chosen.m.datum.marketId, sets: sets!, premium: premium! } : null;
  const d = useDebounced(req ? `${req.marketId}|${req.sets}|${req.premium}` : "");
  const preview = useQuery(() => (req && d ? client.previewWriteCover(req) : Promise.resolve(null)), [client, version, d], 0);
  const a = chosen?.m.datum.collateral;
  const p = req && preview.data ? preview.data : null;

  return (
    <div className="card">
      <h2>Write cover</h2>
      <p className="muted small">
        Mint complete sets and offer their NO at a premium, keeping the YES: one transaction. Each YES pays one unit if ADA
        ends at or above the threshold; each NO sold pays you its premium now.
      </p>
      {markets.data === undefined ? (
        <LoadState q={markets} label="Reading the markets…" inline />
      ) : options.length === 0 ? (
        <p className="tape-none">No verified ADA/USD market is trading now.</p>
      ) : (
        <>
          <label className="field">
            <span>Market</span>
            <select value={chosen?.m.datum.marketId ?? ""} onChange={(e) => setPicked(e.target.value)}>
              {options.map((o) => (
                <option key={o.m.datum.marketId} value={o.m.datum.marketId}>
                  ADA/USD ≥ {o.threshold} at {utcText(o.observeAt)}
                </option>
              ))}
            </select>
          </label>
          <div className="cover-form">
            <label className="field">
              <span>Sets to mint</span>
              <UnitInput unit="sets" inputMode="numeric" value={setsIn} onChange={(e) => setSets(e.target.value)} />
            </label>
            <label className="field">
              <span>Premium per NO</span>
              <UnitInput
                unit={collateralSymbol(a)}
                inputMode="decimal"
                placeholder={unit > 0n ? formatCollateral(unit / 20n).split(" ")[0] : ""}
                value={premiumIn}
                onChange={(e) => setPremium(e.target.value)}
              />
            </label>
          </div>
          {premiumIn !== "" && premium !== null && unit > 0n && (premium <= 0n || premium >= unit) && (
            <p className="warn small">The premium must be above zero and below {formatCollateral(unit, a)}, what a NO can pay.</p>
          )}
          {req && !p && <LoadState q={preview} label="Working out the transaction…" inline />}
          {p && chosen && (
            <>
              <Quote
                rows={[
                  ["You deposit (mint fee included)", formatCollateral(p.deposit, a)],
                  ["Locked with the ask, back when it fills or you cancel", formatAda(p.lovelace)],
                  ["You keep", `${formatCount(p.keepsYes)} YES`],
                  ["The ask is open until", p.validUntil === null ? "the cutoff" : formatDateTime(p.validUntil)],
                  NETWORK_FEE_ROW,
                ]}
              />
              <h3 className="label cover-ladder-head">Your result if every NO sells</h3>
              <dl className="quote">
                {p.payoff.map((r) => (
                  <div key={r.case}>
                    <dt>{writerCase(r.case)}</dt>
                    <dd className="mono">{signedCollateral(r.writerNet, a)}</dd>
                  </div>
                ))}
              </dl>
              <p className="muted small">
                Threshold {chosen.threshold} USD at {utcText(chosen.observeAt)}. The last line is the mint fee: what writing
                costs if nobody buys and you burn the sets back.
              </p>
            </>
          )}
          <button
            type="button"
            className="btn primary block"
            disabled={!!actor.blocked || !req || !p || busy}
            onClick={() => actor.ctx && req && void run(`Wrote cover: ${formatCount(req.sets)} NO offered`, () => client.writeCover(actor.ctx!, req))}
          >
            {busy ? "Working…" : req ? `Write cover: mint ${formatCount(req.sets)} sets, offer the NO` : "Write cover"}
          </button>
          {actor.blocked && <p className="muted small">{actor.blocked}</p>}
          {!actor.blocked && actor.note && <p className="muted small">{actor.note}</p>}
        </>
      )}
    </div>
  );
}

export function CoverPage({ market }: { market?: string }) {
  const { client } = useClient();
  // Opened from a market's page: start from its threshold and its day.
  const from = useQuery(() => (market ? client.getMarket(market) : Promise.resolve(null)), [client, market], 0);
  const terms = coverTermsOf(from.data);
  const initial: Partial<CoverForm> = terms ? { worry: terms.threshold, date: dayOf(terms.observeAt) } : {};
  return (
    <section>
      <div className="page-head">
        <div>
          <span className="eyebrow">{NETWORK} · price cover</span>
          <h1>Price cover</h1>
          <p className="lede">
            Hold ADA and worried it ends below a price on a date? On a market asking whether ADA/USD will be at or above
            that price, each NO pays one unit if ADA ends below it. Buy NO from the live book with one signature, or write
            cover: mint sets and offer the NO at a premium, keeping the YES.
          </p>
        </div>
      </div>
      <div className="detail-grid">
        <div className="stack">
          <BuyCover initial={initial} />
        </div>
        <div className="stack">
          <WriteCover key={market ?? ""} initial={market ?? null} />
        </div>
      </div>
    </section>
  );
}
