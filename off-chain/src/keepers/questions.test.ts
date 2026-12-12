// A keeper finds the question of a market created elsewhere from the
// market transaction's CIP-20 message, or its creation's, and only when the
// market committed to it. A lookup the provider did not answer is told apart
// from one that found nothing. And one step of a market's history is read
// from Blockfrost's or Koios's answer.

import { createHash } from "node:crypto";

import { KoiosProvider, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  adaUsdQuestion,
  creationLines,
  type MarketDatum,
  marketDatumToData,
  type MarketUtxo,
  type QuestionDoc,
  questionText,
} from "../verdict/index.js";
import { beaconMintTx, marketStep, withChainQuestions } from "./questions.js";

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

  it("finds a market that hashed the version of the question that names open disputes", async () => {
    const id = "aa".repeat(32);
    const v2 = adaUsdQuestion("0.1240", t, "dispute");
    const v2Hash = sha256(questionText(v2));
    expect(v2Hash).not.toBe(hash); // the second version is another text, so another hash
    const lines = creationLines({ marketId: id, questionHash: v2Hash, terms: { threshold: "0.1240", observeAt: t } });
    const out = await withChainQuestions([market(id, v2Hash, "01".repeat(32))], new Map(), async () => lines);
    expect(out.get(v2Hash)).toEqual(v2);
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
    expect(await beaconMintTx(blockfrost, unit)).toBeUndefined();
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

describe("a lookup the provider did not answer", () => {
  const id = "aa".repeat(32);
  const created = "0c".repeat(32);
  const proposal = "0d".repeat(32);
  const lines = creationLines({ marketId: id, questionHash: hash, terms: { threshold: "0.1240", observeAt: t } });

  it("names the question hash in `unanswered`; a lookup that found no message does not", async () => {
    const m = market(id, hash, proposal);
    const mintTx = async () => created;
    // Every read found no message: settled, nothing to name.
    const settled = new Set<string>();
    expect((await withChainQuestions([m], new Map(), async () => null, { mintTx, unanswered: settled })).size).toBe(0);
    expect(settled.size).toBe(0);
    // The proposal's read got no answer, or the creation's, or which transaction minted the beacon.
    const reads: [string, (h: string) => Promise<string[] | null | undefined>, () => Promise<string | null | undefined>][] = [
      ["the proposal", async (h) => (h === proposal ? undefined : null), mintTx],
      ["the creation", async (h) => (h === created ? undefined : null), mintTx],
      ["the beacon's mint", async () => null, async () => undefined],
    ];
    for (const [what, read, mint] of reads) {
      const unanswered = new Set<string>();
      expect((await withChainQuestions([m], new Map(), read, { mintTx: mint, unanswered })).size, what).toBe(0);
      expect([what, ...unanswered]).toEqual([what, hash]);
    }
    // Found once the provider answers: no longer named.
    const unanswered = new Set([hash]);
    const out = await withChainQuestions([m], new Map(), async (h) => (h === created ? lines : null), { mintTx, unanswered });
    expect(out.get(hash)).toEqual(q);
    expect(unanswered.size).toBe(0);
  });
});

describe("one step of a market's history", () => {
  const policy = "ab".repeat(28);
  const beacon = policy + "cd".repeat(32);
  const prev = "0e".repeat(32);
  const tx = "0f".repeat(32);
  const key = { kind: "key" as const, hash: "aa".repeat(28) };
  const datum: MarketDatum = {
    marketId: "cd".repeat(32),
    questionHash: hash,
    collateral: { policy: "ab".repeat(28), name: "74555344" },
    unit: 1_000_000n,
    cutoff: t,
    resolveAfter: t,
    resolutionTimeout: t + 600_000,
    challengeWindow: 60_000,
    claimDeadline: t + 7_200_000,
    resolver: { kind: "single", credential: key },
    guardian: { kind: "script", hash: "bb".repeat(28) },
    mintFeeBps: 50,
    creatorShareBps: 3000,
    feeAddress: { payment: key, stake: null },
    creator: { payment: key, stake: null },
    status: { kind: "Proposed", outcome: "No", finalizeAfter: t + 180_000 },
  };
  const proposed = serializeData(marketDatumToData(datum), "Mesh");

  it("reads the market input it spent, the status it wrote and who paid, from Blockfrost and from Koios", async () => {
    const payer = "addr_test1vpayer";
    const bf = {
      get: async (url: string) => {
        expect(url).toBe(`txs/${tx}/utxos`);
        return {
          hash: tx,
          inputs: [
            { tx_hash: "01".repeat(32), address: "addr_test1vcollateral", amount: [{ unit: "lovelace" }], collateral: true, reference: false },
            { tx_hash: "02".repeat(32), address: "addr_test1vreference", amount: [{ unit: beacon }], collateral: false, reference: true },
            { tx_hash: prev, address: "addr_test1wmarket", amount: [{ unit: "lovelace" }, { unit: beacon }], collateral: false, reference: false },
            { tx_hash: "03".repeat(32), address: payer, amount: [{ unit: "lovelace" }], collateral: false, reference: false },
          ],
          outputs: [
            { address: "addr_test1wmarket", amount: [{ unit: "lovelace" }, { unit: beacon }], inline_datum: proposed, collateral: false },
            { address: "addr_test1vcollateral", amount: [{ unit: "lovelace" }], inline_datum: null, collateral: true },
          ],
        };
      },
    };
    expect(await marketStep(bf, tx, beacon)).toEqual({ previous: prev, status: "Proposed", payers: ["addr_test1wmarket", payer] });

    const koios = new KoiosProvider("preprod");
    const bodies: unknown[] = [];
    const asset = (unit: string) => ({ policy_id: unit.slice(0, 56), asset_name: unit.slice(56) });
    Object.assign(koios, {
      post: async (url: string, body: unknown) => {
        bodies.push([url, body]);
        return [
          {
            tx_hash: "10".repeat(32),
            inputs: [
              { tx_hash: prev, payment_addr: { bech32: "addr_test1wmarket" }, asset_list: [asset(beacon)] },
              { tx_hash: "04".repeat(32), payment_addr: { bech32: payer }, asset_list: [] },
            ],
            // A datum that does not decode as a market: no status, but the step is read.
            outputs: [{ payment_addr: { bech32: "addr_test1wmarket" }, asset_list: [asset(beacon)], inline_datum: { bytes: "00" } }],
          },
        ];
      },
    });
    expect(await marketStep(koios, "10".repeat(32), beacon)).toEqual({ previous: prev, status: null, payers: ["addr_test1wmarket", payer] });
    expect(bodies).toEqual([["tx_info", { _tx_hashes: ["10".repeat(32)], _inputs: true, _assets: true, _scripts: true }]]);
  });

  it("is undefined, and not kept, when the provider does not answer; the market's creation spent no market", async () => {
    let down = true;
    const bf = {
      get: async () => {
        if (down) throw new Error("Request failed with status code 500");
        return { inputs: [{ tx_hash: "05".repeat(32), address: "addr_test1vpayer", amount: [{ unit: "lovelace" }] }], outputs: [] };
      },
    };
    const created = "11".repeat(32);
    expect(await marketStep(bf, created, beacon)).toBeUndefined();
    down = false;
    expect(await marketStep(bf, created, beacon)).toEqual({ previous: null, status: null, payers: ["addr_test1vpayer"] });
  });
});
