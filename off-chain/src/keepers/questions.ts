// Questions the keepers can answer without deployments/<network>.questions.json.
//
// A market created with an ADA/USD question (the CLI's `market-create
// --ada-usd`, or the browser's create page) states its terms in the CIP-20
// message of its creation transaction; a proposal or a guardian's decision
// states them in its evidence. The transaction that last wrote a market UTxO
// is usually one of those, so its message names the question. A step without
// a message (a proposal anyone can build without one) hides the question
// there, so the transaction that minted the market's beacon, its creation, is
// read too. `questionInLines` rebuilds the question from the terms, in each
// version of the text, and one is used only when it hashes to the market's
// `question_hash`: a message cannot make a keeper answer a question the
// market did not commit to. For the same reason a question found once is good
// for every later round.
//
// A read the provider did not answer (undefined) is told apart from one that
// found no message (null): a question left unknown for want of an answer may
// be one the guardian must check, so it raises an alert; one the market's
// transactions do not name is not.
//
// `marketStep` reads one transaction of a market's history: the market UTxO
// it spent, the status it wrote and who paid for it. The guardian walks back
// with it to the evidence it needs once Kraken no longer serves the minute:
// its own veto's, or the proposal's.

import { createHash } from "node:crypto";

import { KoiosProvider } from "@meshsdk/core";

import type { ChainProvider } from "../node.js";
import {
  cip20Lines,
  decodeMarketDatum,
  type MarketUtxo,
  type QuestionDoc,
  questionInLines,
  questionText,
  type Status,
} from "../verdict/index.js";

/** Messages read so far, by transaction hash (a transaction never changes). */
const messages = new Map<string, string[] | null>();

/** The CIP-20 lines of a transaction, null when it has none, undefined when the provider cannot say. */
export async function txMessage(provider: ChainProvider | unknown, txHash: string): Promise<string[] | null | undefined> {
  if (messages.has(txHash)) return messages.get(txHash)!;
  let lines: string[] | null = null;
  try {
    if (provider instanceof KoiosProvider) {
      const rows = (await provider.post("tx_metadata", { _tx_hashes: [txHash] })) as Array<{ metadata?: unknown }>;
      lines = cip20Lines(Array.isArray(rows) ? (rows[0]?.metadata ?? null) : null);
    } else if (provider && typeof (provider as { get?: unknown }).get === "function") {
      lines = cip20Lines(await (provider as { get: (url: string) => Promise<unknown> }).get(`txs/${txHash}/metadata`));
    } else {
      return undefined;
    }
  } catch {
    // Not cached: a provider hiccup should not hide the question for good.
    return undefined;
  }
  messages.set(txHash, lines);
  return lines;
}

/** Minting transactions read so far, by asset unit (a beacon is minted once). */
const mints = new Map<string, string>();

/**
 * The earliest transaction that minted `unit` (for a market's beacon, its
 * creation): Blockfrost serves it as `initial_mint_tx_hash` of
 * assets/{unit}, Koios as `minting_tx_hash` of asset_info. Null when the
 * answer names none, undefined when the provider cannot say.
 */
export async function beaconMintTx(provider: ChainProvider | unknown, unit: string): Promise<string | null | undefined> {
  if (mints.has(unit)) return mints.get(unit)!;
  let tx: unknown = null;
  try {
    if (provider instanceof KoiosProvider) {
      const rows = (await provider.post("asset_info", { _asset_list: [[unit.slice(0, 56), unit.slice(56)]] })) as Array<{
        minting_tx_hash?: unknown;
      }>;
      tx = Array.isArray(rows) ? rows[0]?.minting_tx_hash : null;
    } else if (provider && typeof (provider as { get?: unknown }).get === "function") {
      const row = (await (provider as { get: (url: string) => Promise<unknown> }).get(`assets/${unit}`)) as {
        initial_mint_tx_hash?: unknown;
      } | null;
      tx = row?.initial_mint_tx_hash;
    } else {
      return undefined;
    }
  } catch {
    // Not cached, as for messages.
    return undefined;
  }
  if (typeof tx !== "string" || !/^[0-9a-f]{64}$/.test(tx)) return null;
  mints.set(unit, tx);
  return tx;
}

/** The question a message names for `m`: the version of it whose text hashes to the market's question hash. */
function questionFor(m: MarketUtxo, lines: string[] | null | undefined): QuestionDoc | null {
  const found = lines ? questionInLines(lines) : null;
  if (!found || found.marketId !== m.datum.marketId) return null;
  const hash = (q: QuestionDoc) => createHash("sha256").update(questionText(q)).digest("hex");
  return found.questions.find((q) => hash(q) === m.datum.questionHash) ?? null;
}

/**
 * `known`, plus the question of each market it lacks that the message of
 * its last transaction, or else of its beacon's minting transaction
 * (`mintTx`), names and that hashes to the market's question hash.
 * Questions in `found` (from earlier rounds) are used without reading the
 * chain, and new ones are added to it. The question hash of a market left
 * without a question because a read got no answer goes to `unanswered`.
 */
export async function withChainQuestions(
  markets: MarketUtxo[],
  known: Map<string, QuestionDoc>,
  read: (txHash: string) => Promise<string[] | null | undefined>,
  opts: {
    mintTx?: (m: MarketUtxo) => Promise<string | null | undefined>;
    found?: Map<string, QuestionDoc>;
    unanswered?: Set<string>;
  } = {},
): Promise<Map<string, QuestionDoc>> {
  const out = new Map(known);
  for (const [h, q] of opts.found ?? []) if (!out.has(h)) out.set(h, q);
  for (const m of markets) {
    const want = m.datum.questionHash;
    if (out.has(want)) continue;
    const last = m.utxo.input.txHash;
    const lines = await read(last);
    let silent = lines === undefined;
    let q = questionFor(m, lines);
    if (!q && opts.mintTx) {
      const created = await opts.mintTx(m);
      if (created === undefined) silent = true;
      if (created && created !== last) {
        const more = await read(created);
        if (more === undefined) silent = true;
        q = questionFor(m, more);
      }
    }
    if (!q) {
      if (silent) opts.unanswered?.add(want);
      continue;
    }
    opts.unanswered?.delete(want);
    out.set(want, q);
    opts.found?.set(want, q);
  }
  return out;
}

/** One transaction of a market's history, as a walk back through it needs it. */
export type MarketStep = {
  /** The transaction that wrote the market UTxO this one spent; null when it spent none (the market's creation). */
  previous: string | null;
  /** The status this transaction wrote the market with; null when it wrote no market (it retired it) or the datum does not decode. */
  status: Status["kind"] | null;
  /** The addresses of the outputs it spent, collateral and reference inputs aside: who paid for it. */
  payers: string[];
};

/** Steps read so far, by transaction hash and beacon (a transaction never changes). */
const steps = new Map<string, MarketStep>();

type Row = { txHash?: unknown; address: unknown; units: unknown[]; datum: unknown };

/**
 * One transaction of the market whose beacon is `beacon` (the outcome policy
 * and the market id), or undefined when the provider cannot say: Blockfrost
 * serves its inputs and outputs as txs/{hash}/utxos, Koios as tx_info.
 */
export async function marketStep(provider: ChainProvider | unknown, txHash: string, beacon: string): Promise<MarketStep | undefined> {
  const key = `${txHash}:${beacon}`;
  if (steps.has(key)) return steps.get(key)!;
  let inputs: Row[];
  let outputs: Row[];
  try {
    if (provider instanceof KoiosProvider) {
      type KoiosRow = {
        tx_hash?: unknown;
        payment_addr?: { bech32?: unknown };
        asset_list?: { policy_id?: unknown; asset_name?: unknown }[];
        inline_datum?: { bytes?: unknown } | null;
      };
      const rows = (await provider.post("tx_info", { _tx_hashes: [txHash], _inputs: true, _assets: true, _scripts: true })) as Array<{
        inputs?: KoiosRow[];
        outputs?: KoiosRow[];
      }>;
      const tx = Array.isArray(rows) ? rows[0] : undefined;
      if (!tx || !Array.isArray(tx.inputs) || !Array.isArray(tx.outputs)) return undefined;
      // Koios lists collateral and reference inputs apart from `inputs`.
      const row = (r: KoiosRow): Row => ({
        txHash: r.tx_hash,
        address: r.payment_addr?.bech32,
        units: (r.asset_list ?? []).map((a) => `${a.policy_id ?? ""}${a.asset_name ?? ""}`),
        datum: r.inline_datum?.bytes ?? null,
      });
      inputs = tx.inputs.map(row);
      outputs = tx.outputs.map(row);
    } else if (provider && typeof (provider as { get?: unknown }).get === "function") {
      type BlockfrostRow = {
        tx_hash?: unknown;
        address?: unknown;
        amount?: { unit?: unknown }[];
        inline_datum?: unknown;
        collateral?: unknown;
        reference?: unknown;
      };
      const utxos = (await (provider as { get: (url: string) => Promise<unknown> }).get(`txs/${txHash}/utxos`)) as {
        inputs?: BlockfrostRow[];
        outputs?: BlockfrostRow[];
      } | null;
      if (!utxos || !Array.isArray(utxos.inputs) || !Array.isArray(utxos.outputs)) return undefined;
      const row = (r: BlockfrostRow): Row => ({
        txHash: r.tx_hash,
        address: r.address,
        units: (r.amount ?? []).map((a) => a.unit),
        datum: r.inline_datum ?? null,
      });
      inputs = utxos.inputs.filter((r) => r.collateral !== true && r.reference !== true).map(row);
      outputs = utxos.outputs.filter((r) => r.collateral !== true).map(row);
    } else {
      return undefined;
    }
  } catch {
    // Not cached, as for messages.
    return undefined;
  }
  const spent = inputs.find((r) => r.units.includes(beacon));
  const written = outputs.find((r) => r.units.includes(beacon));
  let status: MarketStep["status"] = null;
  if (written && typeof written.datum === "string") {
    try {
      status = decodeMarketDatum(written.datum).status.kind;
    } catch {
      // Not a market datum: no status.
    }
  }
  const previous = typeof spent?.txHash === "string" && /^[0-9a-f]{64}$/.test(spent.txHash) ? spent.txHash : null;
  const payers = [...new Set(inputs.map((r) => r.address).filter((a): a is string => typeof a === "string"))];
  const step = { previous, status, payers };
  steps.set(key, step);
  return step;
}

/**
 * The addresses whose outputs a transaction spent (who paid for it), or
 * undefined when the provider cannot say. The hosted keeper refunds a vote's
 * ada to the address its staker paid from (`daoRound`'s `refundTo`).
 */
export async function txPayers(provider: ChainProvider | unknown, txHash: string): Promise<string[] | undefined> {
  // No beacon: only the inputs are read (a market step's status and previous stay empty).
  return (await marketStep(provider, txHash, ""))?.payers;
}
