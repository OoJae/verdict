// Practice mode: a private copy of a Verdict network held in memory.
//
// A practice ledger starts from a snapshot of the live deployment (its
// reference scripts, its settings, a few markets with their pools and order
// books), adds a throwaway wallet funded with test ADA, and lets the clock be
// moved forward to any moment of a market's life. Every transaction is built by
// the same SDK and checked by Scalus's ledger: phase-1 rules and the compiled
// validators with real Plutus evaluation. Nothing leaves the tab.
//
// The ledger is a Mesh provider (IFetcher, ISubmitter, IEvaluator) and answers
// the few Blockfrost-style `get` paths the app reads, so a client written for
// the chain runs on it unchanged.
//
// What differs from the chain, on purpose:
//  - The clock moves only when told to (jumpTo/advance), never backwards.
//  - A UTxO the snapshot does not hold is not there: wallets other than the
//    practice ones are empty, and positions held by people on the live chain
//    count only toward the circulating supply copied with the snapshot.
//  - Reward balances of the script credentials start at the balance the
//    snapshot read (zero for every Verdict credential), and Scalus does not
//    lower a non-zero balance on a withdrawal.
//
// Browser-safe. Scalus and Mesh are the app's own copies (it bundles both
// anyway); the app loads this module only when practice mode starts.

import type {
  AccountInfo,
  Action,
  Asset,
  BlockInfo,
  IEvaluator,
  IFetcher,
  ISubmitter,
  Protocol,
  TransactionInfo,
  UTxO,
} from "@meshsdk/core";
import { castProtocol, core, deserializeAddress, MeshWallet, ScriptEvaluationError } from "@meshsdk/core";
import * as scalus from "scalus";

type Scalus = typeof scalus;
type ScalusEmulator = import("scalus").Emulator;
type ScalusUtxo = import("scalus").Utxo;

// ------------------------------------------------------------------ snapshot

/** Protocol parameters by their Blockfrost names, as the snapshot keeps them. */
export type PracticeProtocol = {
  min_fee_a: number;
  min_fee_b: number;
  max_tx_size: number;
  max_val_size: string;
  key_deposit: string;
  pool_deposit: string;
  coins_per_utxo_size: string;
  price_mem: number;
  price_step: number;
  max_tx_ex_mem: string;
  max_tx_ex_steps: string;
  max_block_ex_mem: string;
  max_block_ex_steps: string;
  collateral_percent: number;
  max_collateral_inputs: number;
  min_fee_ref_script_cost_per_byte: number;
  protocol_major_ver: number;
  protocol_minor_ver: number;
  cost_models_raw: { PlutusV1: number[]; PlutusV2: number[]; PlutusV3: number[] };
};

/** A transaction of the live chain the app may ask about: when it reached a block, and its CIP-20 message. */
export type PracticeTxNote = { time: number | null; lines: string[] | null };

/**
 * What a practice ledger starts from. Written by `just practice-snapshot` from
 * public Koios, or by `PracticeLedger.exportSnapshot`. Every list is sorted, so
 * the same chain state gives the same file.
 */
export type PracticeSnapshot = {
  version: 1;
  network: "preprod" | "preview" | "mainnet";
  /** Where the state came from, in words. */
  source: string;
  /** The block the state was read at; `time` in ms. */
  tip: { slot: number; time: number; block: number; hash: string };
  /** Protocol parameters of the epoch; absent: Scalus's defaults for the network. */
  protocol: PracticeProtocol | null;
  /** Registered stake credentials (reward addresses) and their reward balances in lovelace. */
  accounts: Array<{ rewardAddress: string; rewards: string }>;
  /** The UTxOs, Mesh-shaped; a reference script is the CBOR of `[language, script]`. */
  utxos: UTxO[];
  /** Circulating supply by policy, then asset name (hex), counted over the whole chain. */
  supply: Record<string, Record<string, string>>;
  /** Transactions the app may look up (market creations, last writes), by hash. */
  txs: Record<string, PracticeTxNote>;
  /** The transaction that minted each unit (a market beacon), by unit. */
  mints: Record<string, string>;
};

export const PRACTICE_SNAPSHOT_VERSION = 1;

const HEX = /^[0-9a-f]*$/;
const isHex = (s: unknown, len?: number): s is string =>
  typeof s === "string" && s.length % 2 === 0 && HEX.test(s) && (len === undefined || s.length === len);

/**
 * Check a snapshot read from a file, and return it typed. Throws with the
 * earliest thing found wrong: a file of another version, a UTxO without its
 * reference, a malformed amount.
 */
export function parseSnapshot(raw: unknown): PracticeSnapshot {
  const fail = (what: string): never => {
    throw new Error(`Practice snapshot: ${what}`);
  };
  if (!raw || typeof raw !== "object") fail("not an object");
  const s = raw as Partial<PracticeSnapshot>;
  if (s.version !== PRACTICE_SNAPSHOT_VERSION) fail(`version ${String(s.version)}, expected ${PRACTICE_SNAPSHOT_VERSION}`);
  if (s.network !== "preprod" && s.network !== "preview" && s.network !== "mainnet") fail(`unknown network ${String(s.network)}`);
  const tip = s.tip;
  if (!tip || !Number.isSafeInteger(tip.slot) || !Number.isSafeInteger(tip.time) || !Number.isSafeInteger(tip.block)) fail("tip");
  if (!Array.isArray(s.utxos)) fail("utxos");
  for (const u of s.utxos!) {
    if (!isHex(u?.input?.txHash, 64) || !Number.isSafeInteger(u.input.outputIndex)) fail("a UTxO without its reference");
    if (typeof u.output?.address !== "string" || !Array.isArray(u.output.amount)) fail(`UTxO ${u.input.txHash}#${u.input.outputIndex}`);
    for (const a of u.output.amount) {
      if (!/^\d+$/.test(String(a.quantity)) || !(a.unit === "lovelace" || isHex(a.unit))) fail(`an amount of ${u.input.txHash}#${u.input.outputIndex}`);
    }
    if (u.output.plutusData !== undefined && !isHex(u.output.plutusData)) fail(`the datum of ${u.input.txHash}#${u.input.outputIndex}`);
    if (u.output.scriptRef !== undefined && !isHex(u.output.scriptRef)) fail(`the script of ${u.input.txHash}#${u.input.outputIndex}`);
  }
  if (!Array.isArray(s.accounts)) fail("accounts");
  if (!s.supply || typeof s.supply !== "object") fail("supply");
  if (!s.txs || typeof s.txs !== "object") fail("txs");
  if (!s.mints || typeof s.mints !== "object") fail("mints");
  return s as PracticeSnapshot;
}

/** The hash of a Mesh reference script (CBOR of `[language, script]`). */
export function scriptRefHash(scriptRef: string): string {
  return core.deserializeScriptRef(scriptRef).hash().toString();
}

/**
 * What a snapshot lacks for a deployment: the settings NFT, a named reference
 * script, or a reference script whose hash is not the record's. Empty when
 * the snapshot holds what the app needs to act on it.
 */
export function snapshotGaps(
  s: PracticeSnapshot,
  record: { hashes: Record<string, string>; refs: Partial<Record<string, { txHash: string; outputIndex: number }>>; settingsNfts: { sm: string } },
): string[] {
  const gaps: string[] = [];
  const at = (r: { txHash: string; outputIndex: number }) =>
    s.utxos.find((u) => u.input.txHash === r.txHash && u.input.outputIndex === r.outputIndex);
  if (!s.utxos.some((u) => u.output.amount.some((a) => a.unit === record.settingsNfts.sm))) gaps.push("the market settings UTxO (S_M)");
  for (const [name, r] of Object.entries(record.refs)) {
    if (!r) continue;
    const u = at(r);
    if (!u?.output.scriptRef) {
      gaps.push(`the ${name} reference script (${r.txHash.slice(0, 8)}…#${r.outputIndex})`);
      continue;
    }
    const want = record.hashes[name];
    if (want && scriptRefHash(u.output.scriptRef) !== want) gaps.push(`the ${name} reference script holds another script`);
  }
  return gaps;
}

// --------------------------------------------------------------- conversion

const hexToBytes = (hex: string): Uint8Array => {
  if (!isHex(hex)) throw new Error("Invalid hexadecimal");
  return Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));
};
const bytesToHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

function toScalusScriptRef(scriptRef: string): Uint8Array {
  const w = new core.CborWriter();
  w.writeTag(24);
  w.writeByteString(hexToBytes(scriptRef));
  return hexToBytes(w.encodeAsHex());
}

function toMeshScriptRef(scriptRef: Uint8Array): string {
  const r = new core.CborReader(core.HexBlob(bytesToHex(scriptRef)));
  if (Number(r.readTag()) !== 24) throw new Error("A reference script without CBOR tag 24");
  return bytesToHex(r.readByteString());
}

const scriptHashes = new Map<string, string>();
const hashOfRef = (scriptRef: string): string => {
  let h = scriptHashes.get(scriptRef);
  if (h === undefined) {
    h = scriptRefHash(scriptRef);
    scriptHashes.set(scriptRef, h);
  }
  return h;
};

/** A Scalus UTxO as Mesh shapes it. */
export function meshUtxo(u: ScalusUtxo): UTxO {
  const scriptRef = u.scriptRef === undefined ? undefined : toMeshScriptRef(u.scriptRef);
  return {
    input: { txHash: u.txHash, outputIndex: u.outputIndex },
    output: {
      address: u.address,
      amount: [
        { unit: "lovelace", quantity: u.value.coin.toString() },
        ...u.value.assets.map((a) => ({ unit: a.unit, quantity: a.quantity.toString() })),
      ],
      ...(u.datumHash !== undefined && { dataHash: u.datumHash }),
      ...(u.inlineDatum !== undefined && { plutusData: bytesToHex(u.inlineDatum) }),
      ...(scriptRef !== undefined && { scriptRef, scriptHash: hashOfRef(scriptRef) }),
    },
  };
}

/** A Mesh UTxO as Scalus takes it. */
export function scalusUtxo(lib: Scalus, u: UTxO): ScalusUtxo {
  const lovelace = BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
  const assets = u.output.amount
    .filter((a) => a.unit !== "lovelace")
    .map((a) => new lib.Asset(a.unit.slice(0, 56), a.unit.slice(56), BigInt(a.quantity)));
  const base = new lib.Utxo(u.input.txHash, u.input.outputIndex, u.output.address, new lib.Value(lovelace, assets));
  const { dataHash, plutusData, scriptRef } = u.output;
  const withDatum = plutusData ? base.withInlineDatum(hexToBytes(plutusData)) : dataHash ? base.withDatumHash(dataHash) : base;
  return scriptRef ? withDatum.withScriptRef(toScalusScriptRef(scriptRef)) : withDatum;
}

const refKey = (r: { txHash: string; outputIndex: number }) => `${r.txHash}#${r.outputIndex}`;
const byRef = (a: UTxO, b: UTxO) =>
  a.input.txHash < b.input.txHash ? -1 : a.input.txHash > b.input.txHash ? 1 : a.input.outputIndex - b.input.outputIndex;

// ------------------------------------------------------------------- errors

/** The ledger refused a transaction: one rule, named as the node names it. */
export class PracticeRejection extends Error {
  readonly name = "PracticeRejection";
  /** Read by Mesh's submit: a refusal by the ledger, not a failed delivery. */
  readonly kind = "rejected";
  readonly status = 400;
  constructor(
    /**
     * The rule: for phase 1, the cardano-ledger name of the earliest failure
     * (`MissingVKeyWitnessesUTXOW`, `BadInputsUTxO`, `OutsideForecast`);
     * for phase 2, `ScriptFailure`.
     */
    readonly rule: string,
    message: string,
    /** 1: a ledger rule; 2: a Plutus script. */
    readonly phase: 1 | 2,
    /** The failing script, for phase 2. */
    readonly failure?: { tag: string; index: number; scriptHash?: string; logs: string[] },
    /** Scalus's own name for the condition, when it differs from `rule` (`MissingKeyHashes`, `FeesOk`). */
    readonly scalusRule?: string,
  ) {
    super(`${rule}: ${message}`);
  }
}

/**
 * How far past the tip a node can turn a slot into a time: the stability
 * window, 3k/f slots (k = 2160 on preprod and mainnet, 432 on preview;
 * f = 1/20). The node refuses a Plutus transaction whose validity ends later
 * (`OutsideForecast`); its own horizon runs at least this far, to the end of
 * an epoch, so the practice ledger never accepts what the node refuses.
 */
export const FORECAST_SLOTS: Record<PracticeSnapshot["network"], number> = { mainnet: 129_600, preprod: 129_600, preview: 25_920 };

/** A bound of a Plutus transaction's validity interval past `horizon` (a slot), or null. */
function pastForecast(txHex: string, horizon: number, bounds: "upper" | "both"): { bound: "upper" | "lower"; slot: number } | null {
  let tx: ReturnType<typeof core.Serialization.Transaction.fromCbor>;
  try {
    tx = core.Serialization.Transaction.fromCbor(core.Serialization.TxCBOR(txHex));
  } catch {
    return null;
  }
  if ((tx.witnessSet().redeemers()?.values().length ?? 0) === 0) return null;
  const ttl = tx.body().ttl();
  if (ttl !== undefined && Number(ttl) > horizon) return { bound: "upper", slot: Number(ttl) };
  const start = bounds === "both" ? tx.body().validityStartInterval() : undefined;
  if (start !== undefined && Number(start) > horizon) return { bound: "lower", slot: Number(start) };
  return null;
}

/** A lookup the practice ledger cannot answer: Mesh and the app read it as a 404. */
export class PracticeNotFound extends Error {
  readonly name = "PracticeNotFound";
  readonly kind = "notFound";
  readonly status = 404;
  readonly response: { status: 404; data: { status_code: 404; message: string } };
  constructor(what: string) {
    super(`Not found in practice mode: ${what}`);
    this.response = { status: 404, data: { status_code: 404, message: this.message } };
  }
}

const unsupported = (what: string) => Object.assign(new Error(`${what} is not available in practice mode`), { kind: "unsupported" });

const SCALUS_TAGS: Record<string, Action["tag"]> = {
  Spend: "SPEND",
  Mint: "MINT",
  Cert: "CERT",
  Reward: "REWARD",
  Voting: "VOTE",
  Proposing: "PROPOSE",
};

type ScalusScriptError = Error & {
  logs?: string[];
  redeemer?: { tag: string; index: number; budget: { memory: bigint; steps: bigint } };
  scriptHash?: string;
  code?: string;
};

/** Scalus's PlutusScriptEvaluationError as Mesh's ScriptEvaluationError, naming the redeemer. */
function scriptError(e: ScalusScriptError): ScriptEvaluationError {
  const tag = e.redeemer && SCALUS_TAGS[e.redeemer.tag];
  return new ScriptEvaluationError(
    e.message,
    tag
      ? [
          {
            tag,
            index: e.redeemer!.index,
            message: e.message,
            logs: [...(e.logs ?? [])],
            budget: { mem: Number(e.redeemer!.budget.memory), steps: Number(e.redeemer!.budget.steps) },
          },
        ]
      : [],
    { cause: e },
  );
}

// ---------------------------------------------------------------- the ledger

/** A transaction the practice ledger applied. */
export type PracticeTx = {
  hash: string;
  cbor: string;
  /** The ledger's time when it was applied (ms) and its slot. */
  time: number;
  slot: number;
  /** Its CIP-20 message, when it has one. */
  lines: string[] | null;
};

/** A dry run of a transaction: accepted, or the rule (and script) that refused it. */
export type PracticeCheck =
  | { accepted: true; txHash: string }
  | { accepted: false; rule: string; message: string; phase: 1 | 2; failure?: PracticeRejection["failure"]; scalusRule?: string };

/** Moments are named by the caller; the ledger only knows times. */
export type PracticeClock = { now: number; slot: number };

type LedgerState = {
  snapshot: PracticeSnapshot;
  supply: Map<string, Map<string, bigint>>;
  mints: Map<string, string>;
  applied: PracticeTx[];
  funded: number;
  accounts: Set<string>;
};

function metadatumJson(m: unknown): unknown {
  if (m instanceof Map) {
    const o: Record<string, unknown> = {};
    for (const [k, v] of m) o[String(metadatumJson(k))] = metadatumJson(v);
    return o;
  }
  if (Array.isArray(m)) return m.map(metadatumJson);
  if (typeof m === "bigint") return Number(m);
  if (m instanceof Uint8Array) return bytesToHex(m);
  return m;
}

/** The CIP-20 lines (label 674) of a transaction, or null. */
function messageOf(tx: ReturnType<typeof core.Serialization.Transaction.fromCbor>): string[] | null {
  const meta = tx.auxiliaryData()?.metadata()?.metadata();
  const m = meta?.get(674n);
  if (!m) return null;
  const json = metadatumJson(m.toCore()) as { msg?: unknown } | null;
  const msg = json?.msg;
  if (typeof msg === "string") return [msg];
  return Array.isArray(msg) && msg.every((x) => typeof x === "string") ? (msg as string[]) : null;
}

/**
 * A Verdict network in memory, on Scalus's ledger. Open one with
 * `PracticeLedger.open(snapshot)`.
 */
export class PracticeLedger implements IFetcher, ISubmitter, IEvaluator {
  /** Mesh hands a local evaluator every UTxO it knows for the inputs. */
  readonly acceptsKnownUtxos = true;
  readonly network: string;

  private constructor(
    private readonly lib: Scalus,
    private em: ScalusEmulator,
    private readonly state: LedgerState,
  ) {
    this.network = state.snapshot.network;
  }

  /**
   * A ledger holding the snapshot's UTxOs and registrations, its protocol
   * parameters, and its clock at the snapshot's tip (or at `opts.time`, ms,
   * when later).
   */
  static async open(snapshot: PracticeSnapshot, opts: { time?: number } = {}): Promise<PracticeLedger> {
    const lib: Scalus = scalus;
    let info = lib.CardanoInfo[snapshot.network]();
    if (snapshot.protocol) {
      const bf = JSON.parse(info.protocolParams.toBlockfrostJson()) as Record<string, unknown>;
      for (const [k, v] of Object.entries(snapshot.protocol)) bf[k] = v;
      info = info.withProtocolParams(lib.ProtocolParams.fromBlockfrostJson(JSON.stringify(bf)));
    }
    const slotOf = (t: number) => Math.ceil(info.slotConfig.timeToSlot(t));
    const start = Math.max(snapshot.tip.time, opts.time ?? 0);
    const em = lib.Emulator.create(info, {
      utxos: snapshot.utxos.map((u) => scalusUtxo(lib, u)),
      slot: slotOf(start),
      stakeRegistrations: snapshot.accounts.map((a) => {
        const cred = core.Address.fromBech32(a.rewardAddress).asReward()!.getPaymentCredential();
        return {
          credentialType: cred.type === core.CredentialType.ScriptHash ? ("script" as const) : ("key" as const),
          credentialHash: cred.hash.toString(),
          rewards: BigInt(a.rewards),
        };
      }),
      clock: "manual",
      blockProduction: "instant",
    });
    const supply = new Map<string, Map<string, bigint>>();
    for (const [policy, names] of Object.entries(snapshot.supply)) {
      supply.set(policy, new Map(Object.entries(names).map(([n, q]) => [n, BigInt(q)])));
    }
    return new PracticeLedger(lib, em, {
      snapshot,
      supply,
      mints: new Map(Object.entries(snapshot.mints)),
      applied: [],
      funded: 0,
      accounts: new Set(snapshot.accounts.map((a) => a.rewardAddress)),
    });
  }

  // ------------------------------------------------------------- the clock

  /** The ledger's time (ms): the start of its current slot. */
  now(): number {
    return this.em.getTime();
  }

  slot(): number {
    return this.em.getSlot();
  }

  /** The earliest slot that starts at or after `time` (ms), on the network's slot clock. */
  slotFrom(time: number): number {
    return Math.ceil(this.em.getCardanoInfo().slotConfig.timeToSlot(time));
  }

  /**
   * Move the clock to the earliest slot that starts at or after `time` (ms), so
   * that a moment is reached, not approached. The clock only moves forward,
   * as a chain's does: an earlier slot throws.
   */
  jumpTo(time: number): PracticeClock {
    const slot = this.slotFrom(time);
    if (slot < this.em.getSlot()) {
      throw new Error(`The practice clock only moves forward: ${new Date(time).toISOString()} is before ${new Date(this.now()).toISOString()}`);
    }
    this.em.setSlot(slot);
    return { now: this.now(), slot: this.slot() };
  }

  /** Move the clock forward by `ms`. */
  advance(ms: number): PracticeClock {
    if (!(ms >= 0)) throw new Error("The practice clock only moves forward");
    return this.jumpTo(this.now() + ms);
  }

  // ----------------------------------------------------------------- funds

  /**
   * Put a UTxO holding `amount` at `address`, out of nothing: how the
   * practice wallet gets its test ADA. It has a made-up transaction hash that
   * no real transaction can have (it starts with "face").
   */
  fund(address: string, amount: Asset[] | bigint): UTxO {
    this.state.funded += 1;
    const txHash = "face" + this.state.funded.toString(16).padStart(60, "0");
    const assets: Asset[] = typeof amount === "bigint" ? [{ unit: "lovelace", quantity: amount.toString() }] : amount;
    const lovelace = assets.find((a) => a.unit === "lovelace")?.quantity ?? "0";
    const u: UTxO = {
      input: { txHash, outputIndex: 0 },
      output: { address, amount: [{ unit: "lovelace", quantity: lovelace }, ...assets.filter((a) => a.unit !== "lovelace")] },
    };
    this.em.addUtxo(scalusUtxo(this.lib, u));
    return u;
  }

  // -------------------------------------------------------------- copies

  /** An independent copy: the same UTxOs, clock and history, evolving separately. */
  fork(): PracticeLedger {
    const s = this.state;
    return new PracticeLedger(this.lib, this.em.snapshot(), {
      snapshot: s.snapshot,
      supply: new Map([...s.supply].map(([p, m]) => [p, new Map(m)])),
      mints: new Map(s.mints),
      applied: [...s.applied],
      funded: s.funded,
      accounts: new Set(s.accounts),
    });
  }

  /** The transactions applied since the ledger opened, oldest to newest. */
  history(): readonly PracticeTx[] {
    return this.state.applied;
  }

  /**
   * The ledger as a snapshot another ledger can open: every UTxO, the
   * registrations the snapshot named, the supply and the known transactions.
   */
  exportSnapshot(source = "a practice ledger"): PracticeSnapshot {
    const s = this.state;
    const txs: Record<string, PracticeTxNote> = { ...s.snapshot.txs };
    for (const t of s.applied) txs[t.hash] = { time: t.time, lines: t.lines };
    const supply: Record<string, Record<string, string>> = {};
    for (const [p, m] of [...s.supply].sort(([a], [b]) => (a < b ? -1 : 1))) {
      supply[p] = Object.fromEntries([...m].filter(([, q]) => q !== 0n).sort(([a], [b]) => (a < b ? -1 : 1)).map(([n, q]) => [n, q.toString()]));
    }
    const accounts = this.accounts().map((a) => ({ rewardAddress: a, rewards: (this.em.getStakeReward(a) ?? 0n).toString() }));
    return {
      version: PRACTICE_SNAPSHOT_VERSION,
      network: s.snapshot.network,
      source,
      tip: { slot: this.slot(), time: this.now(), block: s.snapshot.tip.block + s.applied.length, hash: s.applied.at(-1)?.hash ?? s.snapshot.tip.hash },
      protocol: s.snapshot.protocol,
      accounts,
      utxos: this.em.getUtxos().map(meshUtxo).sort(byRef),
      supply,
      txs: Object.fromEntries(Object.entries(txs).sort(([a], [b]) => (a < b ? -1 : 1))),
      mints: Object.fromEntries([...s.mints].sort(([a], [b]) => (a < b ? -1 : 1))),
    };
  }

  /** The reward addresses registered on this ledger: the snapshot's, and those its transactions registered. */
  accounts(): string[] {
    return [...this.state.accounts].filter((a) => this.em.getAccount(a) !== undefined).sort();
  }

  // ------------------------------------------------------------- checking

  /**
   * Check a signed transaction without applying it: phase-1 rules and every
   * script, on a copy of the ledger.
   */
  check(txHex: string): PracticeCheck {
    return this.judge(this.em.snapshot(), txHex);
  }

  private judge(target: ScalusEmulator, txHex: string): PracticeCheck {
    const bytes = hexToBytes(txHex);
    // Scripts before the ledger rules, on a copy: their failure names the redeemer and carries its traces.
    let failure: PracticeRejection["failure"];
    let scriptMessage = "";
    try {
      target.snapshot().evaluateTx(bytes);
    } catch (e) {
      const err = e as ScalusScriptError;
      if (err?.name === "PlutusScriptEvaluationError") {
        scriptMessage = err.message;
        failure = {
          tag: (err.redeemer && SCALUS_TAGS[err.redeemer.tag]) ?? "SPEND",
          index: err.redeemer?.index ?? 0,
          ...(err.scriptHash !== undefined && { scriptHash: err.scriptHash }),
          logs: [...(err.logs ?? [])],
        };
      }
    }
    // Every phase-1 failure by its cardano-ledger name, as a node reports it (a dry run).
    let failures: string[] = [];
    try {
      failures = target.ledgerFailures(bytes);
    } catch {
      failures = [];
    }
    // The forecast horizon (OutsideForecast), which Scalus does not check.
    const horizon = target.getSlot() + FORECAST_SLOTS[this.state.snapshot.network];
    const late = failures.length === 0 ? pastForecast(txHex, horizon, "upper") : null;
    if (late) {
      return {
        accepted: false,
        rule: "OutsideForecast",
        message: `the validity interval ends at slot ${late.slot}, past the forecast horizon (slot ${horizon}), so no node can tell its time`,
        phase: 1,
      };
    }
    const r = target.submitTx(bytes);
    if (r.isSuccess) return { accepted: true, txHash: r.txHash! };
    const scalusRule = r.errorRule ?? "Unknown";
    const phase = scalusRule === "ScriptFailure" && failure ? 2 : 1;
    const rule = phase === 1 ? (failures[0] ?? scalusRule) : scalusRule;
    return {
      accepted: false,
      rule,
      message: phase === 2 && scriptMessage ? scriptMessage : (r.error ?? ""),
      phase,
      ...(phase === 2 && failure && { failure: { ...failure, logs: failure.logs.length > 0 ? failure.logs : [...r.logs] } }),
      ...(rule !== scalusRule && { scalusRule }),
    };
  }

  // ------------------------------------------------------------ ISubmitter

  /**
   * Check a signed transaction and apply it. Throws a PracticeRejection
   * naming the rule (and, for a script, the redeemer) when the ledger refuses.
   */
  async submitTx(txHex: string): Promise<string> {
    const verdict = this.judge(this.em, txHex);
    if (!verdict.accepted) throw new PracticeRejection(verdict.rule, verdict.message, verdict.phase, verdict.failure, verdict.scalusRule);
    this.record(verdict.txHash, txHex);
    return verdict.txHash;
  }

  private record(hash: string, cbor: string): void {
    const tx = core.Serialization.Transaction.fromCbor(core.Serialization.TxCBOR(cbor));
    const mint = tx.body().mint();
    if (mint) {
      for (const [assetId, q] of mint) {
        const unit = String(assetId);
        const policy = unit.slice(0, 56);
        const name = unit.slice(56);
        const m = this.state.supply.get(policy) ?? new Map<string, bigint>();
        m.set(name, (m.get(name) ?? 0n) + q);
        this.state.supply.set(policy, m);
        if (q > 0n && !this.state.mints.has(unit)) this.state.mints.set(unit, hash);
      }
    }
    const networkId = this.network === "mainnet" ? 1 : 0;
    for (const c of tx.body().certs()?.values() ?? []) {
      const cert = c.toCore() as { stakeCredential?: { type: number; hash: string } };
      if (cert.stakeCredential) {
        const cred = { type: cert.stakeCredential.type, hash: cert.stakeCredential.hash } as Parameters<typeof core.RewardAddress.fromCredentials>[1];
        this.state.accounts.add(core.RewardAddress.fromCredentials(networkId, cred).toAddress().toBech32());
      }
    }
    this.state.applied.push({ hash, cbor, time: this.now(), slot: this.slot(), lines: messageOf(tx) });
  }

  // ------------------------------------------------------------ IEvaluator

  async evaluateTx(txHex: string, additionalUtxos: UTxO[] = []): Promise<Omit<Action, "data">[]> {
    // As a node's evaluator, which cannot give a script the time of a bound past its horizon.
    const horizon = this.slot() + FORECAST_SLOTS[this.state.snapshot.network];
    const late = pastForecast(txHex, horizon, "both");
    if (late) {
      throw new PracticeRejection("OutsideForecast", `the validity interval's ${late.bound} bound, slot ${late.slot}, is past the forecast horizon (slot ${horizon})`, 1);
    }
    const held = new Set(
      this.em.getUtxos({ outRefs: additionalUtxos.map((u) => u.input) }).map((u) => refKey(u)),
    );
    const extra = additionalUtxos.filter((u) => !held.has(refKey(u.input))).map((u) => scalusUtxo(this.lib, u));
    try {
      return this.em.evaluateTx(hexToBytes(txHex), extra).map((r) => {
        const tag = SCALUS_TAGS[r.tag];
        if (!tag) throw new Error(`Unknown redeemer tag: ${r.tag}`);
        return { tag, index: r.index, budget: { mem: Number(r.budget.memory), steps: Number(r.budget.steps) } };
      });
    } catch (e) {
      if ((e as Error)?.name === "PlutusScriptEvaluationError") throw scriptError(e as ScalusScriptError);
      throw e;
    }
  }

  // --------------------------------------------------------------- IFetcher

  /** The UTxOs at an address (all of them without one), read at once. */
  utxos(filter: { address?: string } = {}): UTxO[] {
    return this.em.getUtxos(filter.address === undefined ? {} : { address: filter.address }).map(meshUtxo).sort(byRef);
  }

  async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    return this.em.getUtxos(asset === undefined ? { address } : { address, unit: asset }).map(meshUtxo).sort(byRef);
  }

  async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    const all = this.em.getUtxos({ txHash: hash });
    return (index === undefined ? all : all.filter((u) => u.outputIndex === index)).map(meshUtxo).sort(byRef);
  }

  /** Every UTxO whose payment credential is the script `hash` (the SDK's credential reads). */
  async fetchScriptUTxOs(hash: string): Promise<UTxO[]> {
    return this.em.getUtxos({ paymentCredential: hash, paymentCredentialType: "script" }).map(meshUtxo).sort(byRef);
  }

  async fetchProtocolParameters(epoch = 0): Promise<Protocol> {
    const p = this.em.getProtocolParameters();
    return castProtocol({
      epoch,
      minFeeA: p.txFeePerByte,
      minFeeB: p.txFeeFixed,
      maxTxSize: p.maxTxSize,
      maxValSize: p.maxValueSize,
      keyDeposit: p.stakeAddressDeposit.toString(),
      poolDeposit: p.stakePoolDeposit.toString(),
      coinsPerUtxoSize: Number(p.utxoCostPerByte),
      priceMem: p.priceMemory,
      priceStep: p.priceSteps,
      maxTxExMem: p.maxTxExecutionMemory.toString(),
      maxTxExSteps: p.maxTxExecutionSteps.toString(),
      collateralPercent: p.collateralPercentage,
      maxCollateralInputs: p.maxCollateralInputs,
      minFeeRefScriptCostPerByte: p.minFeeRefScriptCostPerByte,
    });
  }

  async fetchCostModels(): Promise<number[][]> {
    const { PlutusV1, PlutusV2, PlutusV3 } = this.em.getProtocolParameters().costModels;
    return [PlutusV1, PlutusV2, PlutusV3].map((m) => [...(m ?? [])].map(Number));
  }

  async fetchAccountInfo(address: string): Promise<AccountInfo> {
    const a = this.em.getAccount(address);
    if (!a) return { active: false, balance: "0", rewards: "0", withdrawals: "0" };
    return {
      active: true,
      ...(a.poolId !== undefined && { poolId: a.poolId }),
      balance: a.balance.toString(),
      rewards: a.balance.toString(),
      withdrawals: "0",
      deposit: a.deposit.toString(),
    };
  }

  async fetchLatestBlock(): Promise<BlockInfo> {
    const s = this.state;
    return {
      time: Math.floor(this.now() / 1000),
      hash: s.applied.at(-1)?.hash ?? s.snapshot.tip.hash,
      slot: String(this.slot()),
      epoch: 0,
      epochSlot: "0",
      slotLeader: "practice",
      size: 0,
      txCount: 0,
      output: "0",
      fees: "0",
      previousBlock: "",
      nextBlock: "",
      confirmations: 0,
      operationalCertificate: "",
      VRFKey: "",
      height: s.snapshot.tip.block + s.applied.length,
    };
  }

  /** A transaction this ledger applied; others are not found. */
  async fetchTxInfo(hash: string): Promise<TransactionInfo> {
    const t = this.state.applied.find((x) => x.hash === hash);
    if (!t) throw new PracticeNotFound(`transaction ${hash}`);
    return {
      index: 0,
      block: t.hash,
      hash: t.hash,
      slot: String(t.slot),
      fees: "0",
      size: t.cbor.length / 2,
      deposit: "0",
      invalidBefore: "",
      invalidAfter: "",
      inputs: [],
      outputs: core.getTransactionOutputs(t.cbor),
      blockHeight: this.state.snapshot.tip.block + this.state.applied.indexOf(t) + 1,
      blockTime: Math.floor(t.time / 1000),
      validContract: true,
    };
  }

  async awaitTransactionConfirmation(hash: string): Promise<boolean> {
    return this.state.applied.some((t) => t.hash === hash);
  }

  /** Circulating supply under a policy, by asset name. */
  supplyOf(policy: string): Map<string, bigint> {
    return new Map(this.state.supply.get(policy) ?? []);
  }

  /** The note the ledger keeps for a transaction: one it applied, or one the snapshot named. */
  private noteOf(hash: string): (PracticeTxNote & { cbor?: string }) | null {
    const t = this.state.applied.find((x) => x.hash === hash);
    if (t) return { time: t.time, lines: t.lines, cbor: t.cbor };
    return this.state.snapshot.txs[hash] ?? null;
  }

  /**
   * The Blockfrost-style reads the app makes: the tip, a policy's supply, a
   * transaction's time, CBOR and message, and the transaction that minted a
   * unit. Anything else is not found.
   */
  async get(url: string): Promise<unknown> {
    const [path, query = ""] = url.replace(/^\/+/, "").split("?");
    const parts = path!.split("/");
    if (path === "blocks/latest") {
      const b = await this.fetchLatestBlock();
      return { time: b.time, slot: Number(b.slot), height: b.height, hash: b.hash };
    }
    if (parts[0] === "assets" && parts[1] === "policy" && isHex(parts[2], 56)) {
      const page = Math.max(1, Number(new URLSearchParams(query).get("page") ?? "1") || 1);
      const rows = [...this.supplyOf(parts[2]!)]
        .filter(([, q]) => q > 0n)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([name, q]) => ({ asset: parts[2]! + name, quantity: q.toString() }));
      if (rows.length === 0 && page === 1) throw new PracticeNotFound(`policy ${parts[2]}`);
      return rows.slice((page - 1) * 100, page * 100);
    }
    if (parts[0] === "assets" && parts.length === 2 && isHex(parts[1]) && parts[1]!.length >= 56) {
      const tx = this.state.mints.get(parts[1]!);
      if (!tx) throw new PracticeNotFound(`asset ${parts[1]}`);
      return { asset: parts[1], policy_id: parts[1]!.slice(0, 56), asset_name: parts[1]!.slice(56), initial_mint_tx_hash: tx };
    }
    if (parts[0] === "txs" && isHex(parts[1], 64)) {
      const note = this.noteOf(parts[1]!);
      if (!note) throw new PracticeNotFound(`transaction ${parts[1]}`);
      if (parts.length === 2) return { hash: parts[1], block_time: note.time === null ? null : Math.floor(note.time / 1000) };
      if (parts[2] === "cbor" && parts.length === 3) {
        if (!note.cbor) throw new PracticeNotFound(`the CBOR of ${parts[1]}`);
        return { cbor: note.cbor };
      }
      if (parts[2] === "metadata" && parts.length === 3) {
        return note.lines ? [{ label: "674", json_metadata: { msg: note.lines } }] : [];
      }
    }
    throw new PracticeNotFound(url);
  }

  async fetchAddressTxs(): Promise<TransactionInfo[]> {
    throw unsupported("fetchAddressTxs");
  }
  async fetchAssetAddresses(): Promise<{ address: string; quantity: string }[]> {
    throw unsupported("fetchAssetAddresses");
  }
  async fetchAssetMetadata(): Promise<never> {
    throw unsupported("fetchAssetMetadata");
  }
  async fetchBlockInfo(): Promise<BlockInfo> {
    throw unsupported("fetchBlockInfo");
  }
  async fetchCollectionAssets(): Promise<{ assets: Asset[] }> {
    throw unsupported("fetchCollectionAssets");
  }
  async fetchGovernanceProposal(): Promise<never> {
    throw unsupported("fetchGovernanceProposal");
  }
}

// ---------------------------------------------------------------- the wallet

/** 32 random bytes as hex, from the platform's cryptographic source. */
export function randomKeyHex(): string {
  return bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
}

/**
 * A throwaway wallet on a practice ledger: one payment key, kept in memory,
 * one enterprise address. It answers what the app asks of a CIP-30 wallet.
 */
export class PracticeWallet {
  private constructor(
    private readonly ledger: PracticeLedger,
    private readonly signer: MeshWallet,
    readonly address: string,
    readonly pkh: string,
    private readonly networkId: 0 | 1,
  ) {}

  /** A wallet with a fresh key (or `sk`, 32 bytes hex) on `ledger`. */
  static async create(ledger: PracticeLedger, sk: string = randomKeyHex()): Promise<PracticeWallet> {
    if (!isHex(sk, 64)) throw new Error("A practice key is 32 bytes of hex");
    const networkId = ledger.network === "mainnet" ? 1 : 0;
    const signer = new MeshWallet({ networkId, key: { type: "cli", payment: "5820" + sk } });
    await signer.init();
    const address = signer.addresses.enterpriseAddressBech32;
    if (!address) throw new Error("The practice wallet has no address");
    return new PracticeWallet(ledger, signer, address, deserializeAddress(address).pubKeyHash, networkId);
  }

  async getUtxos(): Promise<UTxO[]> {
    // A UTxO carrying a reference script is never spent by the wallet (as walletFetcher does).
    return (await this.ledger.fetchAddressUTxOs(this.address)).filter((u) => !u.output.scriptRef);
  }
  async getCollateral(): Promise<UTxO[]> {
    return [];
  }
  async getNetworkId(): Promise<number> {
    return this.networkId;
  }
  async getChangeAddress(): Promise<string> {
    return this.address;
  }
  async getUsedAddresses(): Promise<string[]> {
    return [this.address];
  }
  async getUnusedAddresses(): Promise<string[]> {
    return [];
  }
  async getRewardAddresses(): Promise<string[]> {
    return [];
  }
  async getBalance(): Promise<Asset[]> {
    const total = new Map<string, bigint>();
    for (const u of await this.getUtxos()) {
      for (const a of u.output.amount) total.set(a.unit, (total.get(a.unit) ?? 0n) + BigInt(a.quantity));
    }
    return [...total].map(([unit, q]) => ({ unit, quantity: q.toString() }));
  }
  async getLovelace(): Promise<string> {
    return (await this.getBalance()).find((a) => a.unit === "lovelace")?.quantity ?? "0";
  }
  /** The witness set (`returnFullTx` false) or the signed transaction. */
  async signTx(tx: string, partialSign = true, returnFullTx = true): Promise<string> {
    return this.signer.signTx(tx, partialSign, returnFullTx);
  }
  async submitTx(tx: string): Promise<string> {
    return this.ledger.submitTx(tx);
  }
}
