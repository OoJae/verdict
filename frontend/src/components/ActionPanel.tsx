import { useState } from "react";
import { useClient } from "../data/ClientContext";
import { allowedActions, claimableOf, feeOf, payoutOf, type PhaseInfo } from "../data/phase";
import type { AssetClass, Market, Position } from "../data/types";
import { deployment } from "../deployments";
import { NETWORK } from "../env";
import { freshPoolLovelace } from "../lib/deposit";
import { collateralSource, isWadaAsset, TUSD_FAUCET_HREF } from "../lib/faucet";
import { collateralSymbol, formatAda, formatBps, formatCollateral, formatCount, isFaucetAsset, parseCount } from "../lib/format";
import { keepTogether } from "../lib/keep";
import { useActor } from "../wallet/useActor";
import { CollectOrderSection } from "./liquidity/CollectOrders";
import { Tabs } from "./Tabs";
import { UnitInput } from "./UnitInput";
import { useRunner } from "./useRunner";

type Tab = "mint" | "burn" | "redeem" | "merge";

const TAB_LABEL: Record<Tab, string> = { mint: "Mint", burn: "Burn set", redeem: "Redeem", merge: "Merge" };

/** A figure ("10.05 tUSD", "about 2.1 ADA", "—") is set in the ledger face; a phrase ("shown by your wallet") is not. */
const isFigure = (v: string) => /^(about )?[\d.,—−-]/.test(v);

export function Quote({ rows }: { rows: [string, string, boolean?][] }) {
  return (
    <dl className="quote">
      {rows.map(([k, v, strong]) => (
        <div key={k} className={strong ? "strong" : ""}>
          <dt>{k}</dt>
          <dd className={isFigure(v) ? "mono" : undefined}>{keepTogether(v)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The quote row every action shows: Verdict does not compute the fee, the wallet does. */
export const NETWORK_FEE_ROW: [string, string] = ["Network fee", "shown by your wallet"];

/** Not enough collateral for this action, and where to get more. */
export function LowBalance({ asset }: { asset: AssetClass }) {
  const source = collateralSource(asset, NETWORK);
  return (
    <p className="warn small">
      Your {isWadaAsset(asset) ? "ADA" : collateralSymbol(asset)} balance is lower than this.
      {isFaucetAsset(asset) ? (
        <>
          {" "}
          <a href={TUSD_FAUCET_HREF}>Get tUSD from the faucet on the Protocol page.</a>
        </>
      ) : (
        source && <> {source.text}</>
      )}
    </p>
  );
}

/** A market whose collateral the tUSD faucet does not give: what it is and where it comes from. */
export function CollateralNote({ asset }: { asset: AssetClass }) {
  const source = collateralSource(asset, NETWORK);
  if (!source) return null;
  return (
    <p className="muted small">
      {source.text}
      {source.link && (
        <>
          {" "}
          <a href={source.link} target="_blank" rel="noreferrer">
            Where Circle issues it
          </a>
          .
        </>
      )}
    </p>
  );
}

type PanelProps = {
  market: Market;
  info: PhaseInfo;
  position: Position | null;
  collateralBalance: bigint | null;
};

/** What the holder has in a market, as three figures. */
function PositionFigures({ yes, no, claimNow, collateral }: { yes: bigint; no: bigint; claimNow: bigint; collateral: AssetClass }) {
  return (
    <div className="position-grid">
      <div>
        <div className="label">YES</div>
        <div className="big mono">{formatCount(yes)}</div>
      </div>
      <div>
        <div className="label">NO</div>
        <div className="big mono">{formatCount(no)}</div>
      </div>
      <div>
        <div className="label">Claimable now</div>
        <div className="big mono">{formatCollateral(claimNow, collateral)}</div>
      </div>
    </div>
  );
}

/**
 * The holder's position and what they can do with it. Past the claim
 * deadline nothing can be done: the panel says so and offers no form.
 */
export function ActionPanel(props: PanelProps) {
  if (props.info.phase !== "Expired") return <PositionActions {...props} />;
  const d = props.market.datum;
  return (
    <div className="card">
      <h2>Your position</h2>
      <PositionFigures yes={props.position?.yes ?? 0n} no={props.position?.no ?? 0n} claimNow={0n} collateral={d.collateral} />
      <p className="muted small">The claim deadline has passed. Claims are closed; what is left can be swept.</p>
    </div>
  );
}

function PositionActions({ market, info, position, collateralBalance }: PanelProps) {
  const allowed = allowedActions(info.phase);
  const firstTab: Tab = allowed.mint ? "mint" : allowed.redeem ? "redeem" : "burn";
  const [tab, setTab] = useState<Tab>(firstTab);
  const actor = useActor();
  const { client } = useClient();
  const { run, busy } = useRunner();
  const d = market.datum;
  const yes = position?.yes ?? 0n;
  const no = position?.no ?? 0n;
  const sets = yes < no ? yes : no;

  const [mintIn, setMintIn] = useState("10");
  const [burnIn, setBurnIn] = useState("");
  const [redeemYes, setRedeemYes] = useState("");
  const [redeemNo, setRedeemNo] = useState("");
  const [mergeIn, setMergeIn] = useState("2");

  const disabledReason = (t: Tab): string | null => {
    switch (t) {
      case "mint":
        return allowed.mint ? null : "Minting closes at the cutoff.";
      case "burn":
        return null;
      case "redeem":
        return allowed.redeem ? null : "Unpaired tokens pay out once the market is final or timed out. Burn complete sets now instead.";
      case "merge":
        return market.pools.length >= 2 ? null : "This market has fewer than two pools.";
    }
  };

  const blocked = disabledReason(tab) ?? actor.blocked;
  // A mint into a market with no pool opens one, and the pool must hold the ledger's minimum ADA.
  const opensPool = market.pools.length === 0;

  let body: React.ReactNode = null;
  if (tab === "mint") {
    const k = parseCount(mintIn);
    const valid = k !== null && k > 0n;
    const fee = valid ? feeOf(k!, d.unit, d.mintFeeBps) : 0n;
    const total = valid ? k! * d.unit + fee : 0n;
    const short = valid && collateralBalance !== null && collateralBalance < total;
    const poolLovelace = opensPool
      ? freshPoolLovelace(d, valid ? total : d.unit, deployment?.addresses.pool, NETWORK === "mainnet" ? 1 : 0)
      : null;
    body = (
      <>
        <label className="field">
          <span>Sets to mint</span>
          <UnitInput unit="sets" inputMode="numeric" value={mintIn} onChange={(e) => setMintIn(e.target.value)} />
        </label>
        <Quote
          rows={[
            ["Collateral", valid ? formatCollateral(k! * d.unit, d.collateral) : "—"],
            [`Mint fee (${formatBps(d.mintFeeBps)}, rounded up)`, valid ? formatCollateral(fee, d.collateral) : "—"],
            ["You pay", valid ? formatCollateral(total, d.collateral) : "—", true],
            ...(opensPool
              ? [["ADA deposit (freed on merge or sweep)", poolLovelace !== null ? `about ${formatAda(((poolLovelace + 9_999n) / 10_000n) * 10_000n)}` : "the ledger minimum"] as [string, string]]
              : []),
            ["You receive", valid ? `${formatCount(k!)} YES + ${formatCount(k!)} NO` : "—"],
            NETWORK_FEE_ROW,
          ]}
        />
        {opensPool && (
          <p className="muted small">
            No set has been minted here yet, so this mint opens the pool that holds the collateral. Every output on
            Cardano holds some ADA; whoever later merges or sweeps the pool takes that deposit back out.
          </p>
        )}
        {short && <LowBalance asset={d.collateral} />}
        <button
          type="button"
          className="btn primary block"
          disabled={!!blocked || !valid || short || busy}
          onClick={() => actor.ctx && run(`Minted ${k} set(s)`, () => client.mint(actor.ctx!, { marketId: d.marketId, sets: k! }))}
        >
          {busy ? "Working…" : "Mint sets"}
        </button>
      </>
    );
  } else if (tab === "burn") {
    const k = parseCount(burnIn || sets.toString());
    const valid = k !== null && k > 0n && k <= sets;
    body = (
      <>
        <label className="field">
          <span>
            Sets to burn <button type="button" className="link-btn" onClick={() => setBurnIn(sets.toString())}>max {formatCount(sets)}</button>
          </span>
          <UnitInput unit="sets" inputMode="numeric" placeholder={sets.toString()} value={burnIn} onChange={(e) => setBurnIn(e.target.value)} />
        </label>
        <Quote
          rows={[
            ["You burn", k !== null ? `${formatCount(k)} YES + ${formatCount(k)} NO` : "—"],
            ["You receive", k !== null ? formatCollateral(k * d.unit, d.collateral) : "—", true],
            NETWORK_FEE_ROW,
          ]}
        />
        <p className="muted small">A complete set always pays one unit, whatever the outcome, until the claim deadline.</p>
        {k !== null && k > sets && <p className="warn small">You hold {formatCount(sets)} complete set(s).</p>}
        <button
          type="button"
          className="btn primary block"
          disabled={!!blocked || !valid || busy}
          onClick={() => actor.ctx && run(`Burned ${k} set(s)`, () => client.burn(actor.ctx!, { marketId: d.marketId, sets: k! }))}
        >
          {busy ? "Working…" : "Burn sets"}
        </button>
      </>
    );
  } else if (tab === "redeem") {
    const y = parseCount(redeemYes || yes.toString());
    const n = parseCount(redeemNo || no.toString());
    const valid = y !== null && n !== null && y + n > 0n && y <= yes && n <= no;
    const pay = valid ? payoutOf(info.effective, d.unit, y!, n!) : null;
    body = (
      <>
        <div className="grid2">
          <label className="field">
            <span>YES</span>
            <UnitInput unit="YES" inputMode="numeric" placeholder={yes.toString()} value={redeemYes} onChange={(e) => setRedeemYes(e.target.value)} />
          </label>
          <label className="field">
            <span>NO</span>
            <UnitInput unit="NO" inputMode="numeric" placeholder={no.toString()} value={redeemNo} onChange={(e) => setRedeemNo(e.target.value)} />
          </label>
        </div>
        <Quote
          rows={[
            ["Rule", info.effective.type === "Final"
              ? info.effective.outcome === "Void" ? "Void: every token pays half a unit" : `${info.effective.outcome} wins: pays a unit, the other side nothing`
              : info.effective.type === "TimedOut" ? "Timed out: every token pays half a unit" : "Pending: only complete sets pay"],
            ["You receive", pay !== null ? formatCollateral(pay, d.collateral) : "—", true],
            NETWORK_FEE_ROW,
          ]}
        />
        <button
          type="button"
          className="btn primary block"
          disabled={!!blocked || !valid || pay === null || busy}
          onClick={() =>
            actor.ctx && run("Redeemed", () => client.redeem(actor.ctx!, { marketId: d.marketId, yes: y!, no: n! }))
          }
        >
          {busy ? "Working…" : "Redeem"}
        </button>
      </>
    );
  } else {
    const k = parseCount(mergeIn);
    const valid = k !== null && k >= 2n && k <= BigInt(market.pools.length);
    body = (
      <>
        <p className="muted small">
          Combines the smallest pools of this market into one. No tokens move and the pooled collateral is unchanged; the
          freed min-ADA goes to whoever submits. Anyone can merge.
        </p>
        <label className="field">
          <span>Pools to merge (of {market.pools.length})</span>
          <UnitInput unit="pools" inputMode="numeric" value={mergeIn} onChange={(e) => setMergeIn(e.target.value)} />
        </label>
        <button
          type="button"
          className="btn primary block"
          disabled={!!blocked || !valid || busy}
          onClick={() => actor.ctx && run(`Merged ${k} pools`, () => client.merge(actor.ctx!, { marketId: d.marketId, pools: Number(k) }))}
        >
          {busy ? "Working…" : "Merge pools"}
        </button>
      </>
    );
  }

  const claim = claimableOf(info, d.unit, yes, no);

  return (
    <div className="card">
      <h2>Your position</h2>
      <PositionFigures yes={yes} no={no} claimNow={claim.now} collateral={d.collateral} />
      {!claim.allClaimable && (claim.unpairedYes > 0n || claim.unpairedNo > 0n) && (
        <p className="muted small">
          {formatCount(claim.unpairedYes + claim.unpairedNo)} unpaired token(s) pay out once the market is final.
        </p>
      )}
      {collateralBalance !== null && (
        <p className="muted small">
          Wallet: {isWadaAsset(d.collateral) ? `${formatAda(collateralBalance)}, wrapped to wADA as you pay` : formatCollateral(collateralBalance, d.collateral)}
        </p>
      )}
      {allowed.mint && <CollateralNote asset={d.collateral} />}

      <Tabs
        label="Position actions"
        items={(Object.keys(TAB_LABEL) as Tab[]).map((t) => ({
          id: t,
          label: TAB_LABEL[t],
          dim: !!disabledReason(t),
          title: disabledReason(t) ?? undefined,
        }))}
        selected={tab}
        onSelect={setTab}
      >
        {body}
        {blocked && <p className="muted small">{blocked}</p>}
        {!blocked && actor.note && <p className="muted small">{actor.note}</p>}
      </Tabs>
      <CollectOrderSection market={market} info={info} position={position} />
    </div>
  );
}
