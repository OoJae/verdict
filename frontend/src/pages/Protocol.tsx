import { useState } from "react";
import { Copy } from "../components/Copy";
import { Countdown } from "../components/Countdown";
import { useNotices } from "../components/Notices";
import { useClient } from "../data/ClientContext";
import { VerdictError } from "../data/client";
import type { AssetClass, Credential, MarketConfig } from "../data/types";
import { deployment, deploymentSourceLabel, faucetMax, hashRows } from "../deployments";
import { DATA_MODE, NETWORK } from "../env";
import {
  formatAda,
  formatBps,
  formatCollateral,
  formatDateTime,
  formatWindow,
  parseUnits,
  shortAddress,
  shortHex,
} from "../lib/format";
import { useNow, useQuery } from "../lib/hooks";
import { useActor } from "../wallet/useActor";
import { friendlyWalletError } from "../wallet/errors";

type Field = { label: string; get: (c: MarketConfig) => string };

const cred = (c: Credential) => `${c.type === "Script" ? "Script" : "Key"} ${shortHex(c.hash)}`;
const asset = (a: AssetClass) => `${shortHex(a.policy, 6, 4)}.${a.name}`;

const FIELDS: Field[] = [
  { label: "Paused", get: (c) => (c.paused ? "Yes" : "No") },
  { label: "Allowed collateral", get: (c) => c.allowedCollateral.map(asset).join(", ") },
  { label: "Minimum unit", get: (c) => formatCollateral(c.minUnit) },
  { label: "Creation fee", get: (c) => formatAda(c.creationFeeLovelace) },
  { label: "Mint fee", get: (c) => formatBps(c.mintFeeBps) },
  { label: "Creator share", get: (c) => formatBps(c.creatorShareBps) },
  { label: "Challenge window", get: (c) => formatWindow(c.challengeWindow) },
  { label: "Min trading window", get: (c) => formatWindow(c.minTradingWindow) },
  { label: "Min resolution window", get: (c) => formatWindow(c.minResolutionWindow) },
  { label: "Min claim window", get: (c) => formatWindow(c.minClaimWindow) },
  { label: "Guardian", get: (c) => cred(c.guardian) },
  { label: "Fee address", get: (c) => shortAddress(c.feeAddress) },
];

function Faucet() {
  const { client, invalidate } = useClient();
  const { notify } = useNotices();
  const actor = useActor();
  const [amount, setAmount] = useState("100");
  const [busy, setBusy] = useState(false);
  const max = faucetMax();
  const v = parseUnits(amount);
  const valid = v !== null && v > 0n && v <= max;

  const go = async () => {
    if (!actor.ctx || v === null) return;
    setBusy(true);
    try {
      const tx = await client.faucet(actor.ctx, { amount: v });
      notify({ kind: "success", title: `Minted ${formatCollateral(v)}`, txHash: tx, simulated: client.mode === "mock" });
      invalidate();
    } catch (e) {
      notify({ kind: "error", title: "Faucet failed", detail: e instanceof VerdictError ? e.message : friendlyWalletError(e, "sign") });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card">
      <h2>tUSD faucet</h2>
      <p className="muted small">
        tUSD is a {NETWORK} test asset with no value, used as market collateral. Anyone can mint up to{" "}
        {formatCollateral(max)} per transaction.
      </p>
      <div className="row gap end-align">
        <label className="field grow">
          <span>Amount (tUSD)</span>
          <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <button type="button" className="btn primary" disabled={!actor.ctx || !valid || busy} onClick={go}>
          {busy ? "Working…" : "Mint tUSD"}
        </button>
      </div>
      {v !== null && v > max && <p className="warn small">At most {formatCollateral(max)} per transaction.</p>}
      {actor.blocked && <p className="muted small">{actor.blocked}</p>}
      {!actor.blocked && actor.note && <p className="muted small">{actor.note}</p>}
    </div>
  );
}

export function ProtocolPage() {
  const { client, version } = useClient();
  const now = useNow(1000);
  const q = useQuery(() => client.readConfig(), [client, version]);
  const rows = hashRows();
  const groups = [...new Set(rows.map((r) => r.group))];
  const cfg = q.data;

  return (
    <section>
      <div className="page-head">
        <div>
          <h1>Protocol</h1>
          <p className="muted">
            Governed market configuration (S_M settings). Live markets keep the values they snapshotted at creation; a
            change only affects markets created after it is applied.
          </p>
        </div>
      </div>

      <div className="detail-grid">
        <div className="stack">
          <div className="card">
            <div className="row between wrap">
              <h2>Configuration</h2>
              {cfg?.next && cfg.nextApply !== null && (
                <span className="small">
                  {cfg.nextApply > now ? (
                    <Countdown at={cfg.nextApply} now={now} label="Next config applicable" />
                  ) : (
                    <span>Next config applicable since {formatDateTime(cfg.nextApply)}</span>
                  )}
                </span>
              )}
            </div>
            {q.error && <p className="err">{q.error}</p>}
            {!cfg && !q.error && <p className="muted">Loading…</p>}
            {cfg && (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Field</th>
                      <th>Current</th>
                      <th>Next</th>
                    </tr>
                  </thead>
                  <tbody>
                    {FIELDS.map((f) => {
                      const cur = f.get(cfg.current);
                      const nxt = cfg.next ? f.get(cfg.next) : null;
                      return (
                        <tr key={f.label}>
                          <td>{f.label}</td>
                          <td className="mono">{cur}</td>
                          <td className={`mono ${nxt !== null && nxt !== cur ? "changed" : "muted"}`}>{nxt ?? "—"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {cfg && !cfg.next && <p className="muted small">No change is queued.</p>}
            {cfg?.next && (
              <p className="muted small">
                A queued change takes effect only when the committee applies it after the delay; highlighted values differ
                from the current configuration.
              </p>
            )}
          </div>

          <div className="card">
            <div className="row between wrap">
              <h2>Deployment ({deployment?.network ?? NETWORK})</h2>
              {!deployment && <span className="badge phase-closed">Not deployed yet</span>}
            </div>
            {deployment ? (
              <p className="muted small">
                From {deploymentSourceLabel()}
                {typeof deployment.txs?.["launch-sm"] === "string" && (
                  <>
                    {" "}· settings launched in <Copy value={deployment.txs["launch-sm"]} display={shortHex(deployment.txs["launch-sm"], 8, 6)} />
                  </>
                )}
              </p>
            ) : (
              <p className="muted small">
                No deployment record for {NETWORK} is bundled in this build. Deploying with the off-chain CLI writes
                deployments/{NETWORK}.json; rebuild the app afterwards.
              </p>
            )}
            {groups.map((g) => (
              <div key={g} className="hash-group">
                <h3>{g}</h3>
                <table className="table">
                  <tbody>
                    {rows
                      .filter((r) => r.group === g)
                      .map((r) => (
                        <tr key={r.key}>
                          <td>{r.label}</td>
                          <td className="num">
                            <Copy value={r.value} display={r.value ? shortHex(r.value, 10, 8) : undefined} />
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            ))}
          </div>
        </div>

        <div className="stack sticky">
          <Faucet />
          <div className="card">
            <h2>About this build</h2>
            <dl className="kv">
              <div><dt>Network</dt><dd>{NETWORK}</dd></div>
              <div><dt>Data</dt><dd>{DATA_MODE === "mock" ? "Demo fixtures (simulated)" : "On-chain"}</dd></div>
            </dl>
            <p className="muted small">
              Experimental and not audited; ContractsLibrary is a 0.x preview and is not audited either. Test deployments only. The preprod guardian, committee and
              settings-admin keys are held by one operator: the M-of-N structure is real, the independence is not.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
