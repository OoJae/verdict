// The deploy plan as idempotent named steps. Every step begins by
// checking the chain and skips itself when its effect is already there, so a
// failed or interrupted deploy is resumed by running it again with the record
// it wrote so far.
//
//   seeds      two one-shot seed outputs (S_C, S_M), fixed before any hash
//   refs       one reference script per transaction (outcome, pool, S_M, committee,
//              test_usd, order). A record written before the venue lacks the order
//              ref, so resuming it publishes only that one.
//   register   stake credentials of A_ns, G_ns, committee and pool
//   launch-sc  S_C holding the committee WalletConfig (A_ns auth)
//   launch-sm  S_M holding the initial MarketConfig (committee auth)
//   faucet     initial tUSD
//
// Browser-safe: the caller supplies the I/O (fetcher, builder, signing,
// submission, waiting). Writing deployments/<network>.json lives in
// ../deploy-node.ts.

import {
  type BuiltTx,
  guard,
  type IFetcher,
  type Payer,
  type TxBuilder,
  type UTxO,
} from "@meshsdk/core";

import {
  type Action,
  compose,
  faucetParts,
  launchScParts,
  launchSmParts,
  publishRefParts,
  registerCredentialsParts,
  type ScriptRefs,
  seedOutputsParts,
  type VerdictContext,
} from "./parts.js";
import { readCommittee, readConfig } from "./readers.js";
import {
  DEFAULT_ORDER_NONCE,
  type Multisig,
  type VerdictParams,
  type VerdictScripts,
  verdictScripts,
} from "./scripts.js";
import type { ConfigBounds, MarketConfig, OutRef, WalletConfig } from "./types.js";

export type DeployConfig = {
  network: string;
  networkId: 0 | 1;
  admin: Multisig;
  guardian: Multisig;
  /** Keys that sign as A_ns and G_ns during deploy (at least each threshold). */
  adminSigners: string[];
  guardianSigners: string[];
  committee: WalletConfig;
  /** Committee members that sign the S_M launch (at least its threshold). */
  committeeSigners: string[];
  committeeNonce: string;
  scApplyDelay: number;
  smApplyDelay: number;
  bounds: ConfigBounds;
  tusdMaxPerTx: bigint;
  /** The initial MarketConfig; its guardian is replaced by `Script(G_ns)`. */
  initialConfig: Omit<MarketConfig, "guardian">;
  /** Where reference scripts go: a key-locked address, or "vault" (reference_vault, permanent). */
  refsTo: string | "vault";
  /** tUSD to mint to the deployer at the end; 0 to skip. */
  initialTusd: bigint;
  /** order (L1 venue) nonce, hex bytes; default "00". A resumed record keeps its own. */
  orderNonce?: string;
};

/** What a deploy writes to deployments/<network>.json. */
export type DeploymentRecord = {
  network: string;
  networkId: 0 | 1;
  params: {
    admin: Multisig;
    guardian: Multisig;
    scSeed: OutRef;
    smSeed: OutRef;
    scApplyDelay: number;
    smApplyDelay: number;
    committeeNonce: string;
    bounds: ConfigBounds;
    tusdMaxPerTx: string;
    /** Absent in records written before the venue: they use DEFAULT_ORDER_NONCE. */
    orderNonce?: string;
  };
  /** Every script hash by name; `order` is absent in records written before the venue. */
  hashes: Record<string, string>;
  addresses: Record<string, string>;
  rewardAddresses: Record<string, string>;
  policyIds: { outcome: string; pool: string; testUsd: string; sc: string; sm: string };
  settingsNfts: { sc: string; sm: string };
  tusdUnit: string;
  /** Reference scripts by name; `order` is absent in records written before the venue. */
  refs: Partial<Record<keyof ScriptRefs, OutRef>>;
  txs: Record<string, string | string[]>;
};

export type DeployIO = {
  fetcher: IFetcher;
  builder: TxBuilder;
  payer: Payer;
  /** The deployer's change address (seeds and tUSD go here). */
  changeAddress: string;
  /** Sign with the payer and every role key the transaction needs. */
  sign: (built: BuiltTx) => Promise<void>;
  /** Submit and return once the transaction is visible to `fetcher`. */
  submitAndWait: (built: BuiltTx) => Promise<string>;
  /** The chain tip's time (ms). */
  now: () => Promise<number>;
  log?: (msg: string) => void;
};

const REF_NAMES: (keyof ScriptRefs)[] = ["outcome", "pool", "sm", "committee", "testUsd", "order"];

/** Scripts and deployment record fields from deploy parameters. */
export function paramsOf(cfg: DeployConfig, scSeed: OutRef, smSeed: OutRef, orderNonce?: string): VerdictParams {
  return {
    networkId: cfg.networkId,
    admin: cfg.admin,
    guardian: cfg.guardian,
    scSeed,
    scApplyDelay: cfg.scApplyDelay,
    committeeNonce: cfg.committeeNonce,
    smSeed,
    smApplyDelay: cfg.smApplyDelay,
    bounds: cfg.bounds,
    tusdMaxPerTx: cfg.tusdMaxPerTx,
    orderNonce: orderNonce ?? cfg.orderNonce ?? DEFAULT_ORDER_NONCE,
  };
}

/**
 * Rebuild the scripts a deployment record describes. A record written before
 * the venue has no order nonce and gets DEFAULT_ORDER_NONCE; every other hash
 * is unchanged (order depends on nothing).
 */
export function scriptsFromRecord(rec: DeploymentRecord): VerdictScripts {
  return verdictScripts({
    networkId: rec.networkId,
    admin: rec.params.admin,
    guardian: rec.params.guardian,
    scSeed: rec.params.scSeed,
    smSeed: rec.params.smSeed,
    scApplyDelay: rec.params.scApplyDelay,
    smApplyDelay: rec.params.smApplyDelay,
    committeeNonce: rec.params.committeeNonce,
    bounds: rec.params.bounds,
    tusdMaxPerTx: BigInt(rec.params.tusdMaxPerTx),
    orderNonce: rec.params.orderNonce ?? DEFAULT_ORDER_NONCE,
  });
}

/**
 * The reference-script UTxOs a record names, read back from the chain. The
 * reads run together: each takes a few requests, and one after another they
 * held up the browser's opening transaction for many seconds.
 */
export async function refsFromRecord(fetcher: IFetcher, rec: DeploymentRecord): Promise<ScriptRefs> {
  const found = await Promise.all(
    REF_NAMES.map(async (name) => {
      const r = rec.refs[name];
      if (!r) return null;
      const [u] = await fetcher.fetchUTxOs(r.txHash, r.outputIndex);
      return u?.output.scriptRef ? ([name, u] as const) : null;
    }),
  );
  const refs: ScriptRefs = {};
  for (const f of found) if (f) refs[f[0]] = f[1];
  return refs;
}

function recordOf(cfg: DeployConfig, s: VerdictScripts, prev?: DeploymentRecord): DeploymentRecord {
  const p = s.params;
  return {
    network: cfg.network,
    networkId: cfg.networkId,
    params: {
      admin: p.admin,
      guardian: p.guardian,
      scSeed: p.scSeed,
      smSeed: p.smSeed,
      scApplyDelay: p.scApplyDelay,
      smApplyDelay: p.smApplyDelay,
      committeeNonce: p.committeeNonce,
      bounds: p.bounds,
      tusdMaxPerTx: p.tusdMaxPerTx.toString(),
      orderNonce: s.order.nonce,
    },
    hashes: {
      aNs: s.aNs.hash,
      gNs: s.gNs.hash,
      sc: s.sc.hash,
      committee: s.committee.hash,
      sm: s.sm.hash,
      outcome: s.outcome.hash,
      pool: s.pool.hash,
      testUsd: s.testUsd.hash,
      referenceVault: s.referenceVault.hash,
      order: s.order.hash,
    },
    addresses: {
      sc: s.sc.address,
      sm: s.sm.address,
      outcome: s.outcome.address,
      pool: s.pool.address,
      referenceVault: s.referenceVault.address,
      order: s.order.address,
    },
    rewardAddresses: {
      aNs: s.aNs.rewardAddress,
      gNs: s.gNs.rewardAddress,
      committee: s.committee.rewardAddress,
      pool: s.pool.rewardAddress,
    },
    policyIds: {
      outcome: s.outcome.hash,
      pool: s.pool.hash,
      testUsd: s.testUsd.hash,
      sc: s.sc.hash,
      sm: s.sm.hash,
    },
    settingsNfts: { sc: s.sc.nftUnit, sm: s.sm.nftUnit },
    tusdUnit: s.testUsd.unit,
    refs: prev?.refs ?? {},
    txs: prev?.txs ?? {},
  };
}

/**
 * Whether a stake credential's reward address is registered: "unknown" when
 * the provider did not answer the question (a rate limit, a server error, a
 * timeout, no connection), so a caller can wait instead of reading silence
 * as "not registered".
 */
export async function registration(fetcher: IFetcher, rewardAddress: string): Promise<"registered" | "unregistered" | "unknown"> {
  // A Blockfrost-compatible account says whether it is registered with
  // `active` (or `active_epoch`). Yaci Store answers 200 for any credential
  // with neither field, which Mesh's YaciProvider reads as active, so the raw
  // answer is read before asking Mesh; without either field the credential
  // counts as unregistered.
  try {
    const raw = (await fetcher.get(`accounts/${rewardAddress}`)) as Record<string, unknown> | null;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      if (typeof raw.active === "boolean") return raw.active ? "registered" : "unregistered";
      if ("active_epoch" in raw) return raw.active_epoch !== null && raw.active_epoch !== undefined ? "registered" : "unregistered";
      if ("stake_address" in raw) return "unregistered";
    }
  } catch {
    // not a Blockfrost-compatible account endpoint, or no answer; ask the fetcher below
  }
  try {
    return (await fetcher.fetchAccountInfo(rewardAddress)).active === true ? "registered" : "unregistered";
  } catch (e) {
    // A credential the chain has never seen is a 404 (Blockfrost) or an empty
    // answer Mesh cannot read (Koios): not registered. Anything else is silence.
    return unanswered(e) ? "unknown" : "unregistered";
  }
}

/** Whether a failed read says the provider did not answer: an HTTP status other than 404, or a network error code. */
export function unanswered(e: unknown): boolean {
  let x: unknown = e;
  if (typeof e === "string") {
    try {
      x = JSON.parse(e);
    } catch {
      return false;
    }
  }
  const o = (x ?? {}) as { status?: unknown; code?: unknown; response?: { status?: unknown } };
  const status = typeof o.status === "number" ? o.status : typeof o.response?.status === "number" ? o.response.status : undefined;
  if (status !== undefined) return status !== 404;
  return typeof o.code === "string" && o.code !== "";
}

/** Whether a stake credential's reward address is registered, as far as the provider can tell (silence reads as no). */
export async function registered(fetcher: IFetcher, rewardAddress: string): Promise<boolean> {
  return (await registration(fetcher, rewardAddress)) === "registered";
}

/** Whether the stake credential of `rewardAddress` is registered (false when the provider cannot say). */
export async function isRegistered(fetcher: IFetcher, rewardAddress: string): Promise<boolean> {
  return registered(fetcher, rewardAddress);
}

async function onChain(fetcher: IFetcher, txHash: string): Promise<boolean> {
  try {
    return (await fetcher.fetchUTxOs(txHash)).length > 0;
  } catch {
    return false;
  }
}

async function unspent(fetcher: IFetcher, ref: OutRef): Promise<UTxO | undefined> {
  try {
    const [u] = await fetcher.fetchUTxOs(ref.txHash, ref.outputIndex);
    return u;
  } catch {
    return undefined;
  }
}

/**
 * A just-confirmed output, read back. An indexer can confirm a transaction
 * before it serves the transaction's outputs, so a miss is retried for up to
 * about a minute.
 */
async function readBack(fetcher: IFetcher, ref: OutRef, tries = 20, waitMs = 3_000): Promise<UTxO | undefined> {
  for (let i = 0; i < tries; i++) {
    const u = await unspent(fetcher, ref);
    if (u) return u;
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return undefined;
}

const sameRef = (u: { txHash: string; outputIndex: number }, r: OutRef) =>
  u.txHash === r.txHash && u.outputIndex === r.outputIndex;

/**
 * Run (or resume) the deploy. `onRecord` is called after every step with the
 * record so far, so the caller can persist it before the next transaction.
 */
export async function runDeploy(
  io: DeployIO,
  cfg: DeployConfig,
  prev: DeploymentRecord | null,
  onRecord: (rec: DeploymentRecord) => Promise<void> | void = () => {},
): Promise<{ record: DeploymentRecord; scripts: VerdictScripts; refs: ScriptRefs }> {
  const log = io.log ?? (() => {});
  const txs: Record<string, string | string[]> = { ...(prev?.txs ?? {}) };
  let seeds: { sc: OutRef; sm: OutRef } | null = prev
    ? { sc: prev.params.scSeed, sm: prev.params.smSeed }
    : null;

  // Seeds and reference scripts are never selected as inputs by later steps.
  const reserved: OutRef[] = [];
  const canSelect = (u: { txHash: string; outputIndex: number; script?: unknown }) =>
    u.script === undefined && !reserved.some((r) => sameRef(u, r));

  const send = async (step: string, action: Action | Action[]) => {
    const built = await io.builder.build(compose(...[action].flat()), { payer: io.payer, canSelect });
    await io.sign(built);
    const txHash = await io.submitAndWait(built);
    log(`${step}: ${txHash}`);
    return { built, txHash };
  };

  // seeds
  if (seeds === null) {
    const { built, txHash } = await send("seeds", seedOutputsParts(io.changeAddress, 2));
    const ix = (label: string) => built.outputs.findIndex((o) => o.label === label);
    seeds = { sc: { txHash, outputIndex: ix("seed0") }, sm: { txHash, outputIndex: ix("seed1") } };
    txs.seeds = txHash;
  }
  reserved.push(seeds.sc, seeds.sm);

  const scripts = verdictScripts(paramsOf(cfg, seeds.sc, seeds.sm, prev?.params.orderNonce));
  if (prev && prev.hashes.pool !== undefined && prev.hashes.pool !== scripts.pool.hash) {
    throw new Error("The deployment record does not match these parameters (pool hash differs)");
  }
  if (prev && prev.hashes.order !== undefined && prev.hashes.order !== scripts.order.hash) {
    throw new Error("The deployment record does not match these parameters (order hash differs)");
  }
  const ctx: VerdictContext = { scripts, clock: io.builder };
  let record = recordOf(cfg, scripts, prev ?? undefined);
  record.txs = txs;
  await onRecord(record);

  // refs
  const refsTo = cfg.refsTo === "vault" ? scripts.referenceVault.address : cfg.refsTo;
  const refs: ScriptRefs = {};
  for (const name of REF_NAMES) {
    const known = record.refs[name];
    const u = known ? await unspent(io.fetcher, known) : undefined;
    // A vault deploy also moves reference scripts held elsewhere into the
    // vault, so that no key can take them away; the old ones stay unspent.
    if (u?.output.scriptRef && (cfg.refsTo !== "vault" || u.output.address === refsTo)) {
      refs[name] = u;
      continue;
    }
    const { built, txHash } = await send(`refs:${name}`, publishRefParts(ctx, name, refsTo));
    const outputIndex = built.outputs.findIndex((o) => o.label === `ref:${name}`);
    record.refs[name] = { txHash, outputIndex };
    txs[`refs:${name}`] = txHash;
    // Persist before reading back: the transaction is on chain even if reading it back fails.
    await onRecord(record);
    const fresh = await readBack(io.fetcher, { txHash, outputIndex });
    if (fresh) refs[name] = fresh;
  }
  ctx.refs = refs;

  // register. Not every indexer can tell a registered credential from an
  // unregistered one (Yaci Store cannot), so the step also trusts its own
  // recorded transaction once it is on chain: the pool and committee
  // credentials can never be deregistered, and A_ns/G_ns only with their keys.
  const recorded = typeof txs.register === "string" && (await onChain(io.fetcher, txs.register));
  const need = recorded
    ? { aNs: false, gNs: false, committee: false, pool: false }
    : {
        aNs: !(await registered(io.fetcher, scripts.aNs.rewardAddress)),
        gNs: !(await registered(io.fetcher, scripts.gNs.rewardAddress)),
        committee: !(await registered(io.fetcher, scripts.committee.rewardAddress)),
        pool: !(await registered(io.fetcher, scripts.pool.rewardAddress)),
      };
  if (need.aNs || need.gNs || need.committee || need.pool) {
    // Native-script certificates need the scripts' signatures; listing the
    // signers as required keys lets the fee count their witnesses.
    const signers = [
      ...(need.aNs ? cfg.adminSigners : []),
      ...(need.gNs ? cfg.guardianSigners : []),
    ];
    const { txHash } = await send("register", [
      registerCredentialsParts(ctx, need),
      { parts: [...new Set(signers)].map((keyHash) => guard.pubKey({ keyHash })), window: {} },
    ]);
    txs.register = txHash;
    await onRecord(record);
  }

  // launch-sc
  let sc = await readCommittee(io.fetcher, scripts);
  if (sc === null) {
    const seed = await unspent(io.fetcher, seeds.sc);
    if (!seed) throw new Error("The S_C seed is spent but S_C is not on chain: redeploy with new seeds");
    const { txHash } = await send(
      "launch-sc",
      launchScParts(ctx, { seed, wallet: cfg.committee, adminSigners: cfg.adminSigners }),
    );
    txs["launch-sc"] = txHash;
    sc = await readCommittee(io.fetcher, scripts);
    if (sc === null) throw new Error("S_C is not visible after its launch");
    await onRecord(record);
  }

  // launch-sm
  if ((await readConfig(io.fetcher, scripts)) === null) {
    const seed = await unspent(io.fetcher, seeds.sm);
    if (!seed) throw new Error("The S_M seed is spent but S_M is not on chain: redeploy with new seeds");
    const config: MarketConfig = {
      ...cfg.initialConfig,
      guardian: { kind: "script", hash: scripts.gNs.hash },
    };
    const { txHash } = await send(
      "launch-sm",
      launchSmParts(ctx, { seed, config, scUtxo: sc.utxo, signers: cfg.committeeSigners }),
    );
    txs["launch-sm"] = txHash;
    await onRecord(record);
  }

  // faucet
  if (cfg.initialTusd > 0n && txs.faucet === undefined) {
    const { txHash } = await send("faucet", faucetParts(ctx, { amount: cfg.initialTusd }));
    txs.faucet = txHash;
  }

  record = { ...record, txs };
  await onRecord(record);
  return { record, scripts, refs };
}
