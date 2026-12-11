// Market questions. A market datum stores only `question_hash`, the SHA-256
// of the question text: a plain question (`just market-create "<question>"`)
// or a document's canonical JSON (`questionText` in the SDK), so a document's
// sources and void rule are committed on chain with its title. The texts are
// listed in deployments/<network>.questions.json (written by market-create and
// stage-demo) as strings or { title, description, sources, voidRule }. A listed
// question is shown only for the market whose hash it reproduces.

import { questionText } from "verdict-off-chain";

import type { QuestionDoc } from "../types";

export type QuestionEntry = string | Partial<QuestionDoc> & { title: string };

export function questionDocOf(e: QuestionEntry): QuestionDoc {
  if (typeof e === "string") return { title: e, description: "", sources: [], voidRule: "" };
  return {
    title: e.title,
    description: e.description ?? "",
    sources: Array.isArray(e.sources) ? e.sources.map(String) : [],
    voidRule: e.voidRule ?? "",
  };
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Question documents by the SHA-256 (hex) of the text a market hashes: a
 * string entry as is, a document entry as its canonical JSON. Malformed
 * entries are skipped.
 */
export async function questionIndex(entries: unknown): Promise<Map<string, QuestionDoc>> {
  const out = new Map<string, QuestionDoc>();
  if (!Array.isArray(entries)) return out;
  for (const e of entries) {
    const ok = typeof e === "string" || (typeof e === "object" && e !== null && typeof (e as { title?: unknown }).title === "string");
    if (!ok) continue;
    const doc = questionDocOf(e as QuestionEntry);
    out.set(await sha256Hex(typeof e === "string" ? e : questionText(doc)), doc);
  }
  return out;
}
