// Questions the keepers can answer without deployments/<network>.questions.json.
//
// A market created with an ADA/USD question (the CLI's `market-create
// --ada-usd`, or the browser's create page) states its terms in the CIP-20
// message of its creation transaction; a proposal or a guardian's decision
// states them in its evidence. The transaction that last wrote a market UTxO
// is one of those, so its message names the question. `questionInLines`
// rebuilds the question from the terms, and it is used only when its text
// hashes to the market's `question_hash`: a message cannot make a keeper
// answer a question the market did not commit to.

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

/**
 * `known`, plus the question of each market it lacks whose last transaction's
 * message names it and whose text hashes to the market's question hash.
 */
export async function withChainQuestions(
  markets: MarketUtxo[],
  known: Map<string, QuestionDoc>,
  read: (txHash: string) => Promise<string[] | null>,
): Promise<Map<string, QuestionDoc>> {
  const out = new Map(known);
  for (const m of markets) {
    const want = m.datum.questionHash;
    if (out.has(want)) continue;
    const lines = await read(m.utxo.input.txHash);
    const found = lines ? questionInLines(lines) : null;
    if (!found || found.marketId !== m.datum.marketId) continue;
    if (createHash("sha256").update(questionText(found.question)).digest("hex") === want) out.set(want, found.question);
  }
  return out;
}
