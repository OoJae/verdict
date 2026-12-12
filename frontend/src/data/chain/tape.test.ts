// The trade tape's data layer on recorded preprod answers (spec §12).
// fixtures/tape-*-koios.json were recorded from public Koios with
// scripts/record-tape.mjs (trimmed to what the tape reads); the Blockfrost
// answers are rebuilt from the same transactions in Blockfrost's shape. The
// SDK's own suite (off-chain/src/verdict/tape.test.ts) runs a whole market
// life on the TxEmulator through both shapes.

import { describe, expect, it } from "vitest";
import { decodeMarketDatum, type MarketDatum, readTape, type TapeEvent } from "verdict-off-chain";

import { deployment } from "../../deployments";
import { scriptsFor } from "./scripts";
import { readMarketTape, TAPE_LIST_TTL_MS, tapeSource, type TapeProvider } from "./tape";

type KoiosUtxo = {
  payment_addr: { bech32: string };
  tx_hash: string;
  tx_index: number;
  value: string;
  inline_datum: { bytes: string } | null;
  asset_list: { policy_id: string; asset_name: string; quantity: string }[];
};
type KoiosTx = { tx_hash: string; tx_timestamp: number; inputs: KoiosUtxo[]; outputs: KoiosUtxo[]; assets_minted: unknown[] };
type Fixture = {
  marketId: string;
  units: { beacon: string; yes: string; no: string };
  lists: Record<"beacon" | "yes" | "no", { tx_hash: string; block_time: number }[]>;
  txs: Record<string, KoiosTx>;
};

const fixtures = import.meta.glob<Fixture>("./fixtures/tape-*-koios.json", { eager: true, import: "default" });
const fixture = (label: string) => {
  const f = fixtures[`./fixtures/tape-${label}-koios.json`];
  if (!f) throw new Error(`missing fixture ${label}`);
  return f;
};

const { scripts } = scriptsFor(deployment!);

/** The market as its newest beacon transaction left it. */
function marketOf(f: Fixture): MarketDatum {
  for (const { tx_hash } of f.lists.beacon) {
    const out = f.txs[tx_hash]?.outputs.find((o) => o.asset_list.some((a) => a.policy_id + a.asset_name === f.units.beacon));
    if (out?.inline_datum) return decodeMarketDatum(out.inline_datum.bytes);
  }
  throw new Error("no beacon output in the fixture");
}

type Calls = { gets: string[]; posts: { url: string; body: { _tx_hashes: string[] } }[] };

/** Koios as recorded: asset_txs pages with limit and offset, tx_info by hash. */
function koios(f: Fixture): TapeProvider & { calls: Calls } {
  const calls: Calls = { gets: [], posts: [] };
  const byUnit = new Map(Object.entries(f.units).map(([k, unit]) => [unit, f.lists[k as keyof Fixture["lists"]]]));
  return {
    calls,
    async get(url) {
      calls.gets.push(url);
      const u = new URL(url, "http://koios/");
      expect(u.pathname).toBe("/asset_txs");
      expect(u.searchParams.get("_history")).toBe("true");
      expect(u.searchParams.get("order")).toBe("block_height.desc");
      const rows = byUnit.get(u.searchParams.get("_asset_policy")! + u.searchParams.get("_asset_name")!) ?? [];
      const offset = Number(u.searchParams.get("offset"));
      return structuredClone(rows.slice(offset, offset + Number(u.searchParams.get("limit"))));
    },
    async post(url, body) {
      const b = body as { _tx_hashes: string[]; _inputs: boolean; _assets: boolean };
      calls.posts.push({ url, body: b });
      expect(url).toBe("tx_info");
      expect([b._inputs, b._assets]).toEqual([true, true]);
      expect(JSON.stringify(body).length).toBeLessThanOrEqual(1000);
      return structuredClone(b._tx_hashes.map((h) => f.txs[h]).filter(Boolean));
    },
  };
}

/** The same chain in Blockfrost's answers; a unit never minted is a 404, as Blockfrost answers it. */
function blockfrost(f: Fixture): TapeProvider & { gets: string[] } {
  const gets: string[] = [];
  const byUnit = new Map(Object.entries(f.units).map(([k, unit]) => [unit, f.lists[k as keyof Fixture["lists"]]]));
  const amount = (o: KoiosUtxo) => [{ unit: "lovelace", quantity: o.value }, ...o.asset_list.map((a) => ({ unit: a.policy_id + a.asset_name, quantity: a.quantity }))];
  return {
    gets,
    async get(url) {
      gets.push(url);
      const list = /^assets\/([0-9a-f]+)\/transactions\?page=(\d+)&count=(\d+)&order=desc$/.exec(url);
      if (list) {
        const rows = byUnit.get(list[1]!) ?? [];
        if (rows.length === 0) throw Object.assign(new Error("Request failed with status code 404"), { response: { status: 404 } });
        const n = Number(list[3]);
        return rows.slice((Number(list[2]) - 1) * n, Number(list[2]) * n).map((r, i) => ({ tx_hash: r.tx_hash, tx_index: i, block_height: 1, block_time: r.block_time }));
      }
      const utxos = /^txs\/([0-9a-f]{64})\/utxos$/.exec(url);
      if (utxos) {
        const t = f.txs[utxos[1]!]!;
        return {
          hash: t.tx_hash,
          inputs: t.inputs.map((o) => ({ address: o.payment_addr.bech32, amount: amount(o), tx_hash: o.tx_hash, output_index: o.tx_index, inline_datum: o.inline_datum?.bytes ?? null, collateral: false, reference: false })),
          outputs: t.outputs.map((o) => ({ address: o.payment_addr.bech32, amount: amount(o), output_index: o.tx_index, inline_datum: o.inline_datum?.bytes ?? null, collateral: false })),
        };
      }
      throw new Error(`unexpected ${url}`);
    },
  };
}

/** Every page, oldest page last. */
async function allPages(p: TapeProvider, kind: "koios" | "blockfrost", md: MarketDatum, now: number) {
  const events: TapeEvent[] = [];
  const pages: { lists: number; txs: number }[] = [];
  let cursor = null;
  do {
    const page = await readMarketTape(p, kind, scripts, md, { cursor, now });
    events.push(...page.events);
    pages.push(page.requests);
    cursor = page.cursor;
  } while (cursor && pages.length < 20);
  return { events, pages, cursor };
}

describe("trade tape on recorded preprod answers", () => {
  const open = fixture("m-open");
  const md = marketOf(open);
  const now = Date.UTC(2026, 11, 12, 12);

  it("M-OPEN: the fills of the published walk-through, at their prices", async () => {
    expect(md.marketId).toBe(open.marketId);
    const { events, cursor } = await allPages(koios(open), "koios", md, now);
    expect(cursor).toBeNull();
    const at = (prefix: string) => events.filter((e) => e.txHash?.startsWith(prefix));
    // Alice buys 3 YES by minting 3 sets and selling the NO into Bob's bid at 0.66.
    expect(at("4e09f1bd").map(({ kind, side, taker, qty, price, pct, yesPct }) => ({ kind, side, taker, qty, price, pct, yesPct }))).toEqual([
      { kind: "mint", qty: 3n, side: undefined, taker: undefined, price: undefined, pct: undefined, yesPct: undefined },
      { kind: "fill", side: "No", taker: "sell", qty: 3n, price: 660_000n, pct: 66, yesPct: 34 },
    ]);
    expect(at("4e09f1bd")[0]!.collateral).toBe(3_015_000n);
    // Alice sells 2 NO into the market maker's bid at 0.63, a partial fill.
    expect(at("dddd50f5")).toMatchObject([{ kind: "fill", side: "No", taker: "sell", qty: 2n, price: 630_000n, pct: 63, yesPct: 37, collateral: 1_260_000n }]);
    // The quote and Bob's cancel move tokens but trade nothing; the market was created once.
    expect(at("9bc17870")).toEqual([]);
    expect(at("d45077e4")).toEqual([]);
    expect(events.filter((e) => e.kind === "create").map((e) => e.txHash)).toEqual([open.lists.beacon[0]!.tx_hash]);
    expect(events.at(-1)!.kind).toBe("create");
    // Newest to oldest, and every fill priced inside (0, 100).
    for (let i = 1; i < events.length; i++) expect(events[i - 1]!.time).toBeGreaterThanOrEqual(events[i]!.time);
    for (const e of events.filter((x) => x.kind === "fill")) expect(e.pct! > 0 && e.pct! < 100).toBe(true);
  });

  it("stays within its budget per page, and reads nothing twice", async () => {
    const p = koios(open);
    const opening = await readMarketTape(p, "koios", scripts, md, { now, pages: 1 });
    expect(opening.requests.lists).toBeLessThanOrEqual(3);
    expect(opening.requests.txs).toBeLessThanOrEqual(12);
    expect(p.calls.gets).toHaveLength(opening.requests.lists);
    expect(p.calls.posts.length).toBeLessThanOrEqual(2);
    expect(opening.cursor).not.toBeNull();
    // The same page again, inside the list's 20 seconds: no request at all.
    await readMarketTape(p, "koios", scripts, md, { now: now + TAPE_LIST_TTL_MS / 2, pages: 1 });
    expect(p.calls.gets).toHaveLength(opening.requests.lists);
    expect(p.calls.posts.length).toBeLessThanOrEqual(2);
    // Every page of the market, then all of them again: the transactions are read once.
    const before = p.calls.posts.flatMap((x) => x.body._tx_hashes).length;
    const { pages } = await allPages(p, "koios", md, now);
    for (const r of pages) expect(r.lists <= 6 && r.txs <= 24).toBe(true);
    const read = p.calls.posts.flatMap((x) => x.body._tx_hashes);
    expect(new Set(read).size).toBe(read.length);
    expect(read.length - before).toBeLessThanOrEqual(Object.keys(open.txs).length);
  });

  it("reads the same tape through Blockfrost's answers, one request per transaction", async () => {
    const k = await allPages(koios(open), "koios", md, now);
    const p = blockfrost(open);
    const b = await allPages(p, "blockfrost", md, now);
    expect(b.events).toEqual(k.events);
    const reads = p.gets.filter((g) => g.startsWith("txs/"));
    expect(new Set(reads).size).toBe(reads.length);
    for (const g of p.gets.filter((x) => x.startsWith("assets/"))) expect(g).toMatch(/\?page=\d+&count=20&order=desc$/);
  });

  it("M-ARB: a proposal, the guardian's veto and the arbiter's decision, read from the beacon's transactions", async () => {
    const arb = fixture("m-arb");
    const decided = marketOf(arb);
    expect(decided.status).toEqual({ kind: "Decided", outcome: "No" });
    const { events, cursor } = await allPages(koios(arb), "koios", decided, now);
    expect(cursor).toBeNull();
    expect(events.map((e) => [e.kind, e.txHash!.slice(0, 8), e.outcome ?? null, e.qty ?? null])).toEqual([
      ["burn", "9693148d", null, 4n],
      ["decide", "a80a04da", "No", null],
      ["dispute", "889c89fb", "Yes", null],
      ["propose", "234d5f08", "Yes", null],
      ["mint", "5a292554", null, 4n],
      ["mint", "3b78d7e4", null, 6n],
      ["create", "d975fa51", null, null],
    ]);
    // Every beacon transaction is a step of the market's life, in the order the beacon moved.
    expect(events.filter((e) => ["create", "propose", "dispute", "decide"].includes(e.kind)).map((e) => e.txHash)).toEqual(arb.lists.beacon.map((r) => r.tx_hash));
    // Decided needs no finality by time: nothing is added after the decision.
    expect(events.some((e) => e.kind === "final" || e.kind === "timeout")).toBe(false);
  });

  it("a market with no trades: its creation only, three lists and one transaction", async () => {
    const f = fixture("usdcx-no-trades");
    const quiet = marketOf(f);
    for (const kind of ["koios", "blockfrost"] as const) {
      const p = kind === "koios" ? koios(f) : blockfrost(f);
      const page = await readMarketTape(p, kind, scripts, quiet, { now });
      expect(page.events.map((e) => [e.kind, e.txHash])).toEqual([["create", f.lists.beacon[0]!.tx_hash]]);
      expect(page.cursor).toBeNull();
      expect(page.requests).toEqual({ lists: 3, txs: 1 });
    }
  });

  it("a source keeps transactions across tapes of one provider, and a list for 20 seconds", async () => {
    let t = 0;
    const p = koios(open);
    const units = [open.units.beacon, open.units.yes, open.units.no];
    const src = tapeSource(p, "koios", units, () => t);
    await src.list(open.units.yes, 1, 20);
    await src.list(open.units.yes, 1, 20);
    expect(p.calls.gets).toHaveLength(1);
    t = TAPE_LIST_TTL_MS;
    await src.list(open.units.yes, 1, 20);
    expect(p.calls.gets).toHaveLength(2);
    const hashes = open.lists.yes.slice(0, 3).map((r) => r.tx_hash);
    await src.txs(hashes);
    await tapeSource(p, "koios", units).txs(hashes);
    expect(p.calls.posts).toHaveLength(1);
    // readTape on the source gives what readMarketTape gives for one page.
    const direct = await readTape(src, scripts, md, { now });
    const one = await readMarketTape(koios(open), "koios", scripts, md, { now, pages: 1 });
    expect(direct.events).toEqual(one.events);
  });

  it("asks public Koios for one list at a time, and goes on after one fails", async () => {
    const p = koios(open);
    let inFlight = 0;
    let most = 0;
    let fail = true;
    const slow: TapeProvider = {
      async get(url) {
        inFlight += 1;
        most = Math.max(most, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        if (fail) {
          fail = false;
          throw new Error("The chain provider did not answer (HTTP 502)");
        }
        return p.get(url);
      },
      post: (url, body) => p.post!(url, body),
    };
    const src = tapeSource(slow, "koios", [open.units.beacon, open.units.yes, open.units.no]);
    const all = await Promise.allSettled([open.units.beacon, open.units.yes, open.units.no].map((u) => src.list(u, 1, 20)));
    expect(all.map((r) => r.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
    expect(most).toBe(1);
  });

  it("reads a second page at once when one holds only wallet transfers, never a third", async () => {
    // The market's newest transactions on preprod move its tokens between wallets: no fill, mint or burn.
    const one = await readMarketTape(koios(open), "koios", scripts, md, { now, pages: 1 });
    expect(one.events).toEqual([]);
    expect(one.cursor).not.toBeNull();
    const p = koios(open);
    const two = await readMarketTape(p, "koios", scripts, md, { now });
    expect(two.events.length).toBeGreaterThan(0);
    expect(two.requests.lists).toBeLessThanOrEqual(6);
    expect(two.requests.txs).toBeLessThanOrEqual(24);
    expect(p.calls.gets).toHaveLength(two.requests.lists);
    expect(p.calls.posts.flatMap((x) => x.body._tx_hashes)).toHaveLength(two.requests.txs);
    // Never more than two pages a call.
    const next = await readMarketTape(koios(open), "koios", scripts, md, { now, cursor: two.cursor });
    expect(next.requests.lists <= 6 && next.requests.txs <= 24).toBe(true);
  });
});
