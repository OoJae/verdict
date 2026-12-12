// Questions the keepers can answer without deployments/<network>.questions.json.
//
// A market created with an ADA/USD question (the CLI's `market-create
// --ada-usd`, or the browser's create page) states its terms in the CIP-20
// message of its creation transaction; a proposal or a guardian's decision
// states them in its evidence. The transaction that last wrote a market UTxO
// is usually one of those, so its message names the question. A step without
// a message (a proposal anyone can build without one) hides the question
// there, so the transaction that minted the market's beacon, its creation, is
// read too. `questionInLines` rebuilds the question from the terms, and it is
// used only when its text hashes to the market's `question_hash`: a message
// cannot make a keeper answer a question the market did not commit to. For
// the same reason a question found once is good for every later round.

import { createHash } from "node:crypto";

import { KoiosProvider } from "@meshsdk/core";

import type { ChainProvider } from "../node.js";
import { cip20Lines, type MarketUtxo, type QuestionDoc, questionInLines, questionText } from "../verdict/index.js";

/** Messages read so far, by transaction hash (a transaction never changes). */
const messages = new Map<string, string[] | null>();

/** The CIP-20 lines of a transaction, or null when it has none or the provider cannot say. */
export async function txMessage(provider: ChainProvider | unknown, txHash: string): Promise<string[] | null> {
  if (messages.has(txHash)) return messages.get(txHash)!;
  let lines: string[] | null = null;
  try {
    if (provider instanceof KoiosProvider) {
      const rows = (await provider.post("tx_metadata", { _tx_hashes: [txHash] })) as Array<{ metadata?: unknown }>;
      lines = cip20Lines(Array.isArray(rows) ? (rows[0]?.metadata ?? null) : null);
    } else if (provider && typeof (provider as { get?: unknown }).get === "function") {
      lines = cip20Lines(await (provider as { get: (url: string) => Promise<unknown> }).get(`txs/${txHash}/metadata`));
    } else {
      return null;
    }
  } catch {
    // Not cached: a provider hiccup should not hide the question for good.
    return null;
  }
  messages.set(txHash, lines);
  return lines;
}

/** Minting transactions read so far, by asset unit (a beacon is minted once). */
const mints = new Map<string, string>();

/**
 * The transaction that first minted `unit` (for a market's beacon, its
 * creation), or null when the provider cannot say: Blockfrost serves it as
 * `initial_mint_tx_hash` of assets/{unit}, Koios as `minting_tx_hash` of
 * asset_info.
 */
export async function beaconMintTx(provider: ChainProvider | unknown, unit: string): Promise<string | null> {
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
    }
  } catch {
    // Not cached, as for messages.
    return null;
  }
  if (typeof tx !== "string" || !/^[0-9a-f]{64}$/.test(tx)) return null;
  mints.set(unit, tx);
  return tx;
}

/** The question a message names for `m`, when its text hashes to the market's question hash. */
function questionFor(m: MarketUtxo, lines: string[] | null): QuestionDoc | null {
  const found = lines ? questionInLines(lines) : null;
  if (!found || found.marketId !== m.datum.marketId) return null;
  return createHash("sha256").update(questionText(found.question)).digest("hex") === m.datum.questionHash ? found.question : null;
}

/**
 * `known`, plus the question of each market it lacks that the message of
 * its last transaction, or else of its beacon's minting transaction
 * (`mintTx`), names and that hashes to the market's question hash.
 * Questions in `found` (from earlier rounds) are used without reading the
 * chain, and new ones are added to it.
 */
export async function withChainQuestions(
  markets: MarketUtxo[],
  known: Map<string, QuestionDoc>,
  read: (txHash: string) => Promise<string[] | null>,
  opts: { mintTx?: (m: MarketUtxo) => Promise<string | null>; found?: Map<string, QuestionDoc> } = {},
): Promise<Map<string, QuestionDoc>> {
  const out = new Map(known);
  for (const [h, q] of opts.found ?? []) if (!out.has(h)) out.set(h, q);
  for (const m of markets) {
    const want = m.datum.questionHash;
    if (out.has(want)) continue;
    const last = m.utxo.input.txHash;
    let q = questionFor(m, await read(last));
    if (!q && opts.mintTx) {
      const created = await opts.mintTx(m);
      if (created && created !== last) q = questionFor(m, await read(created));
    }
    if (!q) continue;
    out.set(want, q);
    opts.found?.set(want, q);
  }
  return out;
}
