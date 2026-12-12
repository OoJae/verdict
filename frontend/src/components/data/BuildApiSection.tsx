// The Protocol page's note on the build API (spec §11, docs/api.md): a wallet,
// bot or agent sends an intent and gets back an unsigned transaction, which
// it checks with the SDK before signing.

import { MAX_BODY_BYTES, BUILDS_PER_IP_PER_MINUTE } from "../../api/build";
import { sourceUrl } from "../../data/attacks";

export function BuildApiSection() {
  return (
    <div className="card">
      <h2>Build for me: the transaction API</h2>
      <p className="small">
        A wallet, bot or agent that cannot build Verdict transactions itself can send an intent (buy, sell, mint, burn,
        redeem, place or cancel an order) and get back an unsigned transaction. The server holds no key and never sees a
        signature: the caller checks the answer with the SDK's <code>checkIntent</code>, which refuses a transaction that
        does more than the intent, then signs and submits it itself.
      </p>
      <dl className="kv">
        <div>
          <dt>Endpoint</dt>
          <dd className="mono">POST /api/build</dd>
        </div>
        <div>
          <dt>Limits</dt>
          <dd className="small">
            {MAX_BODY_BYTES} bytes a request; {BUILDS_PER_IP_PER_MINUTE} builds a minute per caller on each server
            instance; the transaction expires 10 minutes after the chain's tip
          </dd>
        </div>
      </dl>
      <p className="muted small">
        Not audited; preprod only. <a href={sourceUrl("docs/api.md")}>The API reference</a> lists every field, the answer
        and the checks, and every attack <code>checkIntent</code> refuses is a test in the attack report.
      </p>
    </div>
  );
}
