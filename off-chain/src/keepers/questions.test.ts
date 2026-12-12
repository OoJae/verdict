// A keeper finds the question of a market created elsewhere from the
// market transaction's CIP-20 message, or its creation's, and only when the
// market committed to it.

import { createHash } from "node:crypto";

import { KoiosProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { adaUsdQuestion, creationLines, type MarketUtxo, type QuestionDoc, questionText } from "../verdict/index.js";
import { beaconMintTx, withChainQuestions } from "./questions.js";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const t = Date.parse("2026-12-11T18:30:00Z");
const q = adaUsdQuestion("0.1240", t);
const hash = sha256(questionText(q));

function market(marketId: string, questionHash: string, txHash: string): MarketUtxo {
  return {
    utxo: { input: { txHash, outputIndex: 0 }, output: { address: "", amount: [] } },
    datum: { marketId, questionHash } as MarketUtxo["datum"],
  };
}

describe("questions from the chain", () => {
  it("adds a question that the market's transaction names and its hash confirms", async () => {
    const id = "aa".repeat(32);
    const msgs: Record<string, string[]> = {
      ["01".repeat(32)]: creationLines({ marketId: id, questionHash: hash, terms: { threshold: "0.1240", observeAt: t } }),
    };
    const out = await withChainQuestions([market(id, hash, "01".repeat(32))], new Map(), async (h) => msgs[h] ?? null);
    expect(out.get(hash)).toEqual(q);
  });

  it("ignores a message about another market, or whose terms the market did not commit to", async () => {
    const id = "aa".repeat(32);
    const other = creationLines({ marketId: "bb".repeat(32), questionHash: hash, terms: { threshold: "0.1240", observeAt: t } });
    // The same terms written differently (0.124) are another question text, so another hash.
    const reworded = creationLines({ marketId: id, questionHash: hash, terms: { threshold: "0.124", observeAt: t } });
    for (const lines of [other, reworded]) {
      const out = await withChainQuestions([market(id, hash, "02".repeat(32))], new Map(), async () => lines);
      expect(out.size).toBe(0);
    }
  });

  it("keeps the listed questions and does not read the chain for them", async () => {
    const listed = new Map<string, QuestionDoc>([[hash, q]]);
    let reads = 0;
    const out = await withChainQuestions([market("aa".repeat(32), hash, "03".repeat(32))], listed, async () => {
      reads++;
      return null;
    });
    expect(out.get(hash)).toEqual(q);
    expect(reads).toBe(0);
  });
});

describe("questions from the market's creation", () => {
  const id = "aa".repeat(32);
  const created = "0c".repeat(32);
  const proposal = "0d".repeat(32);
  const msgs: Record<string, string[]> = {
    [created]: creationLines({ marketId: id, questionHash: hash, terms: { threshold: "0.1240", observeAt: t } }),
  };
  const read = async (h: string) => msgs[h] ?? null;

  it("reads the beacon's minting transaction when the last transaction carries no message", async () => {
    // The market was last written by a proposal without a message.
    const m = market(id, hash, proposal);
    expect((await withChainQuestions([m], new Map(), read)).size).toBe(0);
    const mintTx = async (x: MarketUtxo) => (x.datum.marketId === id ? created : null);
    expect((await withChainQuestions([m], new Map(), read, { mintTx })).get(hash)).toEqual(q);
  });

  it("keeps a question found in an earlier round, without reading the chain again", async () => {
    const found = new Map<string, QuestionDoc>();
    await withChainQuestions([market(id, hash, created)], new Map(), read, { found });
    expect(found.get(hash)).toEqual(q);
    let reads = 0;
    const out = await withChainQuestions([market(id, hash, proposal)], new Map(), async () => (reads++, null), { found });
    expect(out.get(hash)).toEqual(q);
    expect(reads).toBe(0);
  });

  it("asks Blockfrost and Koios which transaction minted a beacon, and does not keep a failed answer", async () => {
    const policy = "ab".repeat(28);
    const unit = policy + "cd".repeat(32);
    const urls: string[] = [];
    let down = true;
    const blockfrost = {
      get: async (url: string) => {
        urls.push(url);
        if (down) throw new Error("Request failed with status code 500");
        return { asset: unit, initial_mint_tx_hash: created };
      },
    };
    expect(await beaconMintTx(blockfrost, unit)).toBeNull();
    down = false;
    expect(await beaconMintTx(blockfrost, unit)).toBe(created);
    expect(await beaconMintTx(blockfrost, unit)).toBe(created);
    expect(urls).toEqual([`assets/${unit}`, `assets/${unit}`]);

    const koios = new KoiosProvider("preprod");
    const bodies: unknown[] = [];
    Object.assign(koios, {
      post: async (url: string, body: unknown) => {
        bodies.push([url, body]);
        return [{ policy_id: policy, asset_name: "ee".repeat(32), minting_tx_hash: proposal }];
      },
    });
    const other = policy + "ee".repeat(32);
    expect(await beaconMintTx(koios, other)).toBe(proposal);
    expect(bodies).toEqual([["asset_info", { _asset_list: [[policy, "ee".repeat(32)]] }]]);
  });
});
