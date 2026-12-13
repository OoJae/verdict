// Instantiates every Verdict script from the bundled blueprint, in hash order:
//
//   1. A_ns, G_ns      native `atLeast M of sig` scripts (S_C admin, guardian)
//   2. S_C             contracts-library Settings holding the committee WalletConfig
//   3. committee       M-of-N credential reading S_C
//   4. S_M             verdict_settings: bounded MarketConfig Settings, governed by committee
//   5. outcome         market registry, parameterised by S_M
//   6. pool            vault + YES/NO policy + accountant, parameterised by outcome and S_M
//   plus test_usd(max_per_tx), reference_vault and order(nonce), the L1 venue,
//   which depends on nothing (adding it changed no other hash), and
//   resolve_effect, one instance per DAO-resolved market and side, which
//   depends on outcome and a DAO's proposal validator (nothing depends on it),
//   and bls_attestor, one per attestor group, which depends on outcome,
//   dispute, one per (arbiter, bond), which depends on outcome, derived,
//   one per formula, and combo, one per settle window, which both depend on outcome,
//   curve, one per deployment, which depends on outcome and pool, and wrapped_ada,
//   which takes no parameters and depends on nothing.
//
// Pure and browser-safe: no I/O. The blueprint is bundled at build time from
// ../blueprint/plutus.json; without it every function here throws a clear
// error instead of crashing at import.

import {
  applyCborEncoding,
  applyParamsToScript,
  type Data,
  type NativeScript,
  type PlutusScript,
  resolveNativeScriptHash,
  resolveScriptHash,
  serializeNativeScript,
  serializePlutusScript,
  serializeData,
  serializeRewardAddress,
} from "@meshsdk/core";
import {
  paramsToData,
  SETTINGS_TOKEN_NAME,
  type SettingsParams,
  settingsScript,
} from "@contracts-library/meshjs";
import { uplc } from "scalus";

import { bundledBlueprint } from "../blueprint.generated.js";
import { configBoundsToData, credentialToData, outcomeToData, outRefToData } from "./codec.js";
import type { ConfigBounds, Credential, OutRef, Outcome, Resolver } from "./types.js";
import { RESOLVE_EFFECT_V1 } from "./legacy.js";

export const LANGUAGE = "V3" as const;

/** The Settings NFT name both S_C and S_M use ("settings"). */
export { SETTINGS_TOKEN_NAME };

/** tUSD asset name, hex of "tUSD". */
export const TUSD_NAME = "74555344";

type BlueprintValidator = { title: string; compiledCode: string; hash?: string };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/** Compiled code of a blueprint validator by its `<module>.<validator>` prefix. */
export function blueprintCode(name: string): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled. Build the on-chain component (it writes " +
        "../blueprint/plutus.json), then rerun the off-chain build or tests.",
    );
  }
  const v = (bundledBlueprint.validators as BlueprintValidator[]).find(
    (x) => x.title.startsWith(`${name}.`) && x.title.split(".").length === 3,
  );
  if (!v) throw new Error(`Validator "${name}" not found in the bundled blueprint`);
  return v.compiledCode;
}

/** The unparameterised hash the blueprint states for a validator. */
export function blueprintHash(name: string): string | undefined {
  const v = (bundledBlueprint?.validators as BlueprintValidator[] | undefined)?.find((x) =>
    x.title.startsWith(`${name}.`),
  );
  return v?.hash;
}

/** An M-of-N multisig as a native script: `atLeast threshold [sig k for k in keys]`. */
export type Multisig = { keys: string[]; threshold: number };

export function multisigScript(m: Multisig): NativeScript {
  const keys = [...new Set(m.keys.map((k) => k.toLowerCase()))];
  if (m.threshold < 1 || m.threshold > keys.length) {
    throw new Error(`Multisig threshold ${m.threshold} is not within 1..${keys.length}`);
  }
  for (const k of keys) {
    if (!/^[0-9a-f]{56}$/.test(k)) throw new Error(`Not a 28-byte key hash: ${k}`);
  }
  return {
    type: "atLeast",
    required: m.threshold,
    scripts: keys.map((keyHash) => ({ type: "sig" as const, keyHash })),
  };
}

/** Everything that fixes the script hashes of one deployment. */
export type VerdictParams = {
  /** 0 for test networks, 1 for mainnet. */
  networkId: 0 | 1;
  /** A_ns: governs S_C (rotating the committee). */
  admin: Multisig;
  /** G_ns: the guardian snapshotted into every market. */
  guardian: Multisig;
  /** One-shot seed of S_C. */
  scSeed: OutRef;
  /** S_C apply delay (ms). */
  scApplyDelay: number;
  /** Distinguishes committee instances; hex bytes. */
  committeeNonce: string;
  /** One-shot seed of S_M. */
  smSeed: OutRef;
  /** S_M apply delay (ms). */
  smApplyDelay: number;
  /** Floors governance can never go below. */
  bounds: ConfigBounds;
  /** test_usd mint limit per transaction. */
  tusdMaxPerTx: bigint;
  /** Distinguishes order (L1 venue) instances; hex bytes. Default "00". */
  orderNonce?: string;
};

export type ScriptInfo = {
  script: PlutusScript;
  hash: string;
};

export type NativeInfo = {
  script: NativeScript;
  hash: string;
  rewardAddress: string;
};

export type VerdictScripts = {
  params: VerdictParams;
  aNs: NativeInfo;
  gNs: NativeInfo;
  /** S_C: library Settings holding the committee's WalletConfig. */
  sc: ScriptInfo & { params: SettingsParams; address: string; nftUnit: string };
  committee: ScriptInfo & { rewardAddress: string };
  /** S_M: verdict_settings, MarketConfig bounded by `bounds`. */
  sm: ScriptInfo & { address: string; nftUnit: string };
  outcome: ScriptInfo & { address: string };
  pool: ScriptInfo & { address: string; rewardAddress: string };
  testUsd: ScriptInfo & { unit: string };
  referenceVault: ScriptInfo & { address: string };
  /** order(nonce): the L1 venue's limit orders. */
  order: ScriptInfo & { address: string; nonce: string };
};

function plutus(code: string): ScriptInfo {
  const script: PlutusScript = { code, version: LANGUAGE };
  return { script, hash: resolveScriptHash(code, LANGUAGE) };
}

// Plutus Data stores a bytestring longer than 64 bytes as 64-byte CBOR chunks.
// Mesh 2.0.1's applyParamsToScript re-encodes each parameter with
// @harmoniclabs/plutus-data 1.2.6, whose encoder keeps only the leading chunk,
// so a longer parameter is silently cut to 64 bytes and the script hash still
// looks fine. `apply` refuses such parameters; `applyExact` applies them with
// Scalus, which keeps them whole. For parameters of 64 bytes or less the two
// produce the same bytes, so `apply` keeps every existing hash.
const DATA_CHUNK_BYTES = 64;

function hasLongBytes(d: Data): boolean {
  if (typeof d === "string") return d.length > 2 * DATA_CHUNK_BYTES;
  if (Array.isArray(d)) return d.some(hasLongBytes);
  if (d instanceof Map) return [...d].some(([k, v]) => hasLongBytes(k) || hasLongBytes(v));
  if (typeof d === "object" && d !== null && "fields" in d) return d.fields.some(hasLongBytes);
  return false;
}

function apply(name: string, params: Data[]): ScriptInfo {
  if (params.some(hasLongBytes)) {
    throw new Error(`${name}: a parameter holds a bytestring over ${DATA_CHUNK_BYTES} bytes; apply it with applyExact`);
  }
  return plutus(applyParamsToScript(blueprintCode(name), params, "Mesh"));
}

/** Like `apply`, with compiled code from elsewhere than the blueprint (legacy versions). */
function applyCode(name: string, code: string, params: Data[]): ScriptInfo {
  if (params.some(hasLongBytes)) {
    throw new Error(`${name}: a parameter holds a bytestring over ${DATA_CHUNK_BYTES} bytes; apply it with applyExact`);
  }
  return plutus(applyParamsToScript(code, params, "Mesh"));
}

function applyExact(name: string, params: Data[]): ScriptInfo {
  return plutus(uplc.applyParamsToScript(blueprintCode(name), params.map((p) => serializeData(p, "Mesh"))));
}

function nativeInfo(m: Multisig, networkId: 0 | 1): NativeInfo {
  const script = multisigScript(m);
  const hash = resolveNativeScriptHash(script);
  return { script, hash, rewardAddress: serializeRewardAddress(hash, true, networkId) };
}

const scriptAddr = (s: PlutusScript, networkId: number) =>
  serializePlutusScript(s, undefined, networkId).address;

/** Instantiate every script of one deployment. Pure. */
export function verdictScripts(p: VerdictParams): VerdictScripts {
  const net = p.networkId;
  const aNs = nativeInfo(p.admin, net);
  const gNs = nativeInfo(p.guardian, net);

  const scParams: SettingsParams = {
    seedUtxo: p.scSeed,
    proposeAuth: { kind: "script", hash: aNs.hash },
    applyAuth: { kind: "script", hash: aNs.hash },
    applyDelay: p.scApplyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
  const scScript = settingsScript(scParams);
  const sc = {
    script: scScript,
    hash: resolveScriptHash(scScript.code, LANGUAGE),
    params: scParams,
    address: scriptAddr(scScript, net),
    nftUnit: "",
  };
  sc.nftUnit = sc.hash + SETTINGS_TOKEN_NAME;

  const committee = apply("committee.committee", [sc.hash, SETTINGS_TOKEN_NAME, p.committeeNonce]);
  const committeeCred: Credential = { kind: "script", hash: committee.hash };

  // verdict_settings(seed, propose_auth, apply_auth, apply_delay, name, bounds):
  // the library's own parameter encoding plus the bounds.
  const smParams = paramsToData({
    seedUtxo: p.smSeed,
    proposeAuth: committeeCred,
    applyAuth: committeeCred,
    applyDelay: p.smApplyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const sm = apply("verdict_settings.verdict_settings", [...smParams, configBoundsToData(p.bounds)]);

  const outcome = apply("outcome.outcome", [sm.hash, SETTINGS_TOKEN_NAME]);
  const pool = apply("pool.pool", [outcome.hash, sm.hash, SETTINGS_TOKEN_NAME]);
  const testUsd = testUsdScript(p.tusdMaxPerTx);
  const referenceVault = plutus(applyCborEncoding(blueprintCode("reference_vault.reference_vault")));
  const order = orderScript(p.orderNonce ?? DEFAULT_ORDER_NONCE, net);

  return {
    params: p,
    aNs,
    gNs,
    sc,
    committee: { ...committee, rewardAddress: serializeRewardAddress(committee.hash, true, net) },
    sm: { ...sm, address: scriptAddr(sm.script, net), nftUnit: sm.hash + SETTINGS_TOKEN_NAME },
    outcome: { ...outcome, address: scriptAddr(outcome.script, net) },
    pool: {
      ...pool,
      address: scriptAddr(pool.script, net),
      rewardAddress: serializeRewardAddress(pool.hash, true, net),
    },
    testUsd,
    referenceVault: { ...referenceVault, address: scriptAddr(referenceVault.script, net) },
    order,
  };
}

/** The order nonce of a deployment that names none (every record before the venue). */
export const DEFAULT_ORDER_NONCE = "00";

/** order(nonce) alone: it reads no market, pool or Settings state, so it depends on nothing. */
export function orderScript(
  nonce: string = DEFAULT_ORDER_NONCE,
  networkId: 0 | 1 = 0,
): ScriptInfo & { address: string; nonce: string } {
  const n = nonce.toLowerCase();
  if (!/^([0-9a-f]{2})*$/.test(n)) throw new Error(`The order nonce must be hex bytes, got "${nonce}"`);
  const s = apply("order.order", [n]);
  return { ...s, address: scriptAddr(s.script, networkId), nonce: n };
}

/** test_usd(max_per_tx) alone: its policy depends on nothing else, so configs can name it before any other script exists. */
export function testUsdScript(maxPerTx: bigint): ScriptInfo & { unit: string } {
  const s = apply("test_usd.test_usd", [maxPerTx]);
  return { ...s, unit: s.hash + TUSD_NAME };
}

/** The native script's address (for display); native scripts here are credentials only. */
export function nativeScriptAddress(s: NativeScript, networkId: number): string {
  return serializeNativeScript(s, undefined, networkId).address;
}

// Re-exported so callers can encode the credentials the scripts are built from.
export { credentialToData, outRefToData };

/** YES token name: byte 0x01 prepended to the leading 31 bytes of the market id. */
export function yesName(marketId: string): string {
  return "01" + marketId.toLowerCase().slice(0, 62);
}

/** NO token name: byte 0x00 prepended to the leading 31 bytes of the market id. */
export function noName(marketId: string): string {
  return "00" + marketId.toLowerCase().slice(0, 62);
}

/**
 * Which resolve_effect: "current" is the bundled blueprint's; "v1" is the
 * original version (legacy.ts), used only to recognise the markets created with it.
 */
export type EffectVersion = "current" | "v1";

/** Every resolve_effect version a market may have been created with, newest to oldest. */
export const EFFECT_VERSIONS: readonly EffectVersion[] = ["current", "v1"];

/** resolve_effect(proposal_policy, outcome_policy, market_id, side): the DAO poll option for one side of one market. */
export function resolveEffectScript(
  proposalPolicy: string,
  outcomePolicy: string,
  marketId: string,
  side: Outcome,
  networkId: 0 | 1 = 0,
  version: EffectVersion = "current",
): ScriptInfo & { rewardAddress: string; side: Outcome } {
  const params = [proposalPolicy.toLowerCase(), outcomePolicy.toLowerCase(), marketId.toLowerCase(), outcomeToData(side)];
  const s =
    version === "v1"
      ? applyCode("resolve_effect v1", RESOLVE_EFFECT_V1.compiledCode, params)
      : apply("resolve_effect.resolve_effect", params);
  return { ...s, rewardAddress: serializeRewardAddress(s.hash, true, networkId), side };
}

/** The three effects of a DAO-resolved market, in poll-option order: Yes, No, Void. */
export function daoEffects(
  proposalPolicy: string,
  outcomePolicy: string,
  marketId: string,
  networkId: 0 | 1 = 0,
  version: EffectVersion = "current",
): Record<Outcome, ScriptInfo & { rewardAddress: string; side: Outcome }> {
  const e = (side: Outcome) => resolveEffectScript(proposalPolicy, outcomePolicy, marketId, side, networkId, version);
  return { Yes: e("Yes"), No: e("No"), Void: e("Void") };
}

/** The resolver of a DAO-resolved market: each side's effect as a script credential. */
export function daoResolver(
  proposalPolicy: string,
  outcomePolicy: string,
  marketId: string,
  version: EffectVersion = "current",
): Resolver {
  const fx = daoEffects(proposalPolicy, outcomePolicy, marketId, 0, version);
  return {
    kind: "perOutcome",
    yes: { kind: "script", hash: fx.Yes.hash },
    no: { kind: "script", hash: fx.No.hash },
    void: { kind: "script", hash: fx.Void.hash },
  };
}

/**
 * An attestor group's resolver credential (L3). One instance serves every
 * market the group resolves: its signatures name the market and outcome.
 * `groupKey` is the group's 96-byte compressed G2 public key (hex) and
 * `networkTagHex` the network tag's bytes (hex), as `networkTagHex` in
 * attest.ts makes them.
 */
export function blsAttestorScript(
  outcomePolicy: string,
  groupKey: string,
  networkTagHex: string,
  networkId: 0 | 1 = 0,
): ScriptInfo & { rewardAddress: string } {
  // The 96-byte group key is longer than one Data chunk (see applyExact).
  const s = applyExact("bls_attestor.bls_attestor", [outcomePolicy.toLowerCase(), groupKey.toLowerCase(), networkTagHex.toLowerCase()]);
  return { ...s, rewardAddress: serializeRewardAddress(s.hash, true, networkId) };
}

/**
 * An open-dispute guardian (`dispute`): anyone can veto with a bond of
 * `bond` lovelace, and `arbiter` decides. One instance serves every market
 * whose guardian names it; bonds sit at `address`.
 */
export function disputeScript(
  outcomePolicy: string,
  arbiter: Credential,
  bond: bigint,
  networkId: 0 | 1 = 0,
): ScriptInfo & { address: string; rewardAddress: string } {
  const s = applyExact("dispute.dispute", [outcomePolicy.toLowerCase(), credentialToData(arbiter), bond]);
  return { ...s, address: scriptAddr(s.script, networkId), rewardAddress: serializeRewardAddress(s.hash, true, networkId) };
}

/**
 * `when_verdict`: a credential that authorizes only while market `marketId`
 * has finally resolved `side` and `then` authorizes too. Each (market, side,
 * then) is its own script, so it can be named in a datum before the market
 * resolves.
 */
export function whenVerdictScript(
  outcomePolicy: string,
  marketId: string,
  side: Outcome,
  then: Credential,
  networkId: 0 | 1 = 0,
): ScriptInfo & { rewardAddress: string } {
  const s = applyExact("when_verdict.when_verdict", [outcomePolicy.toLowerCase(), marketId.toLowerCase(), outcomeToData(side), credentialToData(then)]);
  return { ...s, rewardAddress: serializeRewardAddress(s.hash, true, networkId) };
}

/**
 * `derived(outcome_policy, formula)`: the resolver of markets that follow from
 * other markets of this deployment (`formula` is `formulaToData` of a
 * derived.ts `Formula`). Each formula is its own script.
 */
export function derivedScript(
  outcomePolicy: string,
  formula: Data,
  networkId: 0 | 1 = 0,
): ScriptInfo & { rewardAddress: string } {
  const s = applyExact("derived.derived", [outcomePolicy.toLowerCase(), formula]);
  return { ...s, rewardAddress: serializeRewardAddress(s.hash, true, networkId) };
}

/**
 * `event`: the policy of every range event's beacon and positions, and the
 * address of their vaults. One instance per deployment: it reads markets
 * under `outcomePolicy` and the config under `smPolicy`.
 */
export function eventScript(
  outcomePolicy: string,
  smPolicy: string,
  networkId: 0 | 1 = 0,
): ScriptInfo & { address: string } {
  const s = apply("event.event", [outcomePolicy.toLowerCase(), smPolicy.toLowerCase(), SETTINGS_TOKEN_NAME]);
  return { ...s, address: scriptAddr(s.script, networkId) };
}

/** The resolver of a market the attestor group `attestorHash` resolves. */
export function attestorResolver(attestorHash: string): Resolver {
  return { kind: "single", credential: { kind: "script", hash: attestorHash.toLowerCase() } };
}

/**
 * `combo`: combo tickets that settle on this deployment's market results.
 * One instance per settle window (the least time, after every leg is final,
 * that a ticket can still be settled by its legs before `settle_by`); quotes
 * and tickets sit at `address`. A spend validator only: nothing to register.
 */
export function comboScript(
  outcomePolicy: string,
  settleWindow: number,
  networkId: 0 | 1 = 0,
): ScriptInfo & { address: string } {
  if (!Number.isSafeInteger(settleWindow) || settleWindow <= 0) throw new Error(`The settle window must be a positive number of ms, got ${settleWindow}`);
  const s = apply("combo.combo", [outcomePolicy.toLowerCase(), BigInt(settleWindow)]);
  return { ...s, address: scriptAddr(s.script, networkId) };
}

/**
 * `curve(outcome_policy, pool_policy)`: makers' YES/NO curves for this
 * deployment's markets. One instance serves every market; curves sit at
 * `address` (no stake part when opened by the SDK).
 */
export function curveScript(
  outcomePolicy: string,
  poolPolicy: string,
  networkId: 0 | 1 = 0,
): ScriptInfo & { address: string } {
  const s = apply("curve.curve", [outcomePolicy.toLowerCase(), poolPolicy.toLowerCase()]);
  return { ...s, address: scriptAddr(s.script, networkId) };
}

/** wADA asset name, hex of "wADA". */
export const WADA_NAME = "77414441";

/**
 * The wADA policy. `wrapped_ada` takes no parameters, so its hash is fixed and
 * known without a blueprint (scripts.test.ts checks it against the blueprint):
 * the app tells a wADA market apart even when no blueprint was bundled.
 */
export const WADA_POLICY = "06413c6a5588b9b88d0871a8ea069b014af3804f865b08dd1303631f";

// Computed once per network: the order owner check asks for its hash on every order.
const wrappedAdaByNetwork = new Map<number, ScriptInfo & { address: string; unit: string }>();

/**
 * `wrapped_ada`: the wADA policy and the vault behind it. It takes no
 * parameters, so its hash is the same on every network; the vault address
 * differs by network id. `unit` is the wADA asset unit.
 */
export function wrappedAdaScript(networkId: 0 | 1 = 0): ScriptInfo & { address: string; unit: string } {
  let w = wrappedAdaByNetwork.get(networkId);
  if (!w) {
    const s = plutus(applyCborEncoding(blueprintCode("wrapped_ada.wrapped_ada")));
    w = { ...s, address: scriptAddr(s.script, networkId), unit: s.hash + WADA_NAME };
    wrappedAdaByNetwork.set(networkId, w);
  }
  return w;
}
