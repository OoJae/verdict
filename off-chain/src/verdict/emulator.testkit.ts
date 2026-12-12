// Shared TxEmulator setup for the Verdict end-to-end tests: keys, a full
// deploy through `runDeploy`, and helpers to build, sign, submit and assert
// rejections. Test-only (excluded from the library build).

import { randomBytes } from "node:crypto";

import { ready } from "@cardano-sdk/crypto";
import {
  type BuiltTx,
  keySigner,
  pubKeyAddress,
  serializeAddressObj,
  TxBuildError,
  TxBuilder,
  type TxPart,
  type TxHashSigner,
} from "@meshsdk/core";
import { Ed25519PrivateKey } from "@meshsdk/core-cst";
import { TxEmulator } from "@meshsdk/tx-emulator";

import { type Action, compose, type ScriptRefs, type VerdictContext } from "./parts.js";
import { type DeployConfig, type DeploymentRecord, runDeploy } from "./deploy.js";
import { readCommittee, readConfig } from "./readers.js";
import { testUsdScript, TUSD_NAME, type VerdictScripts } from "./scripts.js";
import type { MarketConfig } from "./types.js";
import { type Failure, recordRejection } from "./attacks.testkit.js";

export type Key = { sk: string; pkh: string; address: string; signer: TxHashSigner };

export function makeKey(): Key {
  const sk = randomBytes(32).toString("hex");
  const pkh = Ed25519PrivateKey.fromNormalHex(sk as never).toPublic().hash().hex();
  return {
    sk,
    pkh,
    address: serializeAddressObj(pubKeyAddress(pkh), 0),
    signer: keySigner("5820" + sk),
  };
}

export type World = {
  em: TxEmulator;
  builder: TxBuilder;
  scripts: VerdictScripts;
  refs: ScriptRefs;
  ctx: VerdictContext;
  record: DeploymentRecord;
  deployer: Key;
  admins: Key[];
  guardians: Key[];
  committee: Key[];
  feeKey: Key;
  resolver: Key;
  creator: Key;
  traders: Key[];
  allKeys: Key[];
  tusd: { policy: string; name: string };
  now(): number;
  advance(ms: number): void;
  advanceTo(time: number): void;
  /** Build, sign with `signers` (starting with the payer) and submit. Throws on rejection. */
  send(payer: Key, actions: Action | Action[] | TxPart[], signers?: Key[]): Promise<BuiltTx>;
  /** Build only (so a test can inspect the transaction). */
  build(payer: Key, actions: Action | Action[] | TxPart[]): Promise<BuiltTx>;
  /**
   * Expect the build to fail script evaluation; returns the failures. Each
   * rejection is recorded for the attack report, with `note` describing the
   * attack when one test asserts several.
   */
  reject(payer: Key, actions: Action | Action[] | TxPart[], note?: string): Promise<Failure[]>;
  config(): Promise<{ utxo: import("@meshsdk/core").UTxO; datum: import("./types.js").MarketSettingsDatum }>;
  sc(): Promise<import("@meshsdk/core").UTxO>;
  fork(): Promise<World>;
};

export const DEVNET_BOUNDS = { floorChallenge: 10_000, floorClaim: 30_000, floorWindow: 10_000 };

function partsOf(actions: Action | Action[] | TxPart[]): TxPart[] {
  if (Array.isArray(actions) && actions.length > 0 && "kind" in (actions[0] as object)) {
    return actions as TxPart[];
  }
  return compose(...([actions].flat() as Action[]));
}

export function wrap(base: Omit<World, "now" | "advance" | "advanceTo" | "send" | "build" | "reject" | "config" | "sc" | "fork">): World {
  const w = base as World;
  const signersFor = (payer: Key, extra: Key[] = []) =>
    [payer, ...extra, ...w.allKeys].map((k) => k.signer);
  w.now = () => w.em.time;
  w.advance = (ms) => {
    w.em.advanceTo({ time: w.em.time + ms });
  };
  w.advanceTo = (time) => {
    if (time > w.em.time) w.em.advanceTo({ time });
  };
  w.build = (payer, actions) => w.builder.build(partsOf(actions), { payer: payer.address });
  w.send = async (payer, actions, signers) => {
    const built = await w.build(payer, actions);
    await built.sign({ signers: signersFor(payer, signers) });
    await built.submit();
    return built;
  };
  w.reject = async (payer, actions, note) => {
    try {
      await w.build(payer, actions);
    } catch (e) {
      if (TxBuildError.is(e, "EVALUATION_FAILED")) {
        const failures = e.details.failures.map((f) => ({
          tag: f.tag,
          index: f.index,
          label: f.label,
          part: f.part,
          logs: f.logs,
        }));
        recordRejection(failures, note);
        return failures;
      }
      throw e;
    }
    throw new Error("Expected script evaluation to fail, but the transaction built");
  };
  w.config = async () => {
    const c = await readConfig(w.em, w.scripts);
    if (!c) throw new Error("S_M missing");
    return c;
  };
  w.sc = async () => {
    const c = await readCommittee(w.em, w.scripts);
    if (!c) throw new Error("S_C missing");
    return c.utxo;
  };
  w.fork = async () => {
    const em = w.em.fork();
    const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
    return wrap({ ...base, em, builder, ctx: { ...w.ctx, clock: builder } });
  };
  return w;
}

export const TEST_CONFIG = (feeAddress: string, tusd: { policy: string; name: string }): Omit<MarketConfig, "guardian"> => ({
  paused: false,
  feeAddress: { payment: { kind: "key", hash: feeAddress }, stake: null },
  allowedCollateral: [tusd],
  minUnit: 1_000_000n,
  creationFeeLovelace: 2_000_000n,
  mintFeeBps: 50,
  creatorShareBps: 3000,
  challengeWindow: 60_000,
  minTradingWindow: 10_000,
  minResolutionWindow: 10_000,
  minClaimWindow: 30_000,
});

/** A fresh ledger with Verdict deployed by `runDeploy` and funded traders. */
export async function setupWorld(opts: { refs?: boolean } = {}): Promise<World> {
  await ready();
  const em = await TxEmulator.create({ validator: "scalus", network: "preprod" });
  const builder = new TxBuilder({ network: "preprod", provider: em, evaluator: em });
  const deployer = makeKey();
  const admins = [makeKey(), makeKey(), makeKey()];
  const guardians = [makeKey(), makeKey(), makeKey()];
  const committee = [makeKey(), makeKey(), makeKey()];
  const feeKey = makeKey();
  const resolver = makeKey();
  const creator = makeKey();
  // Three traders: the venue cases need a market maker and two takers.
  const traders = [makeKey(), makeKey(), makeKey()];
  for (const k of [deployer, creator, resolver, ...traders, guardians[0]!, committee[0]!]) {
    em.fund(k.address, { lovelace: 2_000_000_000n });
    em.fund(k.address, { lovelace: 500_000_000n });
  }
  const allKeys = [deployer, ...admins, ...guardians, ...committee, feeKey, resolver, creator, ...traders];

  // The tUSD policy only depends on max_per_tx, so the config can name it before any other script exists.
  const tusdMax = 1_000_000_000_000n;
  const cfg: DeployConfig = {
    network: "emulator",
    networkId: 0,
    admin: { keys: admins.map((k) => k.pkh), threshold: 2 },
    guardian: { keys: guardians.map((k) => k.pkh), threshold: 2 },
    adminSigners: admins.slice(0, 2).map((k) => k.pkh),
    guardianSigners: guardians.slice(0, 2).map((k) => k.pkh),
    committee: { members: committee.map((k) => k.pkh), threshold: 2 },
    committeeSigners: committee.slice(0, 2).map((k) => k.pkh),
    committeeNonce: "00",
    scApplyDelay: 20_000,
    smApplyDelay: 20_000,
    bounds: DEVNET_BOUNDS,
    tusdMaxPerTx: tusdMax,
    initialConfig: TEST_CONFIG(feeKey.pkh, { policy: testUsdScript(tusdMax).hash, name: TUSD_NAME }),
    refsTo: opts.refs === false ? deployer.address : "vault",
    initialTusd: 0n,
  };
  const signers = allKeys.map((k) => k.signer);
  const { record, scripts, refs } = await runDeploy(
    {
      fetcher: em,
      builder,
      payer: deployer.address,
      changeAddress: deployer.address,
      sign: async (b) => {
        await b.sign({ signers });
      },
      submitAndWait: async (b) => {
        await b.submit();
        return b.txHash;
      },
      now: async () => em.time,
    },
    cfg,
    null,
  );
  const tusd = { policy: scripts.testUsd.hash, name: TUSD_NAME };
  const ctx: VerdictContext = { scripts, clock: builder, refs: opts.refs === false ? {} : refs };
  const w = wrap({
    em,
    builder,
    scripts,
    refs,
    ctx,
    record,
    deployer,
    admins,
    guardians,
    committee,
    feeKey,
    resolver,
    creator,
    traders,
    allKeys,
    tusd,
  });
  return w;
}
