// A Verdict world on a practice ledger instead of the TxEmulator: the same
// keys, the same deploy through `runDeploy`, the same helpers
// (emulator.testkit's `wrap`, scenario.testkit), so a test can run a flow on
// both and compare. Test-only (excluded from the library build).

import { ready } from "@cardano-sdk/crypto";
import { TxBuilder } from "@meshsdk/core";
import type { TxEmulator } from "@meshsdk/tx-emulator";

import { type DeployConfig, runDeploy } from "./deploy.js";
import { DEVNET_BOUNDS, makeKey, TEST_CONFIG, type World, wrap } from "./emulator.testkit.js";
import type { VerdictContext } from "./parts.js";
import { PracticeLedger, type PracticeSnapshot, PRACTICE_SNAPSHOT_VERSION } from "./practice.js";
import { testUsdScript, TUSD_NAME } from "./scripts.js";

/** A snapshot of nothing: an empty preprod ledger whose clock starts at `time` (ms). */
export function emptySnapshot(time: number): PracticeSnapshot {
  return {
    version: PRACTICE_SNAPSHOT_VERSION,
    network: "preprod",
    source: "an empty ledger",
    tip: { slot: 0, time, block: 0, hash: "00".repeat(32) },
    protocol: null,
    accounts: [],
    utxos: [],
    supply: {},
    txs: {},
    mints: {},
  };
}

/**
 * The TxEmulator surface the shared helpers use (`time`, `advanceTo`, `fund`,
 * `utxos`, `fork`), answered by a practice ledger. Everything else is the
 * ledger's own.
 */
export function emulatorView(ledger: PracticeLedger): TxEmulator {
  const extra: Record<string, unknown> = {
    advanceTo: ({ time }: { time: number }) => ledger.jumpTo(time),
    fund: (address: string, { lovelace }: { lovelace: bigint }) => ledger.fund(address, lovelace),
    fork: () => emulatorView(ledger.fork()),
    ledger,
  };
  return new Proxy(ledger, {
    get: (target, key) => {
      if (key === "time") return target.now();
      if (typeof key === "string" && key in extra) return extra[key];
      const v: unknown = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as unknown as TxEmulator;
}

export type PracticeWorld = World & { ledger: PracticeLedger };

/** The practice ledger behind a world made by `practiceWorld` (or one of its forks). */
export const ledgerOf = (w: World): PracticeLedger => (w.em as unknown as { ledger: PracticeLedger }).ledger;

/**
 * `setupWorld` on a practice ledger: an empty preprod ledger, Verdict
 * deployed by `runDeploy` with the same test configuration (or with some of
 * its terms changed), funded keys.
 */
export async function practiceWorld(start = Date.UTC(2026, 11, 10, 12), config: Partial<ReturnType<typeof TEST_CONFIG>> = {}): Promise<World> {
  await ready();
  const ledger = await PracticeLedger.open(emptySnapshot(start));
  const em = emulatorView(ledger);
  const builder = new TxBuilder({ network: "preprod", provider: ledger, evaluator: ledger });
  const deployer = makeKey();
  const admins = [makeKey(), makeKey(), makeKey()];
  const guardians = [makeKey(), makeKey(), makeKey()];
  const committee = [makeKey(), makeKey(), makeKey()];
  const feeKey = makeKey();
  const resolver = makeKey();
  const creator = makeKey();
  const traders = [makeKey(), makeKey(), makeKey()];
  for (const k of [deployer, creator, resolver, ...traders, guardians[0]!, committee[0]!]) {
    ledger.fund(k.address, 2_000_000_000n);
    ledger.fund(k.address, 500_000_000n);
  }
  const allKeys = [deployer, ...admins, ...guardians, ...committee, feeKey, resolver, creator, ...traders];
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
    initialConfig: { ...TEST_CONFIG(feeKey.pkh, { policy: testUsdScript(tusdMax).hash, name: TUSD_NAME }), ...config },
    refsTo: "vault",
    initialTusd: 0n,
  };
  const signers = allKeys.map((k) => k.signer);
  const { record, scripts, refs } = await runDeploy(
    {
      fetcher: ledger,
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
      now: async () => ledger.now(),
    },
    cfg,
    null,
  );
  const ctx: VerdictContext = { scripts, clock: builder, refs };
  return wrap({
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
    tusd: { policy: scripts.testUsd.hash, name: TUSD_NAME },
  });
}
