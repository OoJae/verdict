import { useEffect, useRef, useState } from "react";
import { Copy } from "../components/Copy";
import { Countdown } from "../components/Countdown";
import { BuildApiSection } from "../components/data/BuildApiSection";
import { CoverSection } from "../components/data/CoverLink";
import { LoadState } from "../components/LoadState";
import { useNotices } from "../components/Notices";
import { UnitInput } from "../components/UnitInput";
import { useClient } from "../data/ClientContext";
import { VerdictError } from "../data/client";
import { guardianLabel, guardianOf, type KnownGuardians } from "../data/guardian";
import type { AssetClass, Credential, DisputeInfo, MarketConfig } from "../data/types";
import { deployment, deploymentSourceLabel, faucetMax, guardianMultisig, hashRows } from "../deployments";
import { DATA_MODE, NETWORK } from "../env";
import { explorerTx } from "../lib/explorer";
import { ADA_FAUCET_URL } from "../lib/faucet";
import {
  formatAda,
  formatBps,
  collateralSymbol,
  formatCollateral,
  formatUnits,
  formatCount,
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
const asset = (a: AssetClass) => `${collateralSymbol(a)} (${shortHex(a.policy, 6, 4)})`;

/** The smallest unit a market may lock, in each allowed collateral (they share 6 decimals). */
export function minUnitText(c: Pick<MarketConfig, "minUnit" | "allowedCollateral">): string {
  if (c.allowedCollateral.length === 0) return formatUnits(c.minUnit);
  return c.allowedCollateral.map((a) => formatCollateral(c.minUnit, a)).join(" or ");
}

/** The guardian, named when this build knows it: the multisig that vetoes, or the dispute script and its bond. */
export function guardianText(c: Credential, known: KnownGuardians): string {
  const g = guardianOf(c, known);
  return g.kind === "unknown" ? cred(c) : `${guardianLabel(g)} · ${cred(c)}`;
}

export function configFields(known: KnownGuardians): Field[] {
  return [
    { label: "Paused", get: (c) => (c.paused ? "Yes" : "No") },
    { label: "Allowed collateral", get: (c) => c.allowedCollateral.map(asset).join(", ") },
    { label: "Minimum unit", get: minUnitText },
    { label: "Creation fee", get: (c) => formatAda(c.creationFeeLovelace) },
    { label: "Mint fee", get: (c) => formatBps(c.mintFeeBps) },
    { label: "Creator share", get: (c) => formatBps(c.creatorShareBps) },
    { label: "Challenge window", get: (c) => formatWindow(c.challengeWindow) },
    { label: "Min trading window", get: (c) => formatWindow(c.minTradingWindow) },
    { label: "Min resolution window", get: (c) => formatWindow(c.minResolutionWindow) },
    { label: "Min claim window", get: (c) => formatWindow(c.minClaimWindow) },
    { label: "Guardian", get: (c) => guardianText(c.guardian, known) },
    { label: "Fee address", get: (c) => shortAddress(c.feeAddress) },
  ];
}

/** The DAO that resolves DAO markets (L2), when this build has one. */
function DaoSection() {
  const { client, version } = useClient();
  const q = useQuery(() => client.daoInfo(), [client, version]);
  const dao = q.data;
  if (dao === undefined) {
    return (
      <div className="card">
        <h2>DAO</h2>
        {q.error ? <p className="err">{q.error}</p> : <p className="muted">Loading…</p>}
      </div>
    );
  }
  if (dao === null) {
    return (
      <div className="card">
        <h2>DAO</h2>
        <p className="muted small">
          No DAO record for {NETWORK} is bundled in this build (deployments/{NETWORK}.dao.json), so no market is shown as
          DAO-resolved.
        </p>
      </div>
    );
  }
  const tok = dao.stakeToken.label;
  const t = dao.thresholds;
  const rules: [string, string][] = [
    ["Open a poll", `${formatCount(t.create)} ${tok} staked`],
    ["Cosign a draft", `${formatCount(t.cosign)} ${tok}`],
    ["Accept a draft", `${formatCount(t.accept)} ${tok} of cosigning stake`],
    ["Vote", `${formatCount(t.vote)} ${tok} staked`],
    ["Winner needs", `${formatCount(t.execute)} ${tok}, and more votes than each other option`],
    ["Draft window", formatWindow(dao.timings.draftLength)],
    ["Voting window", formatWindow(dao.timings.votingLength)],
    ["Tally window", formatWindow(dao.timings.tallyLength)],
  ];
  return (
    <div className="card">
      <div className="row between wrap">
        <h2>DAO</h2>
        <span className="muted small">From {dao.source}</span>
      </div>
      <p className="muted small">
        Resolves DAO markets. Such a market's resolver is three resolve_effect scripts (Yes, No, Void); a poll lists them
        as its options and {tok} stakers vote. Ending the poll after its tally proposes the winner on the market, and the
        guardian's challenge window follows as for any market. The effects accept only a poll that lists all three, in that
        order, and whose draft is set to end at or after the market's event time (markets created before that check was
        added name an original build without it, and are labelled).
      </p>
      <dl className="kv">
        <div>
          <dt>Stake token</dt>
          <dd>
            {tok} <Copy value={dao.stakeToken.unit} display={shortHex(dao.stakeToken.unit, 10, 8)} label={`${tok} token unit`} />
          </dd>
        </div>
        <div>
          <dt>Staked</dt>
          <dd>
            {dao.staked ? (
              `${formatCount(dao.staked.total)} ${tok} in ${dao.staked.positions} position${dao.staked.positions === 1 ? "" : "s"}`
            ) : (
              <span className="muted">could not be read</span>
            )}
          </dd>
        </div>
        <div>
          <dt>Rule changes</dt>
          <dd>
            {cred(dao.settingsAuth)}; a change can apply {formatWindow(dao.applyDelay)} after it is proposed
          </dd>
        </div>
        {dao.launchTx && (
          <div>
            <dt>Launched in</dt>
            <dd>
              <Copy value={dao.launchTx} display={shortHex(dao.launchTx, 8, 6)} label="DAO launch transaction" href={explorerTx(dao.launchTx)} />
            </dd>
          </div>
        )}
      </dl>
      <div className="hash-group">
        <h3>Rules</h3>
        <table className="table">
          <tbody>
            {rules.map(([k, v]) => (
              <tr key={k}>
                <td>{k}</td>
                <td className="mono">{v}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted small">
          {dao.rulesSource === "chain"
            ? "Read from the DAO's Settings UTxO."
            : `From ${dao.source}: the DAO's Settings UTxO could not be read.`}
        </p>
      </div>
      <div className="hash-group">
        <h3>Validators</h3>
        <table className="table">
          <tbody>
            {dao.validators.map((v) => (
              <tr key={v.key}>
                <td>{v.label}</td>
                <td className="num">
                  <div>
                    <Copy value={v.hash} display={shortHex(v.hash, 10, 8)} label={`${v.label} hash`} />
                  </div>
                  <div>
                    <Copy value={v.address} display={shortAddress(v.address)} label={`${v.label} address`} />
                  </div>
                </td>
              </tr>
            ))}
            <tr>
              <td>DAO settings NFT</td>
              <td className="num">
                <Copy value={dao.settingsNftUnit} display={shortHex(dao.settingsNftUnit, 10, 8)} label="DAO settings NFT" />
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** The attestor group that resolves attestor markets (L3), when this build has one. */
function AttestorSection() {
  const { client } = useClient();
  const q = useQuery(() => client.attestorInfo(), [client]);
  const g = q.data;
  if (g === undefined) {
    return (
      <div className="card">
        <h2>Attestor group</h2>
        {q.error ? <p className="err">{q.error}</p> : <p className="muted">Loading…</p>}
      </div>
    );
  }
  if (g === null) {
    return (
      <div className="card">
        <h2>Attestor group</h2>
        <p className="muted small">
          No usable attestor record for {NETWORK} is bundled in this build (deployments/{NETWORK}.attestor.json), so no
          market is shown as attestor-resolved and markets cannot be opened here.
        </p>
      </div>
    );
  }
  return (
    <div className="card">
      <div className="row between wrap">
        <h2>Attestor group</h2>
        <span className="muted small">From {g.source}</span>
      </div>
      <p className="muted small">
        Resolves attestor markets, including those opened on the Create page. Its {g.size} members hold shares of one BLS
        key; any {g.threshold} partial signatures combine into the group's signature on (network tag, outcome policy,
        market, outcome), which bls_attestor checks on chain with one pairing. This build rebuilt the credential from the
        group key, the network tag and the deployment's outcome policy, and it matches the record.
      </p>
      <dl className="kv">
        <div>
          <dt>Threshold</dt>
          <dd>
            {g.threshold} of {g.size}
          </dd>
        </div>
        <div>
          <dt>Group key (G2)</dt>
          <dd>
            <Copy value={g.groupKey} display={shortHex(g.groupKey, 10, 8)} label="attestor group key" />
          </dd>
        </div>
        <div>
          <dt>Network tag</dt>
          <dd className="mono">{g.networkTag}</dd>
        </div>
        <div>
          <dt>Credential</dt>
          <dd>
            <Copy value={g.hash} display={shortHex(g.hash, 10, 8)} label="attestor group credential" />
          </dd>
        </div>
        <div>
          <dt>Reward address</dt>
          <dd>
            <Copy value={g.rewardAddress} display={shortAddress(g.rewardAddress)} label="attestor group reward address" />
          </dd>
        </div>
        {g.registerTx && (
          <div>
            <dt>Registered in</dt>
            <dd>
              <Copy value={g.registerTx} display={shortHex(g.registerTx, 8, 6)} label="attestor registration transaction" href={explorerTx(g.registerTx)} />
            </dd>
          </div>
        )}
      </dl>
    </div>
  );
}

function Faucet({ focus }: { focus: boolean }) {
  const { client, invalidate } = useClient();
  const heading = useRef<HTMLHeadingElement>(null);
  // Opened from a "get tUSD" link: bring the faucet into view and put focus on it.
  useEffect(() => {
    if (!focus) return;
    const h = heading.current;
    h?.scrollIntoView({ block: "center" });
    h?.focus({ preventScroll: true });
  }, [focus]);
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
    <div className="card" id="faucet">
      <h2 ref={heading} tabIndex={-1}>
        tUSD faucet
      </h2>
      <p className="muted small">
        tUSD is a {NETWORK} test asset with no value, used as market collateral. Anyone can mint up to{" "}
        {formatCollateral(max)} per transaction.
      </p>
      <div className="row gap end-align">
        <label className="field grow">
          <span>Amount (tUSD)</span>
          <UnitInput unit="tUSD" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <button type="button" className="btn primary" disabled={!actor.ctx || !valid || busy} onClick={go}>
          {busy ? "Working…" : "Mint tUSD"}
        </button>
      </div>
      {v !== null && v > max && <p className="warn small">At most {formatCollateral(max)} per transaction.</p>}
      {NETWORK !== "mainnet" && (
        <p className="muted small">
          Minting is a transaction, so the wallet also needs some test ADA for the network fee.{" "}
          <a href={ADA_FAUCET_URL} target="_blank" rel="noreferrer">
            Get test ADA from the Cardano testnet faucet
          </a>
          .
        </p>
      )}
      {actor.blocked && <p className="muted small">{actor.blocked}</p>}
      {!actor.blocked && actor.note && <p className="muted small">{actor.note}</p>}
    </div>
  );
}

/** The dispute script this build knows: the guardian credential with which anyone can dispute a proposal. */
function DisputeRows({ d }: { d: DisputeInfo }) {
  const rows: [string, React.ReactNode][] = [
    ["Dispute script (guardian credential, bond policy)", <Copy key="h" value={d.hash} display={shortHex(d.hash, 10, 8)} label="dispute script hash" />],
    ["Bond address", <Copy key="a" value={d.address} display={shortAddress(d.address)} label="dispute bond address" />],
    ["Bond", formatAda(d.bond)],
    ["Arbiter", d.arbiterLabel ?? cred(d.arbiter)],
  ];
  if (d.registerTx) {
    rows.push([
      "Registered in",
      <Copy key="r" value={d.registerTx} display={shortHex(d.registerTx, 8, 6)} label="dispute registration transaction" href={explorerTx(d.registerTx)} />,
    ]);
  }
  return (
    <div className="hash-group">
      <h3>Open disputes</h3>
      <table className="table">
        <tbody>
          {rows.map(([k, v]) => (
            <tr key={k}>
              <td>{k}</td>
              <td className="num">{v}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">From {d.source}.</p>
    </div>
  );
}

export function ProtocolPage({ section }: { section?: "faucet" }) {
  const { client, version } = useClient();
  const now = useNow(1000);
  const q = useQuery(() => client.readConfig(), [client, version]);
  const dispute = useQuery(() => client.disputeInfo(), [client]);
  const rows = hashRows();
  const groups = [...new Set(rows.map((r) => r.group))];
  const cfg = q.data;
  const fields = configFields({ multisig: guardianMultisig(), dispute: dispute.data ?? null });

  return (
    <section>
      <div className="page-head">
        <div>
          <span className="eyebrow">{NETWORK} · governed configuration</span>
          <h1>Protocol</h1>
          <p className="lede">
            Governed market configuration (S_M settings). Live markets keep the values they snapshotted at creation; a
            change only affects markets created after it is applied.
          </p>
        </div>
      </div>

      {/* The faucet column leads the page source, so on a phone it is near the
          top; on a wide screen it sits on the right. */}
      <div className="detail-grid side-first">
        <div className="stack sticky">
          <Faucet focus={section === "faucet"} />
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
            {!cfg && <LoadState q={q} label="Reading the configuration…" inline />}
            {cfg && q.error && <p className="err small">Could not refresh the configuration ({q.error}); showing the last read.</p>}
            {cfg && (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Protocol configuration">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Field</th>
                      <th>Current</th>
                      <th>Next</th>
                    </tr>
                  </thead>
                  <tbody>
                    {fields.map((f) => {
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
                    {" "}· settings launched in{" "}
                    <Copy
                      value={deployment.txs["launch-sm"]}
                      display={shortHex(deployment.txs["launch-sm"], 8, 6)}
                      label="settings launch transaction"
                      href={explorerTx(deployment.txs["launch-sm"])}
                    />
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
                            <Copy
                              value={r.value}
                              display={r.value ? shortHex(r.value, 10, 8) : undefined}
                              label={r.label}
                              href={r.group === "Reference scripts" ? explorerTx(r.value.split("#")[0]) : undefined}
                            />
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            ))}
            {deployment && dispute.data && <DisputeRows d={dispute.data} />}
          </div>

          <DaoSection />
          <AttestorSection />
          <BuildApiSection />
          <CoverSection />
        </div>
      </div>
    </section>
  );
}
