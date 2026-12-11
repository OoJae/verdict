import { useState } from "react";
import { useClient } from "../data/ClientContext";
import { VerdictError } from "../data/client";
import { allowedActions, claimableOf, feeOf, payoutOf, type PhaseInfo } from "../data/phase";
import type { Market, Position } from "../data/types";
import { formatBps, formatCollateral, formatCount, parseCount } from "../lib/format";
import { useActor } from "../wallet/useActor";
import { friendlyWalletError } from "../wallet/errors";
import { useWallet } from "../wallet/WalletContext";
import { useNotices } from "./Notices";

type Tab = "mint" | "burn" | "redeem" | "merge";

const TAB_LABEL: Record<Tab, string> = { mint: "Mint", burn: "Burn set", redeem: "Redeem", merge: "Merge" };

function useRunner() {
  const { client, invalidate } = useClient();
  const { notify } = useNotices();
  const wallet = useWallet();
  const [busy, setBusy] = useState(false);
  const run = async (title: string, fn: () => Promise<string>) => {
    setBusy(true);
    try {
      const txHash = await fn();
      notify({ kind: "success", title, txHash, simulated: client.mode === "mock" });
      invalidate();
      void wallet.refresh();
      return true;
    } catch (e) {
      notify({
        kind: "error",
        title: `${title} failed`,
        detail: e instanceof VerdictError ? e.message : friendlyWalletError(e, "sign"),
      });
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { run, busy };
}

function Quote({ rows }: { rows: [string, string, boolean?][] }) {
  return (
    <dl className="quote">
      {rows.map(([k, v, strong]) => (
        <div key={k} className={strong ? "strong" : ""}>
          <dt>{k}</dt>
          <dd className="mono">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function ActionPanel({
  market,
  info,
  position,
  collateralBalance,
}: {
  market: Market;
  info: PhaseInfo;
  position: Position | null;
  collateralBalance: bigint | null;
}) {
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
    if (info.phase === "Expired") return "The claim deadline has passed and the pools have been swept.";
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

  let body: React.ReactNode = null;
  if (tab === "mint") {
    const k = parseCount(mintIn);
    const valid = k !== null && k > 0n;
    const fee = valid ? feeOf(k!, d.unit, d.mintFeeBps) : 0n;
    const total = valid ? k! * d.unit + fee : 0n;
    const short = valid && collateralBalance !== null && collateralBalance < total;
    body = (
      <>
        <label className="field">
          <span>Sets to mint</span>
          <input inputMode="numeric" value={mintIn} onChange={(e) => setMintIn(e.target.value)} />
        </label>
        <Quote
          rows={[
            ["Collateral", valid ? formatCollateral(k! * d.unit) : "—"],
            [`Mint fee (${formatBps(d.mintFeeBps)}, rounded up)`, valid ? formatCollateral(fee) : "—"],
            ["You pay", valid ? formatCollateral(total) : "—", true],
            ["You receive", valid ? `${formatCount(k!)} YES + ${formatCount(k!)} NO` : "—"],
          ]}
        />
        {short && <p className="warn small">Your tUSD balance is lower than this. Use the faucet on the Protocol page.</p>}
        <button
          type="button"
          className="btn primary block"
          disabled={!!blocked || !valid || busy}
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
          <input inputMode="numeric" placeholder={sets.toString()} value={burnIn} onChange={(e) => setBurnIn(e.target.value)} />
        </label>
        <Quote
          rows={[
            ["You burn", k !== null ? `${formatCount(k)} YES + ${formatCount(k)} NO` : "—"],
            ["You receive", k !== null ? formatCollateral(k * d.unit) : "—", true],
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
            <input inputMode="numeric" placeholder={yes.toString()} value={redeemYes} onChange={(e) => setRedeemYes(e.target.value)} />
          </label>
          <label className="field">
            <span>NO</span>
            <input inputMode="numeric" placeholder={no.toString()} value={redeemNo} onChange={(e) => setRedeemNo(e.target.value)} />
          </label>
        </div>
        <Quote
          rows={[
            ["Rule", info.effective.type === "Final"
              ? info.effective.outcome === "Void" ? "Void: every token pays unit/2" : `${info.effective.outcome} wins: pays unit, loser 0`
              : info.effective.type === "TimedOut" ? "Timed out: every token pays unit/2" : "Pending: only complete sets pay"],
            ["You receive", pay !== null ? formatCollateral(pay) : "—", true],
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
          <input inputMode="numeric" value={mergeIn} onChange={(e) => setMergeIn(e.target.value)} />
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
      <div className="position-grid">
        <div>
          <div className="muted small">YES</div>
          <div className="big mono">{formatCount(yes)}</div>
        </div>
        <div>
          <div className="muted small">NO</div>
          <div className="big mono">{formatCount(no)}</div>
        </div>
        <div>
          <div className="muted small">Claimable now</div>
          <div className="big mono">{formatCollateral(claim.now)}</div>
        </div>
      </div>
      {!claim.allClaimable && info.phase !== "Expired" && (claim.unpairedYes > 0n || claim.unpairedNo > 0n) && (
        <p className="muted small">
          {formatCount(claim.unpairedYes + claim.unpairedNo)} unpaired token(s) pay out once the market is final.
        </p>
      )}
      {collateralBalance !== null && (
        <p className="muted small">Wallet: {formatCollateral(collateralBalance)}</p>
      )}

      <div className="tabs" role="tablist">
        {(Object.keys(TAB_LABEL) as Tab[]).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            className={`tab ${tab === t ? "active" : ""} ${disabledReason(t) ? "dim" : ""}`}
            onClick={() => setTab(t)}
          >
            {TAB_LABEL[t]}
          </button>
        ))}
      </div>
      <div className="tab-body">
        {body}
        {blocked && <p className="muted small">{blocked}</p>}
        {!blocked && actor.note && <p className="muted small">{actor.note}</p>}
      </div>
    </div>
  );
}
