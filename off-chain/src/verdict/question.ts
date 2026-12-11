// What a market's `question_hash` commits to (C4: 32 bytes, the SHA-256 of
// this text). Browser-safe: hashing is left to the caller (node:crypto in the
// CLI, crypto.subtle in the frontend), so both sides hash the same string.

/** A market's question: the title plus the terms a resolver must follow. */
export type QuestionDoc = {
  title: string;
  description: string;
  /** Where the answer is read, in order of authority. */
  sources: string[];
  /** When the market resolves Void instead of Yes or No. */
  voidRule: string;
};

/**
 * The exact text a market's question hash is the SHA-256 of. A plain question
 * is its own text. A document is its canonical JSON (these four keys, in this
 * order, no whitespace), so its sources and void rule are committed on chain
 * together with the title and cannot be reworded after the market opens.
 */
export function questionText(q: string | QuestionDoc): string {
  if (typeof q === "string") return q;
  return JSON.stringify({
    title: q.title,
    description: q.description,
    sources: q.sources,
    voidRule: q.voidRule,
  });
}
