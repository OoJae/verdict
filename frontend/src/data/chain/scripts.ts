// The deployment's scripts as the SDK's `VerdictScripts`.
//
// `scriptsFromRecord` rebuilds every script from the bundled blueprint and the
// record's parameters. That needs blueprint/plutus.json at build time, and the
// blueprint must still compile to the scripts that were deployed. When either
// fails, the app falls back to what the record states (hashes, addresses,
// units) and runs every script from its reference UTxO on chain: readers need
// only addresses and hashes, and the holder actions only the pool and tUSD
// reference scripts (plus order, for fills and cancels).
//
// The order venue is optional: records written before it have no `order`
// entry, and the venue counts as not deployed until the record names it.

import {
  type DeploymentRecord,
  multisigScript,
  scriptsFromRecord,
  type VerdictScripts,
} from "verdict-off-chain";

export type ScriptsSource = "blueprint" | "record";

export interface ResolvedScripts {
  scripts: VerdictScripts;
  source: ScriptsSource;
  /** Why the record was used instead of the blueprint, for diagnostics. */
  note: string | null;
}

const CHECKED = ["outcome", "pool", "sm", "testUsd"] as const;

export function scriptsFor(rec: DeploymentRecord): ResolvedScripts {
  let note: string;
  try {
    const s = scriptsFromRecord(rec);
    const differ = CHECKED.filter((k) => rec.hashes[k] !== undefined && s[k].hash !== rec.hashes[k]);
    if (differ.length === 0) return { scripts: venueAsRecorded(s, rec), source: "blueprint", note: null };
    note = `The bundled blueprint does not compile to the deployed ${differ.join(", ")} script(s).`;
  } catch (e) {
    note = e instanceof Error ? e.message : String(e);
  }
  return { scripts: recordScripts(rec), source: "record", note };
}

/** Script code is not known in this form: every script runs from its reference UTxO. */
const NO_CODE = { code: "", version: "V3" as const };

/** The order venue as the record states it, or undefined when the record has none (not deployed). */
export function recordOrder(rec: DeploymentRecord): VerdictScripts["order"] | undefined {
  const hash = rec.hashes.order;
  const address = rec.addresses.order;
  if (!hash || !address) return undefined;
  return { script: NO_CODE, hash, address, nonce: (rec.params.orderNonce ?? "00").toLowerCase() };
}

/**
 * `scriptsFromRecord` always instantiates order(nonce), deployed or not. The
 * venue exists only once the record names it, so `order` is dropped until
 * then, and the record's hash and address win if the blueprint disagrees
 * (the script then runs from its reference UTxO).
 */
function venueAsRecorded(s: VerdictScripts, rec: DeploymentRecord): VerdictScripts {
  const recorded = recordOrder(rec);
  if (!recorded) {
    const { order: _dropped, ...rest } = s;
    return rest as unknown as VerdictScripts;
  }
  if (s.order.hash === recorded.hash && s.order.address === recorded.address) return s;
  return { ...s, order: recorded };
}

/** Whether these scripts include the order venue (see `venueAsRecorded`). */
export function hasVenue(s: VerdictScripts): boolean {
  const o = (s as Partial<VerdictScripts>).order;
  return !!o && !!o.hash && !!o.address;
}

/** `VerdictScripts` from the record alone (no script code). */
export function recordScripts(rec: DeploymentRecord): VerdictScripts {
  const h = rec.hashes;
  const a = rec.addresses;
  const r = rec.rewardAddresses ?? {};
  const p = rec.params;
  const nft = (unit: string | undefined, hash: string | undefined) => unit ?? (hash ? hash + "73657474696e6773" : "");
  const native = (m: DeploymentRecord["params"]["admin"], hash: string | undefined, reward: string | undefined) => {
    let script: ReturnType<typeof multisigScript> | undefined;
    try {
      script = multisigScript(m);
    } catch {
      script = undefined; // only governance actions use it
    }
    return { script, hash: hash ?? "", rewardAddress: reward ?? "" };
  };
  const scripts = {
    params: {
      networkId: rec.networkId,
      admin: p.admin,
      guardian: p.guardian,
      scSeed: p.scSeed,
      scApplyDelay: p.scApplyDelay,
      committeeNonce: p.committeeNonce,
      smSeed: p.smSeed,
      smApplyDelay: p.smApplyDelay,
      bounds: p.bounds,
      tusdMaxPerTx: BigInt(p.tusdMaxPerTx),
    },
    aNs: native(p.admin, h.aNs, r.aNs),
    gNs: native(p.guardian, h.gNs, r.gNs),
    sc: { script: NO_CODE, hash: h.sc ?? "", address: a.sc ?? "", nftUnit: nft(rec.settingsNfts.sc, h.sc) },
    committee: { script: NO_CODE, hash: h.committee ?? "", rewardAddress: r.committee ?? "" },
    sm: { script: NO_CODE, hash: h.sm!, address: a.sm!, nftUnit: rec.settingsNfts.sm },
    outcome: { script: NO_CODE, hash: h.outcome!, address: a.outcome! },
    pool: { script: NO_CODE, hash: h.pool!, address: a.pool!, rewardAddress: r.pool ?? "" },
    testUsd: { script: NO_CODE, hash: h.testUsd!, unit: rec.tusdUnit },
    referenceVault: { script: NO_CODE, hash: h.referenceVault ?? "", address: a.referenceVault ?? "" },
    // The L1 venue, once the record names it (records before the venue have none).
    ...(recordOrder(rec) ? { order: recordOrder(rec) } : {}),
  };
  // `sc.params` (the library Settings parameters) is only used to launch S_C.
  return scripts as unknown as VerdictScripts;
}
