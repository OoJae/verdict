// The attestor group of an attestor-resolved market (L3): who it is, and
// once something was proposed, whether the signature in the proposing
// transaction checks against the group key. The check runs in this browser:
// the message is rebuilt from the network tag, outcome policy, market id and
// proposed outcome, and verified with one pairing.

import { useMemo } from "react";
import { checkAttestation, groupLabel } from "../data/attestor";
import { useClient } from "../data/ClientContext";
import type { AttestationCheck, AttestorInfo, Market } from "../data/types";
import { NETWORK } from "../env";
import { shortHex, txUrl } from "../lib/format";
import { useQuery } from "../lib/hooks";
import { Copy } from "./Copy";

const sentence = (s: string) => s.replace(/\.?$/, ".");

/** What the market's status says about the group's proposal. */
export function statusText(m: Market, now: number): string | null {
  const s = m.datum.status;
  switch (s.type) {
    case "Open":
      return now > m.datum.resolutionTimeout
        ? "The resolution window closed without a proposal: every token pays half a unit."
        : "Nothing has been proposed yet.";
    case "Proposed":
      return now < s.finalizeAfter
        ? `The group proposed ${s.outcome}. It becomes final after the challenge window unless ${m.dispute ? "someone disputes it" : "the guardian vetoes"}.`
        : `The group proposed ${s.outcome}. The challenge window has passed; it is final.`;
    case "Disputed":
      return m.dispute
        ? `The group proposed ${s.proposed}. It was disputed; the arbiter decides.`
        : `The group proposed ${s.proposed}. The guardian vetoed it; the market is in dispute.`;
    case "Decided":
      return m.dispute
        ? `The group's proposal was disputed, and the market was decided ${s.outcome}.`
        : `The group's proposal was vetoed, and the guardian decided ${s.outcome}.`;
  }
}

function CheckLine({ check }: { check: AttestationCheck }) {
  switch (check.status) {
    case "valid":
      return (
        <div className="verdict ok">
          Signature checks against the group key: the group signed {check.outcome} on this market.
        </div>
      );
    case "invalid":
      return (
        <div className="verdict err">
          Signature does not check against the group key for {check.outcome} on this market.
        </div>
      );
    case "unchecked":
      return <div className="verdict warn">Attestation not checked: {sentence(check.reason ?? "unknown reason")}</div>;
    case "unproposed":
      return null;
  }
}

function Attestation({ m, a }: { m: Market; a: AttestorInfo }) {
  const { client, version } = useClient();
  const d = m.datum;
  const proposed = d.status.type !== "Open";
  // A transaction never changes: read again only when the market's status or UTxO moves.
  const q = useQuery(
    () => (proposed ? client.attestationOf(m) : Promise.resolve(null)),
    [client, version, d.marketId, d.status.type, m.beaconRef?.txHash, proposed],
    0,
  );
  const check = useMemo(
    () => (q.data !== undefined ? checkAttestation(a, d.marketId, d.status, q.data) : null),
    [a, d.marketId, d.status, q.data],
  );
  if (!proposed) return null;
  if (q.error) return <div className="verdict warn">Attestation not checked: {sentence(q.error)}</div>;
  if (!check) return <p className="muted small">Reading the proposing transaction…</p>;
  return (
    <div className="stack check">
      <CheckLine check={check} />
      <dl className="kv small">
        {check.txHash && (
          <div>
            <dt>Proposing transaction</dt>
            <dd>
              <a href={txUrl(NETWORK, check.txHash)} target="_blank" rel="noreferrer" className="mono">
                {shortHex(check.txHash)}
              </a>
            </dd>
          </div>
        )}
        {check.outcome && (
          <div>
            <dt>Outcome checked</dt>
            <dd>{check.outcome}</dd>
          </div>
        )}
        {check.signature && (
          <div>
            <dt>Signature</dt>
            <dd>
              <Copy value={check.signature} display={shortHex(check.signature, 10, 8)} label="signature" />
            </dd>
          </div>
        )}
        {check.message && (
          <div>
            <dt>Message</dt>
            <dd>
              <Copy value={check.message} display={shortHex(check.message, 10, 8)} label="signed message" />
            </dd>
          </div>
        )}
      </dl>
      <p className="muted small">
        Checked in this browser: the message is blake2b-256 of the network tag, the outcome policy, the market id and the
        outcome's tag; the signature is the redeemer of the proposal's withdrawal from the group's reward address.
        {client.mode === "mock" && " Demo data: the group and its signature are a test vector."}
      </p>
    </div>
  );
}

export function AttestorPanel({ m, now }: { m: Market; now: number }) {
  const a = m.attestor;
  if (!a) return null;
  const status = statusText(m, now);
  return (
    <div className="card">
      <h2>Attestor group</h2>
      <p>Resolved by an attestor group: {groupLabel(a)}.</p>
      <p className="muted small">
        Any {a.threshold} of the {a.size} attestors sign the outcome; their partial signatures combine into one signature
        under the group key, and the chain checks it with one pairing whatever the group's size. Anyone can submit the
        signed proposal.
      </p>
      {status && <div className="verdict info">{status}</div>}
      <Attestation m={m} a={a} />
      <dl className="kv small">
        <div>
          <dt>Network tag</dt>
          <dd className="mono">{a.networkTag}</dd>
        </div>
        <div>
          <dt>Group key</dt>
          <dd>
            <Copy value={a.groupKey} display={shortHex(a.groupKey, 10, 8)} label="group key" />
          </dd>
        </div>
        <div>
          <dt>Credential hash</dt>
          <dd>
            <Copy value={a.hash} display={shortHex(a.hash)} label="credential hash" />
          </dd>
        </div>
        <div>
          <dt>Reward address</dt>
          <dd>
            <Copy value={a.rewardAddress} display={`${a.rewardAddress.slice(0, 16)}…${a.rewardAddress.slice(-8)}`} label="reward address" />
          </dd>
        </div>
      </dl>
    </div>
  );
}
