// Plutus data encoders and decoders for the Verdict types. Constructor
// indices follow the Aiken declaration order in on-chain/lib/verdict/types.ak
// and the contracts-library types (Credential, Address, Option, OutRef).
//
// Encoders return Mesh `Data`; decoders take the JSON form returned by
// `deserializeDatum` (or a CBOR hex string) and throw on any shape mismatch, so
// a malformed datum on chain is never silently misread.

import {
  type Data,
  deserializeAddress,
  deserializeDatum,
  mConStr,
  mConStr0,
  mConStr1,
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
} from "@meshsdk/core";
import { credentialToData, outputRefToData, settingsDatumToData } from "@contracts-library/meshjs";
import type {
  DaoSettings,
  ProposalDatum,
  ProposalStatus,
  ProposalThresholds,
  ProposalTimingConfig,
  StakePositionDatum,
  VoteDatum,
} from "@contracts-library/meshjs";

import type {
  AccountRedeemer,
  AssetClass,
  Bond,
  ComboDatum,
  ComboLeg,
  ComboParty,
  ComboSpend,
  ConfigBounds,
  Credential,
  CurveDatum,
  CurveRedeemer,
  MarketConfig,
  MarketDatum,
  MarketSettingsDatum,
  OnVoid,
  OrderDatum,
  OrderRedeemer,
  Outcome,
  OutcomeMint,
  OutcomeSpend,
  OutRef,
  PlutusAddress,
  PoolDatum,
  Resolver,
  Status,
  SweepRole,
  Tag,
  WalletConfig,
} from "./types.js";

// ------------------------------------------------------------------ encoders

const bool = (b: boolean): Data => (b ? mConStr1([]) : mConStr0([]));

export { credentialToData };

export function plutusAddressToData(a: PlutusAddress): Data {
  // Some(Inline(c)) = Constr0[Constr0[c]]; None = Constr1[].
  const stake = a.stake === null ? mConStr1([]) : mConStr0([mConStr0([credentialToData(a.stake)])]);
  return mConStr0([credentialToData(a.payment), stake]);
}

export function assetClassToData(c: AssetClass): Data {
  return mConStr0([c.policy, c.name]);
}

const OUTCOME_INDEX: Record<Outcome, number> = { Yes: 0, No: 1, Void: 2 };
const OUTCOMES: Outcome[] = ["Yes", "No", "Void"];

export function outcomeToData(o: Outcome): Data {
  return mConStr(OUTCOME_INDEX[o], []);
}

export function resolverToData(r: Resolver): Data {
  return r.kind === "single"
    ? mConStr0([credentialToData(r.credential)])
    : mConStr1([credentialToData(r.yes), credentialToData(r.no), credentialToData(r.void)]);
}

export function statusToData(s: Status): Data {
  switch (s.kind) {
    case "Open":
      return mConStr(0, []);
    case "Proposed":
      return mConStr(1, [outcomeToData(s.outcome), s.finalizeAfter]);
    case "Disputed":
      return mConStr(2, [outcomeToData(s.proposed), s.decideBy]);
    case "Decided":
      return mConStr(3, [outcomeToData(s.outcome)]);
  }
}

export function marketDatumToData(md: MarketDatum): Data {
  return mConStr0([
    md.marketId,
    md.questionHash,
    assetClassToData(md.collateral),
    md.unit,
    md.cutoff,
    md.resolveAfter,
    md.resolutionTimeout,
    md.challengeWindow,
    md.claimDeadline,
    resolverToData(md.resolver),
    credentialToData(md.guardian),
    md.mintFeeBps,
    md.creatorShareBps,
    plutusAddressToData(md.feeAddress),
    plutusAddressToData(md.creator),
    statusToData(md.status),
  ]);
}

export function poolDatumToData(pd: PoolDatum): Data {
  return mConStr0([
    pd.marketId,
    assetClassToData(pd.collateral),
    pd.claimDeadline,
    plutusAddressToData(pd.feeAddress),
    plutusAddressToData(pd.creator),
    pd.creatorShareBps,
  ]);
}

const ROLE_INDEX: Record<SweepRole, number> = { Protocol: 0, Creator: 1 };

export function tagToData(t: Tag): Data {
  return t.kind === "CreationFee"
    ? mConStr0([t.marketId])
    : mConStr1([t.marketId, mConStr(ROLE_INDEX[t.role], [])]);
}

export function marketConfigToData(c: MarketConfig): Data {
  return mConStr0([
    bool(c.paused),
    plutusAddressToData(c.feeAddress),
    credentialToData(c.guardian),
    c.allowedCollateral.map(assetClassToData),
    c.minUnit,
    c.creationFeeLovelace,
    c.mintFeeBps,
    c.creatorShareBps,
    c.challengeWindow,
    c.minTradingWindow,
    c.minResolutionWindow,
    c.minClaimWindow,
  ]);
}

export function configBoundsToData(b: ConfigBounds): Data {
  return mConStr0([b.floorChallenge, b.floorClaim, b.floorWindow]);
}

export function outRefToData(r: OutRef): Data {
  return outputRefToData(r);
}

export function outcomeMintToData(r: OutcomeMint): Data {
  return r.kind === "CreateMarket"
    ? mConStr0([outputRefToData(r.seed), r.outIx])
    : mConStr1([]);
}

export function outcomeSpendToData(r: OutcomeSpend): Data {
  switch (r.kind) {
    case "ProposeResolution":
      return mConStr(0, [outcomeToData(r.outcome), r.outIx]);
    case "Veto":
      return mConStr(1, [r.outIx]);
    case "Arbitrate":
      return mConStr(2, [outcomeToData(r.outcome), r.outIx]);
    case "Retire":
      return mConStr(3, []);
  }
}

export function accountRedeemerToData(r: AccountRedeemer): Data {
  return mConStr0([r.markets]);
}

/** Plutus `Option<T>`: Some = Constr0[t], None = Constr1[]. */
function optionToData<T>(v: T | null, wrap: (x: T) => Data): Data {
  return v === null ? mConStr1([]) : mConStr0([wrap(v)]);
}

/** `venue.OrderDatum`, field for field. */
export function orderDatumToData(d: OrderDatum): Data {
  return mConStr0([
    credentialToData(d.owner),
    assetClassToData(d.offer),
    assetClassToData(d.ask),
    d.priceNum,
    d.priceDen,
    d.minFill,
    optionToData(d.validUntil, (t) => t),
    optionToData(d.prevInput, outputRefToData),
  ]);
}

/** `venue.OrderRedeemer`: Fill { out_ix } = Constr0[out_ix], Cancel = Constr1[]. */
export function orderRedeemerToData(r: OrderRedeemer): Data {
  return r.kind === "Fill" ? mConStr0([r.outIx]) : mConStr1([]);
}

const ON_VOID: OnVoid[] = ["RefundAll", "DropLeg"];
const PARTIES: ComboParty[] = ["Maker", "Taker"];

/** `combo.ComboDatum`, field for field. */
export function comboDatumToData(d: ComboDatum): Data {
  return mConStr0([
    plutusAddressToData(d.maker),
    d.legs.map((l) => mConStr0([l.marketId, outcomeToData(l.side)])),
    mConStr(ON_VOID.indexOf(d.onVoid), []),
    assetClassToData(d.stake),
    d.makerStake,
    d.takerStake,
    d.deposit,
    d.takeUntil,
    d.settleBy,
    optionToData(d.taken, (t) => mConStr0([plutusAddressToData(t.taker), outputRefToData(t.quote)])),
  ]);
}

/** `combo.ComboSpend`: Take = Constr0[out_ix, taker], Cancel = Constr1[], Settle = Constr2[maker_ix, taker_ix], Expire = Constr3[maker_ix, taker_ix]. */
export function comboSpendToData(r: ComboSpend): Data {
  switch (r.kind) {
    case "Take":
      return mConStr(0, [r.outIx, plutusAddressToData(r.taker)]);
    case "Cancel":
      return mConStr(1, []);
    case "Settle":
      return mConStr(2, [r.makerIx, r.takerIx]);
    case "Expire":
      return mConStr(3, [r.makerIx, r.takerIx]);
  }
}

/** `combo.ComboPaid`: the tag of a settlement output, naming the ticket and the party. */
export function comboPaidToData(ticket: OutRef, party: ComboParty): Data {
  return mConStr0([outputRefToData(ticket), mConStr(PARTIES.indexOf(party), [])]);
}

/** `curve.CurveDatum`, field for field. */
export function curveDatumToData(d: CurveDatum): Data {
  return mConStr0([credentialToData(d.owner), d.marketId, d.feeBps, optionToData(d.prevInput, outputRefToData)]);
}

/** `curve.CurveRedeemer`: Trade { out_ix } = Constr0[out_ix], Close = Constr1[]. */
export function curveRedeemerToData(r: CurveRedeemer): Data {
  return r.kind === "Trade" ? mConStr0([r.outIx]) : mConStr1([]);
}

export function marketSettingsDatumToData(d: MarketSettingsDatum): Data {
  return settingsDatumToData({
    current: marketConfigToData(d.current),
    next: d.next === null ? null : marketConfigToData(d.next),
    nextApply: d.nextApply,
  });
}

// ------------------------------------------------------------------ decoders

/** The JSON form of Plutus data returned by `deserializeDatum`. */
export type PlutusJson =
  | { constructor: number | bigint; fields: PlutusJson[] }
  | { int: number | bigint }
  | { bytes: string }
  | { list: PlutusJson[] }
  | { map: { k: PlutusJson; v: PlutusJson }[] };

export class DecodeError extends Error {
  constructor(what: string) {
    super(`Malformed Plutus data: ${what}`);
    this.name = "DecodeError";
  }
}

function toJson(v: PlutusJson | string): PlutusJson {
  return typeof v === "string" ? deserializeDatum<PlutusJson>(v) : v;
}

function constr(v: PlutusJson, what: string, arity?: number): { index: number; fields: PlutusJson[] } {
  const c = (v as { constructor?: unknown }).constructor;
  const fields = (v as { fields?: unknown }).fields;
  // Every JS object inherits `constructor`; only a number or bigint is a Plutus tag.
  if ((typeof c !== "number" && typeof c !== "bigint") || !Array.isArray(fields)) {
    throw new DecodeError(`${what}: expected a constructor`);
  }
  if (arity !== undefined && fields.length !== arity) {
    throw new DecodeError(`${what}: expected ${arity} fields, got ${fields.length}`);
  }
  return { index: Number(c), fields: fields as PlutusJson[] };
}

function int(v: PlutusJson, what: string): bigint {
  const i = (v as { int?: unknown }).int;
  if (typeof i === "number") return BigInt(i);
  if (typeof i === "bigint") return i;
  throw new DecodeError(`${what}: expected an integer`);
}

function num(v: PlutusJson, what: string): number {
  const i = int(v, what);
  if (i > BigInt(Number.MAX_SAFE_INTEGER) || i < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new DecodeError(`${what}: integer out of the safe range`);
  }
  return Number(i);
}

function bytes(v: PlutusJson, what: string): string {
  const b = (v as { bytes?: unknown }).bytes;
  if (typeof b !== "string") throw new DecodeError(`${what}: expected bytes`);
  return b.toLowerCase();
}

function list(v: PlutusJson, what: string): PlutusJson[] {
  const l = (v as { list?: unknown }).list;
  if (!Array.isArray(l)) throw new DecodeError(`${what}: expected a list`);
  return l as PlutusJson[];
}

/** The shape checks every decoder here uses, for modules that decode their own types (event.ts). */
export const plutusJson = { toJson, constr, int, num, bytes, list };

export function decodeCredential(v: PlutusJson, what = "Credential"): Credential {
  const { index, fields } = constr(v, what, 1);
  const hash = bytes(fields[0]!, what);
  if (index === 0) return { kind: "key", hash };
  if (index === 1) return { kind: "script", hash };
  throw new DecodeError(`${what}: bad constructor ${index}`);
}

export function decodePlutusAddress(v: PlutusJson | string, what = "Address"): PlutusAddress {
  const { index, fields } = constr(toJson(v), what, 2);
  if (index !== 0) throw new DecodeError(`${what}: bad constructor ${index}`);
  const payment = decodeCredential(fields[0]!, `${what}.payment`);
  const opt = constr(fields[1]!, `${what}.stake`);
  // Exact arities: the chain's decoder refuses a None or an Inline with extra
  // fields, so a datum read here must be one the validators can read too.
  if (opt.index === 1 && opt.fields.length === 0) return { payment, stake: null };
  if (opt.index !== 0 || opt.fields.length !== 1) throw new DecodeError(`${what}.stake`);
  const sc = constr(opt.fields[0]!, `${what}.stake`);
  if (sc.index !== 0) throw new DecodeError(`${what}: pointer stake credentials are not supported`);
  if (sc.fields.length !== 1) throw new DecodeError(`${what}.stake`);
  return { payment, stake: decodeCredential(sc.fields[0]!, `${what}.stake`) };
}

export function decodeAssetClass(v: PlutusJson, what = "AssetClass"): AssetClass {
  const { index, fields } = constr(v, what, 2);
  if (index !== 0) throw new DecodeError(what);
  return { policy: bytes(fields[0]!, what), name: bytes(fields[1]!, what) };
}

export function decodeOutcome(v: PlutusJson, what = "Outcome"): Outcome {
  const { index } = constr(v, what, 0);
  const o = OUTCOMES[index];
  if (o === undefined) throw new DecodeError(`${what}: bad constructor ${index}`);
  return o;
}

export function decodeResolver(v: PlutusJson, what = "Resolver"): Resolver {
  const { index, fields } = constr(v, what);
  if (index === 0 && fields.length === 1) {
    return { kind: "single", credential: decodeCredential(fields[0]!, what) };
  }
  if (index === 1 && fields.length === 3) {
    return {
      kind: "perOutcome",
      yes: decodeCredential(fields[0]!, what),
      no: decodeCredential(fields[1]!, what),
      void: decodeCredential(fields[2]!, what),
    };
  }
  throw new DecodeError(what);
}

export function decodeStatus(v: PlutusJson, what = "Status"): Status {
  const { index, fields } = constr(v, what);
  if (index === 0 && fields.length === 0) return { kind: "Open" };
  if (index === 1 && fields.length === 2) {
    return {
      kind: "Proposed",
      outcome: decodeOutcome(fields[0]!),
      finalizeAfter: num(fields[1]!, what),
    };
  }
  if (index === 2 && fields.length === 2) {
    return {
      kind: "Disputed",
      proposed: decodeOutcome(fields[0]!),
      decideBy: num(fields[1]!, what),
    };
  }
  if (index === 3 && fields.length === 1) {
    return { kind: "Decided", outcome: decodeOutcome(fields[0]!) };
  }
  throw new DecodeError(what);
}

export function decodeMarketDatum(v: PlutusJson | string): MarketDatum {
  const what = "MarketDatum";
  const { index, fields: f } = constr(toJson(v), what, 16);
  if (index !== 0) throw new DecodeError(what);
  return {
    marketId: bytes(f[0]!, "market_id"),
    questionHash: bytes(f[1]!, "question_hash"),
    collateral: decodeAssetClass(f[2]!),
    unit: int(f[3]!, "unit"),
    cutoff: num(f[4]!, "cutoff"),
    resolveAfter: num(f[5]!, "resolve_after"),
    resolutionTimeout: num(f[6]!, "resolution_timeout"),
    challengeWindow: num(f[7]!, "challenge_window"),
    claimDeadline: num(f[8]!, "claim_deadline"),
    resolver: decodeResolver(f[9]!),
    guardian: decodeCredential(f[10]!, "guardian"),
    mintFeeBps: num(f[11]!, "mint_fee_bps"),
    creatorShareBps: num(f[12]!, "creator_share_bps"),
    feeAddress: decodePlutusAddress(f[13]!, "fee_address"),
    creator: decodePlutusAddress(f[14]!, "creator"),
    status: decodeStatus(f[15]!),
  };
}

export function decodePoolDatum(v: PlutusJson | string): PoolDatum {
  const what = "PoolDatum";
  const { index, fields: f } = constr(toJson(v), what, 6);
  if (index !== 0) throw new DecodeError(what);
  return {
    marketId: bytes(f[0]!, "market_id"),
    collateral: decodeAssetClass(f[1]!),
    claimDeadline: num(f[2]!, "claim_deadline"),
    feeAddress: decodePlutusAddress(f[3]!, "fee_address"),
    creator: decodePlutusAddress(f[4]!, "creator"),
    creatorShareBps: num(f[5]!, "creator_share_bps"),
  };
}

export function decodeTag(v: PlutusJson | string): Tag {
  const { index, fields } = constr(toJson(v), "Tag");
  if (index === 0 && fields.length === 1) {
    return { kind: "CreationFee", marketId: bytes(fields[0]!, "Tag") };
  }
  if (index === 1 && fields.length === 2) {
    const role = constr(fields[1]!, "SweepRole", 0).index;
    if (role !== 0 && role !== 1) throw new DecodeError("SweepRole");
    return {
      kind: "SweepTag",
      marketId: bytes(fields[0]!, "Tag"),
      role: role === 0 ? "Protocol" : "Creator",
    };
  }
  throw new DecodeError("Tag");
}

function decodeBool(v: PlutusJson, what: string): boolean {
  const { index } = constr(v, what, 0);
  if (index === 0) return false;
  if (index === 1) return true;
  throw new DecodeError(what);
}

export function decodeMarketConfig(v: PlutusJson | string): MarketConfig {
  const what = "MarketConfig";
  const { index, fields: f } = constr(toJson(v), what, 12);
  if (index !== 0) throw new DecodeError(what);
  return {
    paused: decodeBool(f[0]!, "paused"),
    feeAddress: decodePlutusAddress(f[1]!, "fee_address"),
    guardian: decodeCredential(f[2]!, "guardian"),
    allowedCollateral: list(f[3]!, "allowed_collateral").map((c) => decodeAssetClass(c)),
    minUnit: int(f[4]!, "min_unit"),
    creationFeeLovelace: int(f[5]!, "creation_fee_lovelace"),
    mintFeeBps: num(f[6]!, "mint_fee_bps"),
    creatorShareBps: num(f[7]!, "creator_share_bps"),
    challengeWindow: num(f[8]!, "challenge_window"),
    minTradingWindow: num(f[9]!, "min_trading_window"),
    minResolutionWindow: num(f[10]!, "min_resolution_window"),
    minClaimWindow: num(f[11]!, "min_claim_window"),
  };
}

export function decodeConfigBounds(v: PlutusJson | string): ConfigBounds {
  const { index, fields: f } = constr(toJson(v), "ConfigBounds", 3);
  if (index !== 0) throw new DecodeError("ConfigBounds");
  return {
    floorChallenge: num(f[0]!, "floor_challenge"),
    floorClaim: num(f[1]!, "floor_claim"),
    floorWindow: num(f[2]!, "floor_window"),
  };
}

function decodeOption<T>(v: PlutusJson, what: string, inner: (x: PlutusJson) => T): T | null {
  const { index, fields } = constr(v, what);
  if (index === 1 && fields.length === 0) return null;
  if (index === 0 && fields.length === 1) return inner(fields[0]!);
  throw new DecodeError(what);
}

/** Decode a contracts-library `SettingsDatum` whose values are `MarketConfig`s. */
export function decodeMarketSettingsDatum(v: PlutusJson | string): MarketSettingsDatum {
  const { index, fields: f } = constr(toJson(v), "SettingsDatum", 3);
  if (index !== 0) throw new DecodeError("SettingsDatum");
  return {
    current: decodeMarketConfig(f[0]!),
    next: decodeOption(f[1]!, "next", (x) => decodeMarketConfig(x)),
    nextApply: decodeOption(f[2]!, "next_apply", (x) => num(x, "next_apply")),
  };
}

/** Decode a contracts-library `SettingsDatum` whose values are `WalletConfig`s. */
export function decodeWalletSettingsDatum(v: PlutusJson | string): {
  current: WalletConfig;
  next: WalletConfig | null;
  nextApply: number | null;
} {
  const wc = (x: PlutusJson): WalletConfig => {
    const { index, fields } = constr(x, "WalletConfig", 2);
    if (index !== 0) throw new DecodeError("WalletConfig");
    return {
      members: list(fields[0]!, "members").map((m) => bytes(m, "member")),
      threshold: num(fields[1]!, "threshold"),
    };
  };
  const { index, fields: f } = constr(toJson(v), "SettingsDatum", 3);
  if (index !== 0) throw new DecodeError("SettingsDatum");
  return {
    current: wc(f[0]!),
    next: decodeOption(f[1]!, "next", wc),
    nextApply: decodeOption(f[2]!, "next_apply", (x) => num(x, "next_apply")),
  };
}

export function decodeOutcomeMint(v: PlutusJson | string): OutcomeMint {
  const { index, fields } = constr(toJson(v), "OutcomeMint");
  if (index === 1 && fields.length === 0) return { kind: "RetireBeacon" };
  if (index === 0 && fields.length === 2) {
    const r = constr(fields[0]!, "OutputReference", 2);
    return {
      kind: "CreateMarket",
      seed: { txHash: bytes(r.fields[0]!, "tx id"), outputIndex: num(r.fields[1]!, "ix") },
      outIx: num(fields[1]!, "out_ix"),
    };
  }
  throw new DecodeError("OutcomeMint");
}

export function decodeOutcomeSpend(v: PlutusJson | string): OutcomeSpend {
  const { index, fields } = constr(toJson(v), "OutcomeSpend");
  if (index === 0 && fields.length === 2) {
    return { kind: "ProposeResolution", outcome: decodeOutcome(fields[0]!), outIx: num(fields[1]!, "out_ix") };
  }
  if (index === 1 && fields.length === 1) return { kind: "Veto", outIx: num(fields[0]!, "out_ix") };
  if (index === 2 && fields.length === 2) {
    return { kind: "Arbitrate", outcome: decodeOutcome(fields[0]!), outIx: num(fields[1]!, "out_ix") };
  }
  if (index === 3 && fields.length === 0) return { kind: "Retire" };
  throw new DecodeError("OutcomeSpend");
}

/** A V3 `OutputReference`: Constr0[tx id bytes, index]. */
export function decodeOutRef(v: PlutusJson, what = "OutputReference"): OutRef {
  const r = constr(v, what, 2);
  if (r.index !== 0) throw new DecodeError(what);
  return { txHash: bytes(r.fields[0]!, `${what}.transaction_id`), outputIndex: num(r.fields[1]!, `${what}.output_index`) };
}

/** The datum of a bond locked by a dispute (see dispute.ts). */
export function decodeBond(v: PlutusJson | string): Bond {
  const { index, fields } = constr(toJson(v), "Bond", 4);
  if (index !== 0) throw new DecodeError("Bond");
  return {
    marketId: bytes(fields[0]!, "market_id"),
    challenger: decodePlutusAddress(fields[1]!, "challenger"),
    proposed: decodeOutcome(fields[2]!, "proposed"),
    claimDeadline: num(fields[3]!, "claim_deadline"),
  };
}

function decodeComboLeg(v: PlutusJson, what: string): ComboLeg {
  const { index, fields } = constr(v, what, 2);
  if (index !== 0) throw new DecodeError(what);
  const side = decodeOutcome(fields[1]!, `${what}.side`);
  if (side === "Void") throw new DecodeError(`${what}: a leg on Void`);
  return { marketId: bytes(fields[0]!, `${what}.market_id`), side };
}

/** The datum of a combo quote or ticket (see combo.ts). */
export function decodeComboDatum(v: PlutusJson | string): ComboDatum {
  const what = "ComboDatum";
  const { index, fields: f } = constr(toJson(v), what, 10);
  if (index !== 0) throw new DecodeError(what);
  const rule = constr(f[2]!, "on_void", 0);
  const onVoid = ON_VOID[rule.index];
  if (!onVoid) throw new DecodeError("on_void");
  return {
    maker: decodePlutusAddress(f[0]!, "maker"),
    legs: list(f[1]!, "legs").map((l, i) => decodeComboLeg(l, `legs[${i}]`)),
    onVoid,
    stake: decodeAssetClass(f[3]!, "stake"),
    makerStake: int(f[4]!, "maker_stake"),
    takerStake: int(f[5]!, "taker_stake"),
    deposit: int(f[6]!, "deposit"),
    takeUntil: num(f[7]!, "take_until"),
    settleBy: num(f[8]!, "settle_by"),
    taken: decodeOption(f[9]!, "taken", (x) => {
      const t = constr(x, "taken", 2);
      if (t.index !== 0) throw new DecodeError("taken");
      return { taker: decodePlutusAddress(t.fields[0]!, "taken.taker"), quote: decodeOutRef(t.fields[1]!, "taken.quote") };
    }),
  };
}

/** A combo spend redeemer, as a transaction carries it. */
export function decodeComboSpend(v: PlutusJson | string): ComboSpend {
  const { index, fields } = constr(toJson(v), "ComboSpend");
  if (index === 0 && fields.length === 2) return { kind: "Take", outIx: num(fields[0]!, "out_ix"), taker: decodePlutusAddress(fields[1]!, "taker") };
  if (index === 1 && fields.length === 0) return { kind: "Cancel" };
  if ((index === 2 || index === 3) && fields.length === 2) {
    return { kind: index === 2 ? "Settle" : "Expire", makerIx: num(fields[0]!, "maker_ix"), takerIx: num(fields[1]!, "taker_ix") };
  }
  throw new DecodeError("ComboSpend");
}

/** The tag of a combo settlement output. */
export function decodeComboPaid(v: PlutusJson | string): { ticket: OutRef; party: ComboParty } {
  const { index, fields } = constr(toJson(v), "ComboPaid", 2);
  if (index !== 0) throw new DecodeError("ComboPaid");
  const p = constr(fields[1]!, "party", 0);
  const party = PARTIES[p.index];
  if (!party) throw new DecodeError("party");
  return { ticket: decodeOutRef(fields[0]!, "ticket"), party };
}

export function decodeOrderDatum(v: PlutusJson | string): OrderDatum {
  const what = "OrderDatum";
  const { index, fields: f } = constr(toJson(v), what, 8);
  if (index !== 0) throw new DecodeError(what);
  return {
    owner: decodeCredential(f[0]!, "owner"),
    offer: decodeAssetClass(f[1]!, "offer"),
    ask: decodeAssetClass(f[2]!, "ask"),
    priceNum: int(f[3]!, "price_num"),
    priceDen: int(f[4]!, "price_den"),
    minFill: int(f[5]!, "min_fill"),
    validUntil: decodeOption(f[6]!, "valid_until", (x) => num(x, "valid_until")),
    prevInput: decodeOption(f[7]!, "prev_input", (x) => decodeOutRef(x, "prev_input")),
  };
}

export function decodeCurveDatum(v: PlutusJson | string): CurveDatum {
  const what = "CurveDatum";
  const { index, fields: f } = constr(toJson(v), what, 4);
  if (index !== 0) throw new DecodeError(what);
  return {
    owner: decodeCredential(f[0]!, "owner"),
    marketId: bytes(f[1]!, "market_id"),
    feeBps: num(f[2]!, "fee_bps"),
    prevInput: decodeOption(f[3]!, "prev_input", (x) => decodeOutRef(x, "prev_input")),
  };
}

export function decodeOrderRedeemer(v: PlutusJson | string): OrderRedeemer {
  const { index, fields } = constr(toJson(v), "OrderRedeemer");
  if (index === 0 && fields.length === 1) return { kind: "Fill", outIx: num(fields[0]!, "out_ix") };
  if (index === 1 && fields.length === 0) return { kind: "Cancel" };
  throw new DecodeError("OrderRedeemer");
}

export function decodeAccountRedeemer(v: PlutusJson | string): AccountRedeemer {
  const { index, fields } = constr(toJson(v), "AccountRedeemer", 1);
  if (index !== 0) throw new DecodeError("AccountRedeemer");
  return { markets: list(fields[0]!, "markets").map((m) => bytes(m, "market")) };
}

// ------------------------------------------------------------------ addresses

/** A bech32 address as its Plutus form. Pointer and Byron addresses are refused. */
export function plutusAddressFromBech32(bech32: string): PlutusAddress {
  const d = deserializeAddress(bech32);
  if (!d.pubKeyHash && !d.scriptHash) {
    throw new Error(`Cannot read the payment credential of ${bech32}`);
  }
  const payment: Credential = d.scriptHash
    ? { kind: "script", hash: d.scriptHash }
    : { kind: "key", hash: d.pubKeyHash };
  const stake: Credential | null = d.stakeScriptCredentialHash
    ? { kind: "script", hash: d.stakeScriptCredentialHash }
    : d.stakeCredentialHash
      ? { kind: "key", hash: d.stakeCredentialHash }
      : null;
  return { payment, stake };
}

/** A Plutus address as bech32 on the given network (0 = test networks, 1 = mainnet). */
export function plutusAddressToBech32(a: PlutusAddress, networkId: number): string {
  const stakeHash = a.stake?.hash ?? "";
  const stakeIsScript = a.stake?.kind === "script";
  const obj =
    a.payment.kind === "key"
      ? pubKeyAddress(a.payment.hash, stakeHash || undefined, stakeIsScript)
      : scriptAddress(a.payment.hash, stakeHash || undefined, stakeIsScript);
  return serializeAddressObj(obj, networkId);
}

export function sameCredential(a: Credential, b: Credential): boolean {
  return a.kind === b.kind && a.hash.toLowerCase() === b.hash.toLowerCase();
}

/** Exact asset class equality: policy AND name. */
export function sameAssetClass(a: AssetClass, b: AssetClass): boolean {
  return a.policy.toLowerCase() === b.policy.toLowerCase() && a.name.toLowerCase() === b.name.toLowerCase();
}

export function samePlutusAddress(a: PlutusAddress, b: PlutusAddress): boolean {
  if (!sameCredential(a.payment, b.payment)) return false;
  if (a.stake === null || b.stake === null) return a.stake === b.stake;
  return sameCredential(a.stake, b.stake);
}

// ------------------------------------------------------- ContractsLibrary DAO
// Decoders for the DAO datums (the library ships encoders only), mirroring
// `contracts_library/dao/types.ak` and the encoders in the library's datum.ts.

function decodeThresholds(v: PlutusJson, what = "ProposalThresholds"): ProposalThresholds {
  const { index, fields } = constr(v, what, 5);
  if (index !== 0) throw new DecodeError(what);
  const [create, cosign, accept, vote, execute] = fields.map((f) => int(f, what)) as bigint[];
  return { create: create!, cosign: cosign!, accept: accept!, vote: vote!, execute: execute! };
}

function decodeTimings(v: PlutusJson, what = "ProposalTimingConfig"): ProposalTimingConfig {
  const { index, fields } = constr(v, what, 3);
  if (index !== 0) throw new DecodeError(what);
  return {
    draftLength: num(fields[0]!, what),
    votingLength: num(fields[1]!, what),
    tallyLength: num(fields[2]!, what),
  };
}

function decodeProposalStatus(v: PlutusJson, what = "ProposalStatus"): ProposalStatus {
  const { index, fields } = constr(v, what);
  if (index === 0 && fields.length === 1) return { kind: "Draft", cosigningStake: int(fields[0]!, what) };
  if (index === 1 && fields.length === 0) return { kind: "Voting" };
  if (index === 2 && fields.length === 1) {
    return { kind: "Tally", votes: list(fields[0]!, what).map((x) => int(x, what)) };
  }
  throw new DecodeError(`${what}: bad constructor ${index}`);
}

export function decodeProposalDatum(v: PlutusJson | string, what = "ProposalDatum"): ProposalDatum {
  const { index, fields } = constr(toJson(v), what, 5);
  if (index !== 0) throw new DecodeError(what);
  return {
    thresholds: decodeThresholds(fields[0]!),
    timingConfig: decodeTimings(fields[1]!),
    startTime: num(fields[2]!, `${what}.start_time`),
    status: decodeProposalStatus(fields[3]!),
    results: list(fields[4]!, `${what}.results`).map((x) => bytes(x, `${what}.results`)),
  };
}

export function decodeStakePositionDatum(v: PlutusJson | string, what = "StakePositionDatum"): StakePositionDatum {
  const { index, fields } = constr(toJson(v), what, 3);
  if (index !== 0) throw new DecodeError(what);
  return {
    owner: decodeCredential(fields[0]!, `${what}.owner`),
    delegatee: decodeOption(fields[1]!, `${what}.delegatee`, (x) => decodeCredential(x, `${what}.delegatee`)),
    locks: list(fields[2]!, `${what}.locks`).map((l) => {
      const c = constr(l, `${what}.lock`, 3);
      if (c.index !== 0) throw new DecodeError(`${what}.lock`);
      return {
        proposalId: bytes(c.fields[0]!, `${what}.lock`),
        unlockTime: num(c.fields[1]!, `${what}.lock`),
        stake: int(c.fields[2]!, `${what}.lock`),
      };
    }),
  };
}

export function decodeVoteDatum(v: PlutusJson | string, what = "VoteDatum"): VoteDatum {
  const { index, fields } = constr(toJson(v), what, 4);
  if (index !== 0) throw new DecodeError(what);
  return {
    stakeOwner: decodeCredential(fields[0]!, `${what}.stake_owner`),
    proposal: bytes(fields[1]!, `${what}.proposal`),
    votedOption: num(fields[2]!, `${what}.voted_option`),
    stake: int(fields[3]!, `${what}.stake`),
  };
}

/** The `current` value of any contracts-library `SettingsDatum`, undecoded. */
export function settingsCurrent(v: PlutusJson | string, what = "SettingsDatum"): PlutusJson {
  const { index, fields } = constr(toJson(v), what, 3);
  if (index !== 0) throw new DecodeError(what);
  return fields[0]!;
}

/** `DaoSettings`, the `current` value of the DAO's Settings datum. */
export function decodeDaoSettings(v: PlutusJson | string, what = "DaoSettings"): DaoSettings {
  const { index, fields } = constr(toJson(v), what, 5);
  if (index !== 0) throw new DecodeError(what);
  return {
    thresholds: decodeThresholds(fields[0]!),
    timings: decodeTimings(fields[1]!),
    stakeValidator: bytes(fields[2]!, what),
    proposalValidator: bytes(fields[3]!, what),
    voteValidator: bytes(fields[4]!, what),
  };
}
