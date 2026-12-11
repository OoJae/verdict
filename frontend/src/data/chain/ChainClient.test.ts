// ChainClient readers over an in-memory provider: UTxOs carry datums encoded
// by the SDK's codecs, as the chain would serve them.

import {
  daoSettingsToData,
  proposalDatumToData,
  settingsDatumToData,
  stakePositionDatumToData,
  voteDatumToData,
} from "@contracts-library/meshjs";
import { serializeData, type UTxO } from "@meshsdk/core";
import {
  type AssetClass,
  blueprintCode,
  canonical,
  daoResolver,
  type DaoParams,
  daoScripts,
  type DeploymentRecord,
  marketDatumToData,
  marketSettingsDatumToData,
  noName,
  orderDatumToData,
  plutusAddressToBech32,
  poolDatumToData,
  type MarketConfig,
  type MarketDatum,
  verdictScripts,
  yesName,
} from "verdict-off-chain";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { VerdictError } from "../client";
import { ChainClient, type ChainProvider } from "./ChainClient";
import { checkDaoRecord, type LoadedDao } from "./dao";
import { questionIndex, sha256Hex } from "./questions";
import { hasVenue, recordScripts, scriptsFor } from "./scripts";
import { ownerOf, quoteFromError } from "./venue";

const h28 = (c: string) => c.repeat(56);
const h32 = (c: string) => c.repeat(64);
const cbor = (d: Parameters<typeof serializeData>[0]) => serializeData(d, "Mesh");

const OUTCOME = h28("1");
const POOL = h28("2");
const SM = h28("3");
const TUSD = h28("4") + "74555344";
// Real bech32 forms: the SDK's transaction parts check addresses.
const scriptAddr = (hash: string) => plutusAddressToBech32({ payment: { kind: "script", hash }, stake: null }, 0);
const ADDR = { outcome: scriptAddr(OUTCOME), pool: scriptAddr(POOL), sm: scriptAddr(SM) };
const ME = plutusAddressToBech32({ payment: { kind: "key", hash: h28("c") }, stake: null }, 0);
const QUESTION = "Will ADA close above 1 USD on Dec 31?";
/** The chain tip the fake provider serves (before the markets' cutoff). */
const NOW = 1_790_000_000_000;

const RECORD: DeploymentRecord = {
  network: "preprod",
  networkId: 0,
  params: {
    admin: { keys: [h28("a")], threshold: 1 },
    guardian: { keys: [h28("b"), h28("c"), h28("d")], threshold: 2 },
    scSeed: { txHash: h32("5"), outputIndex: 0 },
    smSeed: { txHash: h32("5"), outputIndex: 1 },
    scApplyDelay: 300_000,
    smApplyDelay: 300_000,
    committeeNonce: "00",
    bounds: { floorChallenge: 300_000, floorClaim: 900_000, floorWindow: 300_000 },
    tusdMaxPerTx: "10000000000",
  },
  hashes: { outcome: OUTCOME, pool: POOL, sm: SM, testUsd: h28("4"), gNs: h28("6") },
  addresses: ADDR,
  rewardAddresses: {},
  policyIds: { outcome: OUTCOME, pool: POOL, testUsd: h28("4"), sc: h28("7"), sm: SM },
  settingsNfts: { sc: h28("7") + "73657474696e6773", sm: SM + "73657474696e6773" },
  tusdUnit: TUSD,
  refs: {},
  txs: {},
};

const CONFIG: MarketConfig = {
  paused: false,
  feeAddress: { payment: { kind: "key", hash: h28("8") }, stake: null },
  guardian: { kind: "script", hash: h28("6") },
  allowedCollateral: [{ policy: h28("4"), name: "74555344" }],
  minUnit: 1_000_000n,
  creationFeeLovelace: 2_000_000n,
  mintFeeBps: 50,
  creatorShareBps: 3000,
  challengeWindow: 900_000,
  minTradingWindow: 300_000,
  minResolutionWindow: 300_000,
  minClaimWindow: 900_000,
};

async function marketDatum(id: string): Promise<MarketDatum> {
  return {
    marketId: id,
    questionHash: await sha256Hex(QUESTION),
    collateral: { policy: h28("4"), name: "74555344" },
    unit: 1_000_000n,
    cutoff: 1_800_000_000_000,
    resolveAfter: 1_800_000_000_000,
    resolutionTimeout: 1_800_000_600_000,
    challengeWindow: 900_000,
    claimDeadline: 1_800_002_000_000,
    resolver: { kind: "single", credential: { kind: "key", hash: h28("9") } },
    guardian: { kind: "script", hash: h28("6") },
    mintFeeBps: 50,
    creatorShareBps: 3000,
    feeAddress: CONFIG.feeAddress,
    creator: { payment: { kind: "key", hash: h28("e") }, stake: null },
    status: { kind: "Open" },
  };
}

let ix = 0;
function utxo(address: string, amount: Record<string, bigint>, datum?: string): UTxO {
  return {
    input: { txHash: h32("d"), outputIndex: ix++ },
    output: {
      address,
      amount: Object.entries(amount).map(([unit, q]) => ({ unit, quantity: q.toString() })),
      ...(datum ? { plutusData: datum } : {}),
    },
  };
}

async function world(deployment: DeploymentRecord = RECORD, extra: (idA: string) => UTxO[] = () => []) {
  const idA = h32("a");
  const idB = h32("b");
  const mdA = await marketDatum(idA);
  const mdB = { ...(await marketDatum(idB)), questionHash: h32("0"), cutoff: 1_700_000_000_000 };
  const poolA = cbor(poolDatumToData(canonical(mdA)));
  const utxos: UTxO[] = [
    // Markets: authentic (one beacon named after the id) and one look-alike without a beacon.
    utxo(ADDR.outcome, { lovelace: 3_000_000n, [OUTCOME + idA]: 1n }, cbor(marketDatumToData(mdA))),
    utxo(ADDR.outcome, { lovelace: 3_000_000n, [OUTCOME + idB]: 1n }, cbor(marketDatumToData(mdB))),
    utxo(ADDR.outcome, { lovelace: 3_000_000n }, cbor(marketDatumToData({ ...mdA, marketId: h32("c") }))),
    // Pools of A: two canonical, one carrying an extra token (not canonical).
    utxo(ADDR.pool, { lovelace: 2_000_000n, [TUSD]: 7_000_000n }, poolA),
    utxo(ADDR.pool, { lovelace: 2_000_000n, [TUSD]: 3_000_000n }, poolA),
    utxo(ADDR.pool, { lovelace: 2_000_000n, [TUSD]: 9_000_000n, [h28("f") + "00"]: 1n }, poolA),
    // S_M settings.
    utxo(
      ADDR.sm,
      { lovelace: 5_000_000n, [RECORD.settingsNfts.sm]: 1n },
      cbor(marketSettingsDatumToData({ current: CONFIG, next: null, nextApply: null })),
    ),
    // The holder.
    utxo(ME, { lovelace: 20_000_000n, [TUSD]: 4_000_000n, [POOL + yesName(idA)]: 5n, [POOL + noName(idA)]: 2n }),
    utxo(ME, { lovelace: 1_000_000n, [POOL + noName(idB)]: 1n }),
    ...extra(idA),
  ];
  const provider = {
    async fetchAddressUTxOs(address: string, asset?: string) {
      return utxos.filter(
        (u) => u.output.address === address && (asset === undefined || u.output.amount.some((a) => a.unit === asset)),
      );
    },
    async get(url: string) {
      if (url === "blocks/latest") return { time: NOW / 1000 };
      if (url.startsWith(`assets/policy/${POOL}`)) {
        return [
          { asset: POOL + yesName(idA), quantity: "12" },
          { asset: POOL + noName(idA), quantity: "10" },
        ];
      }
      throw new Error(`unexpected GET ${url}`);
    },
    async submitTx(): Promise<string> {
      throw new Error("not in this test");
    },
  } as unknown as ChainProvider;
  const client = new ChainClient({
    provider,
    network: "preprod",
    deployment,
    questions: () => questionIndex([QUESTION]),
  });
  return { client, idA, idB };
}

const hasBlueprint = (() => {
  try {
    return blueprintCode("pool.pool").length > 0;
  } catch {
    return false;
  }
})();

beforeAll(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
});

describe("ChainClient readers", () => {
  it.skipIf(!hasBlueprint)("rebuilds the scripts from the blueprint when it compiles to the record's hashes", () => {
    const s = verdictScripts({
      ...RECORD.params,
      networkId: 0,
      tusdMaxPerTx: BigInt(RECORD.params.tusdMaxPerTx),
    });
    const rec: DeploymentRecord = {
      ...RECORD,
      hashes: { outcome: s.outcome.hash, pool: s.pool.hash, sm: s.sm.hash, testUsd: s.testUsd.hash },
      addresses: { outcome: s.outcome.address, pool: s.pool.address, sm: s.sm.address },
      settingsNfts: { sc: s.sc.nftUnit, sm: s.sm.nftUnit },
      tusdUnit: s.testUsd.unit,
    };
    const r = scriptsFor(rec);
    expect(r.source).toBe("blueprint");
    expect(r.scripts.pool.script.code.length).toBeGreaterThan(0);
  });

  it("uses the record's hashes when the bundled blueprint does not compile to them", () => {
    const r = scriptsFor(RECORD);
    expect(r.source).toBe("record");
    expect(r.scripts.pool.hash).toBe(POOL);
    expect(r.scripts.outcome.address).toBe(ADDR.outcome);
    expect(r.scripts.sm.nftUnit).toBe(RECORD.settingsNfts.sm);
    expect(r.scripts.testUsd.unit).toBe(TUSD);
  });

  it("lists authentic markets with their canonical pools, supply, question and labels", async () => {
    const { client, idA, idB } = await world();
    const ms = await client.listMarkets();
    expect(ms.map((m) => m.datum.marketId)).toEqual([idA, idB]); // latest cutoff first; look-alike dropped
    const a = ms[0]!;
    expect(a.pools.map((p) => p.collateral)).toEqual([7_000_000n, 3_000_000n]);
    expect(a.pools[0]!.datum.creator).toMatch(/^addr_test1v/);
    expect(a.supply).toEqual({ yes: 12n, no: 10n });
    expect(a.question?.title).toBe(QUESTION);
    expect(a.questionVerified).toBe(true);
    expect(a.labels.guardian).toBe("2-of-3 guardian multisig");
    expect(a.beaconRef).not.toBeNull();
    const b = ms[1]!;
    expect(b.question).toBeNull();
    expect(b.questionVerified).toBe(false);
    expect(b.pools).toEqual([]);
    expect(b.supply).toEqual({ yes: 0n, no: 0n });
  });

  it("gets one market, and null for an unknown or malformed id", async () => {
    const { client, idA } = await world();
    expect((await client.getMarket(idA))?.pools).toHaveLength(2);
    expect(await client.getMarket(h32("9"))).toBeNull();
    expect(await client.getMarket("not-an-id")).toBeNull();
  });

  it("reads positions and balances of an address", async () => {
    const { client, idA, idB } = await world();
    expect(await client.positionsOf(ME)).toEqual([
      { marketId: idA, yes: 5n, no: 2n },
      { marketId: idB, yes: 0n, no: 1n },
    ]);
    expect(await client.balancesOf(ME)).toEqual({ lovelace: 21_000_000n, collateral: 4_000_000n });
  });

  it("reads the governed configuration", async () => {
    const { client } = await world();
    const cfg = await client.readConfig();
    expect(cfg.current.paused).toBe(false);
    expect(cfg.current.guardian).toEqual({ type: "Script", hash: h28("6") });
    expect(cfg.next).toBeNull();
  });

  it("explains that nothing is deployed instead of reading", async () => {
    const c = new ChainClient({ provider: {} as ChainProvider, network: "preprod", deployment: null });
    await expect(c.listMarkets()).rejects.toBeInstanceOf(VerdictError);
    await expect(c.readConfig()).rejects.toThrow(/not deployed on preprod/);
  });

  it("refuses actions without a wallet", async () => {
    const { client, idA } = await world();
    await expect(client.mint({ address: ME, wallet: null }, { marketId: idA, sets: 1n })).rejects.toThrow(
      /Connect a wallet/,
    );
  });
});

// ------------------------------------------------------------------ L1 venue

const ORDER_ADDR = scriptAddr(h28("5"));
const VENUE_RECORD: DeploymentRecord = {
  ...RECORD,
  hashes: { ...RECORD.hashes, order: h28("5") },
  addresses: { ...RECORD.addresses, order: ORDER_ADDR },
};
const MY_KEY = h28("0");
const THEIR_KEY = "ab".repeat(28);
const MY_ADDR = plutusAddressToBech32({ payment: { kind: "key", hash: MY_KEY }, stake: null }, 0);
const TUSD_CLASS: AssetClass = { policy: h28("4"), name: "74555344" };

/** An order UTxO, its datum encoded by the SDK's codec. */
function orderUtxo(
  owner: string,
  offer: AssetClass,
  ask: AssetClass,
  price: [bigint, bigint],
  value: Record<string, bigint>,
  opts: { minFill?: bigint; validUntil?: number | null } = {},
): UTxO {
  const datum = orderDatumToData({
    owner: { kind: "key", hash: owner },
    offer,
    ask,
    priceNum: price[0],
    priceDen: price[1],
    minFill: opts.minFill ?? 1n,
    validUntil: opts.validUntil ?? null,
    prevInput: null,
  });
  return utxo(ORDER_ADDR, { lovelace: 2_112_000n, ...value }, cbor(datum));
}

function book(idA: string): UTxO[] {
  const yes: AssetClass = { policy: POOL, name: yesName(idA) };
  const no: AssetClass = { policy: POOL, name: noName(idA) };
  const unit = (a: AssetClass) => a.policy + a.name;
  // Asks: price = collateral per token. Bids: price_num / price_den = tokens per collateral unit.
  return [
    orderUtxo(THEIR_KEY, yes, TUSD_CLASS, [640_000n, 1n], { [unit(yes)]: 40n }),
    orderUtxo(MY_KEY, yes, TUSD_CLASS, [660_000n, 1n], { [unit(yes)]: 60n }),
    orderUtxo(THEIR_KEY, yes, TUSD_CLASS, [620_000n, 1n], { [unit(yes)]: 10n }, { validUntil: NOW - 60_000 }), // expired
    orderUtxo(THEIR_KEY, TUSD_CLASS, yes, [1n, 600_000n], { [TUSD]: 30_000_000n }, { minFill: 3_000_000n }), // 50 @ 0.60, min 5
    orderUtxo(MY_KEY, TUSD_CLASS, yes, [1n, 580_000n], { [TUSD]: 46_400_000n }), // 80 @ 0.58
    orderUtxo(THEIR_KEY, no, TUSD_CLASS, [410_000n, 1n], { [unit(no)]: 45n }),
    // A look-alike YES (another policy) and another market's NO: in no book of A.
    orderUtxo(THEIR_KEY, { policy: h28("f"), name: yesName(idA) }, TUSD_CLASS, [10_000n, 1n], { [h28("f") + yesName(idA)]: 99n }),
    orderUtxo(THEIR_KEY, { policy: POOL, name: noName(h32("b")) }, TUSD_CLASS, [300_000n, 1n], { [POOL + noName(h32("b"))]: 5n }),
    // My ask that was filled out: nothing left to sell, 3.2 tUSD of proceeds to collect.
    orderUtxo(MY_KEY, yes, TUSD_CLASS, [640_000n, 1n], { [TUSD]: 3_200_000n }),
  ];
}

describe("L1 venue", () => {
  it("is not deployed while the record names no order script", async () => {
    expect(hasVenue(scriptsFor(RECORD).scripts)).toBe(false);
    expect(hasVenue(recordScripts(RECORD))).toBe(false);
    const { client, idA } = await world();
    const status = client.venueStatus();
    expect(status.deployed).toBe(false);
    expect(status.deployed ? "" : status.reason).toMatch(/order book is not deployed on preprod/);
    await expect(client.orderBook(idA)).rejects.toBeInstanceOf(VerdictError);
    await expect(client.ordersOf(MY_ADDR)).rejects.toThrow(/not deployed/);
    await expect(client.quoteTrade({ marketId: idA, action: "buy", side: "Yes", qty: 1n })).rejects.toThrow(/not deployed/);
  });

  it("takes the order script from the record when it names one", () => {
    const s = recordScripts(VENUE_RECORD);
    expect(hasVenue(s)).toBe(true);
    expect(s.order).toMatchObject({ hash: h28("5"), address: ORDER_ADDR, nonce: "00" });
    expect(hasVenue(scriptsFor(VENUE_RECORD).scripts)).toBe(true);
  });

  it.skipIf(!hasBlueprint)("drops the blueprint's order script until the record names it", () => {
    const s = verdictScripts({ ...RECORD.params, networkId: 0, tusdMaxPerTx: BigInt(RECORD.params.tusdMaxPerTx) });
    const rec: DeploymentRecord = {
      ...RECORD,
      hashes: { outcome: s.outcome.hash, pool: s.pool.hash, sm: s.sm.hash, testUsd: s.testUsd.hash },
      addresses: { outcome: s.outcome.address, pool: s.pool.address, sm: s.sm.address },
      settingsNfts: { sc: s.sc.nftUnit, sm: s.sm.nftUnit },
      tusdUnit: s.testUsd.unit,
    };
    const without = scriptsFor(rec);
    expect(without.source).toBe("blueprint");
    expect(hasVenue(without.scripts)).toBe(false);
    const withOrder = scriptsFor({
      ...rec,
      hashes: { ...rec.hashes, order: s.order.hash },
      addresses: { ...rec.addresses, order: s.order.address },
    });
    expect(hasVenue(withOrder.scripts)).toBe(true);
    expect(withOrder.scripts.order.script.code.length).toBeGreaterThan(0);
  });

  it("maps a market's book: live orders of its own YES and NO, best first, prices per token", async () => {
    const { client, idA } = await world(VENUE_RECORD, book);
    expect(client.venueStatus()).toEqual({ deployed: true });
    const b = await client.orderBook(idA, MY_ADDR);
    expect(b.marketId).toBe(idA);
    expect(b.expired).toBe(1);
    expect(b.yes.asks.map((o) => [o.price, o.size, o.mine])).toEqual([
      [{ num: 640_000n, den: 1n }, 40n, false],
      [{ num: 660_000n, den: 1n }, 60n, true],
    ]);
    expect(b.yes.ask).toEqual(b.yes.asks[0]);
    expect(b.yes.bids.map((o) => [o.price, o.size, o.mine])).toEqual([
      [{ num: 600_000n, den: 1n }, 50n, false],
      [{ num: 580_000n, den: 1n }, 80n, true],
    ]);
    const bid = b.yes.bid!;
    expect(bid).toMatchObject({ marketId: idA, side: "Yes", kind: "bid", offered: 30_000_000n, proceeds: 0n, lovelace: 2_112_000n });
    expect(bid.minFill).toBe(5n); // 3 tUSD of min_fill at 0.60 per token
    expect(bid.owner).toEqual({ type: "VerificationKey", hash: THEIR_KEY });
    expect(b.no.asks.map((o) => o.size)).toEqual([45n]);
    expect(b.no.bid).toBeNull();
    // Without a viewer nothing is marked as mine.
    const anon = await client.orderBook(idA);
    expect([...anon.yes.asks, ...anon.yes.bids].some((o) => o.mine)).toBe(false);
  });

  it("lists the wallet's own orders, filled-out ones holding proceeds included", async () => {
    const { client, idA } = await world(VENUE_RECORD, book);
    const mine = await client.ordersOf(MY_ADDR);
    expect(mine.map((o) => [o.marketId, o.side, o.kind, o.size, o.proceeds])).toEqual([
      [idA, "Yes", "ask", 60n, 0n],
      [idA, "Yes", "bid", 80n, 0n],
      [idA, "Yes", "ask", 0n, 3_200_000n],
    ]);
    expect(mine.every((o) => o.mine)).toBe(true);
    const theirs = await client.ordersOf(plutusAddressToBech32({ payment: { kind: "key", hash: THEIR_KEY }, stake: null }, 0));
    expect(theirs).toHaveLength(6); // the expired one, the look-alike and B's order included
    expect(theirs.filter((o) => o.marketId === null)).toHaveLength(1); // the look-alike is in no market
    expect(theirs.filter((o) => o.marketId === h32("b")).map((o) => o.side)).toEqual(["No"]);
  });

  it("turns the SDK's no-route error into a quote listing why each route is unavailable", () => {
    const req = { marketId: h32("a"), action: "buy" as const, side: "Yes" as const, qty: 10n };
    const q = quoteFromError(new Error("No route buys 10 Yes: book: the Yes asks sell 4 of 10; mint: the No bids buy 0 of 10"), req);
    expect(q.chosen).toBeNull();
    expect(q.error).toBeNull();
    expect(q.options).toEqual([
      { route: "book", error: "the Yes asks sell 4 of 10" },
      { route: "mint", error: "the No bids buy 0 of 10" },
    ]);
    expect(quoteFromError(new Error("Market not found"), req)).toMatchObject({ chosen: null, options: [], error: "Market not found" });
  });

  it("owns orders by payment key only", () => {
    expect(ownerOf(MY_ADDR)).toEqual({ kind: "key", hash: MY_KEY });
    const script = plutusAddressToBech32({ payment: { kind: "script", hash: MY_KEY }, stake: null }, 0);
    expect(() => ownerOf(script)).toThrow(VerdictError);
    expect(() => ownerOf("not an address")).toThrow(/could not be read/);
  });
});

// ------------------------------------------------------------------ DAO markets (L2)

const DAO_PARAMS: DaoParams = {
  networkId: 0,
  stakeToken: { policy: h28("7"), name: "56474f56" },
  settingsSeed: { txHash: h32("6"), outputIndex: 0 },
  settingsAuth: { kind: "script", hash: h28("a") },
  applyDelay: 300_000,
};

function loadedDao(): LoadedDao {
  const dao = daoScripts(DAO_PARAMS);
  const keys = ["settings", "stake", "proposal", "vote"] as const;
  const c = checkDaoRecord(
    {
      network: "preprod",
      params: DAO_PARAMS,
      rules: {
        thresholds: { create: "1", cosign: "1", accept: "1", vote: "1", execute: "150" },
        timings: { draftLength: 60_000, votingLength: 120_000, tallyLength: 120_000 },
      },
      hashes: Object.fromEntries(keys.map((k) => [k, dao[k].hash])),
      addresses: Object.fromEntries(keys.map((k) => [k, dao[k].address])),
      settingsNftUnit: dao.settings.nftUnit,
      stakeUnit: h28("7") + "56474f56",
      txs: {},
    },
    "preprod",
  );
  if (!c.ok) throw new Error(c.reason);
  return c.dao;
}

/**
 * Market A is DAO-resolved, B has a key resolver, C names A's effects (not
 * its own). One poll on A is voting, with two ballots cast; another poll is
 * about other effects; a look-alike poll carries no NFT.
 */
async function daoWorld(opts: { dao?: boolean; pollsFail?: boolean } = {}) {
  const loaded = loadedDao();
  const dao = loaded.scripts;
  const [idA, idB, idC] = [h32("a"), h32("b"), h32("c")];
  const resolverA = daoResolver(dao.proposal.hash, OUTCOME, idA);
  const mdA = { ...(await marketDatum(idA)), resolver: resolverA };
  const mdB = await marketDatum(idB);
  const mdC = { ...(await marketDatum(idC)), resolver: resolverA };
  if (resolverA.kind !== "perOutcome") throw new Error("expected PerOutcome");
  const fx = [resolverA.yes.hash, resolverA.no.hash, resolverA.void.hash];
  const pollId = h32("1");
  const start = Date.now() - 90_000; // draft over, voting open for another 90 s
  const pollDatum = (results: string[]) =>
    cbor(
      proposalDatumToData({
        thresholds: { create: 1n, cosign: 1n, accept: 1n, vote: 1n, execute: 150n },
        timingConfig: { draftLength: 60_000, votingLength: 120_000, tallyLength: 120_000 },
        startTime: start,
        status: { kind: "Voting" },
        results,
      }),
    );
  const ballot = (name: string, proposal: string, votedOption: number, stake: bigint) =>
    utxo(
      dao.vote.address,
      { lovelace: 2_000_000n, [dao.vote.hash + name]: 1n },
      cbor(voteDatumToData({ stakeOwner: { kind: "key", hash: h28("e") }, proposal, votedOption, stake })),
    );
  const position = (name: string, stake: bigint) =>
    utxo(
      dao.stake.address,
      { lovelace: 2_000_000n, [dao.stake.hash + name]: 1n, [h28("7") + "56474f56"]: stake },
      cbor(stakePositionDatumToData({ owner: { kind: "key", hash: h28("e") }, delegatee: null, locks: [] })),
    );
  const utxos: UTxO[] = [
    utxo(ADDR.outcome, { lovelace: 4_000_000n, [OUTCOME + idA]: 1n }, cbor(marketDatumToData(mdA))),
    utxo(ADDR.outcome, { lovelace: 3_000_000n, [OUTCOME + idB]: 1n }, cbor(marketDatumToData(mdB))),
    utxo(ADDR.outcome, { lovelace: 4_000_000n, [OUTCOME + idC]: 1n }, cbor(marketDatumToData(mdC))),
    utxo(dao.proposal.address, { lovelace: 3_000_000n, [dao.proposal.hash + pollId]: 1n }, pollDatum(fx)),
    utxo(dao.proposal.address, { lovelace: 3_000_000n, [dao.proposal.hash + h32("2")]: 1n }, pollDatum([h28("1"), h28("2"), h28("3")])),
    utxo(dao.proposal.address, { lovelace: 3_000_000n }, pollDatum(fx)), // no poll NFT
    ballot("01", pollId, 0, 100n),
    ballot("02", pollId, 1, 50n),
    ballot("03", h32("2"), 2, 999n), // another poll's
    position("0a", 100n),
    position("0b", 150n),
    utxo(
      dao.settings.address,
      { lovelace: 3_000_000n, [dao.settings.nftUnit]: 1n },
      cbor(
        settingsDatumToData({
          current: daoSettingsToData({
            thresholds: { create: 1n, cosign: 1n, accept: 1n, vote: 1n, execute: 200n },
            timings: { draftLength: 60_000, votingLength: 120_000, tallyLength: 120_000 },
            stakeValidator: dao.stake.hash,
            proposalValidator: dao.proposal.hash,
            voteValidator: dao.vote.hash,
          }),
          next: null,
          nextApply: null,
        }),
      ),
    ),
  ];
  const reads = new Map<string, number>();
  const provider = {
    async fetchAddressUTxOs(address: string, asset?: string) {
      reads.set(address, (reads.get(address) ?? 0) + 1);
      if (opts.pollsFail && address === dao.proposal.address) throw new Error("503 Service Unavailable");
      return utxos.filter(
        (u) => u.output.address === address && (asset === undefined || u.output.amount.some((a) => a.unit === asset)),
      );
    },
    async get(url: string) {
      if (url === "blocks/latest") return { time: NOW / 1000 };
      if (url.startsWith("assets/policy/")) return [];
      throw new Error(`unexpected GET ${url}`);
    },
    async submitTx(): Promise<string> {
      throw new Error("not in this test");
    },
  } as unknown as ChainProvider;
  const client = new ChainClient({
    provider,
    network: "preprod",
    deployment: RECORD,
    dao: opts.dao === false ? undefined : () => loaded,
  });
  return { client, dao, idA, idB, idC, pollId, fx, reads };
}

describe("DAO markets", () => {
  it.skipIf(!hasBlueprint)("recognises the DAO's market and its poll, reading the polls once per refresh", async () => {
    const { client, dao, idA, idB, idC, pollId, fx, reads } = await daoWorld();
    const ms = await client.listMarkets();
    expect(reads.get(dao.proposal.address)).toBe(1);
    const a = ms.find((m) => m.datum.marketId === idA)!;
    expect(a.dao?.effects).toEqual({ yes: fx[0], no: fx[1], void: fx[2] });
    expect(a.labels.resolver).toBe("DAO poll");
    expect(a.dao!.polls!.map((p) => [p.id, p.status, p.phase, p.uncounted])).toEqual([[pollId, "Voting", "Voting", null]]);
    expect(a.dao!.polls![0]!.thresholds.execute).toBe(150n);
    expect(ms.find((m) => m.datum.marketId === idB)!.dao).toBeNull();
    expect(ms.find((m) => m.datum.marketId === idC)!.dao).toBeNull(); // A's effects are bound to A
    expect(reads.get(dao.vote.address)).toBeUndefined(); // the list reads no ballots
  });

  it.skipIf(!hasBlueprint)("reads the ballots cast so far on the market page", async () => {
    const { client, dao, idA, idB, reads } = await daoWorld();
    const a = (await client.getMarket(idA))!;
    expect(a.dao!.polls![0]!.uncounted).toEqual({ totals: { yes: 100n, no: 50n, void: 0n }, votes: 2 });
    expect(reads.get(dao.proposal.address)).toBe(1);
    expect(reads.get(dao.vote.address)).toBe(1);
    expect((await client.getMarket(idB))!.dao).toBeNull();
    expect(reads.get(dao.proposal.address)).toBe(1); // a key-resolved market reads no polls
  });

  it.skipIf(!hasBlueprint)("still lists a DAO market when its polls cannot be read", async () => {
    const { client, idA } = await daoWorld({ pollsFail: true });
    const a = (await client.listMarkets()).find((m) => m.datum.marketId === idA)!;
    expect(a.dao).not.toBeNull();
    expect(a.dao!.polls).toBeNull();
  });

  it("describes the DAO from its Settings UTxO and stake positions", async () => {
    const { client } = await daoWorld();
    const d = (await client.daoInfo())!;
    expect(d.rulesSource).toBe("chain");
    expect(d.thresholds.execute).toBe(200n);
    expect(d.staked).toEqual({ positions: 2, total: 250n });
    expect(d.stakeToken.label).toBe("VGOV");
    expect(d.source).toBe("deployments/preprod.dao.json");
  });

  it("without a DAO record, shows no DAO and reads no polls", async () => {
    const { client, dao, idA, reads } = await daoWorld({ dao: false });
    expect((await client.listMarkets()).find((m) => m.datum.marketId === idA)!.dao).toBeNull();
    expect(await client.daoInfo()).toBeNull();
    expect(reads.get(dao.proposal.address)).toBeUndefined();
  });
});
