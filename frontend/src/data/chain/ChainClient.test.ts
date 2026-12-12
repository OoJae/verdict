// ChainClient readers over an in-memory provider: UTxOs carry datums encoded
// by the SDK's codecs, as the chain would serve them.

import {
  daoSettingsToData,
  proposalDatumToData,
  settingsDatumToData,
  stakePositionDatumToData,
  voteDatumToData,
} from "@contracts-library/meshjs";
import { type BrowserWallet, KoiosProvider, scriptAddress, serializeAddressObj, serializeData, type UTxO } from "@meshsdk/core";
import {
  adaUsdQuestion,
  type AssetClass,
  attestationMessage,
  attestorResolver,
  blueprintCode,
  canonical,
  combinePartials,
  comboFormula,
  creationLines,
  derivedQuestion,
  formulaLines,
  givenFormula,
  daoResolver,
  type DaoParams,
  daoScripts,
  dealSharing,
  type DeploymentRecord,
  KOIOS_BODY_MAX,
  marketDatumToData,
  marketSettingsDatumToData,
  noName,
  orderDatumToData,
  type Outcome,
  type OutcomeSpend,
  partialSign,
  paymentScriptOf,
  plutusAddressToBech32,
  poolDatumToData,
  questionText,
  type MarketConfig,
  type MarketDatum,
  verdictScripts,
  yesName,
} from "verdict-off-chain";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { checkAttestation } from "../attestor";
import { formulaHash } from "../derived";
import { VerdictError } from "../client";
import type { LoadedAttestor } from "./attestor";
import { KEEPER_LABEL, type KeeperRecord, loadKeeper } from "./keeper";
import keeperRecord from "../../../../deployments/preprod.keeper.json";
import { hexBytes, scriptRewardAddress, testTxCbor } from "./attestor.testkit";
import {
  ChainClient,
  type ChainProvider,
  fetchTxCbor,
  INDEX_LAG_MS,
  KOIOS_LIST_MAX,
  koiosRuns,
  NOT_INDEXED,
  OPERATOR_KEY_LABEL,
  policySupply,
} from "./ChainClient";
import { checkDaoRecord, type LoadedDao } from "./dao";
import { questionIndex, sha256Hex } from "./questions";
import { hasVenue, recordScripts, scriptsFor } from "./scripts";
import type { StageMarket } from "../stage";
import type { QuestionDoc } from "../types";
import { ownerOf, quoteFromError } from "./venue";

const h28 = (c: string) => c.repeat(56);
const h32 = (c: string) => c.repeat(64);
/** A script's address with a stake key attached. */
const VARIANT = (hash: string) => serializeAddressObj(scriptAddress(hash, h28("5")), 0);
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

async function marketDatum(id: string, question: string = QUESTION): Promise<MarketDatum> {
  return {
    marketId: id,
    questionHash: await sha256Hex(question),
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

async function world(
  deployment: DeploymentRecord = RECORD,
  extra: (idA: string) => UTxO[] = () => [],
  opts: {
    failSupply?: boolean;
    stage?: () => StageMarket[];
    fetchUTxOs?: (txHash: string, index?: number) => Promise<UTxO[]>;
    keeper?: () => KeeperRecord | null;
    questions?: unknown[];
    /** Market A asks this question (its hash is A's question hash). */
    questionA?: QuestionDoc;
  } = {},
) {
  const idA = h32("a");
  const idB = h32("b");
  const mdA = await marketDatum(idA, opts.questionA ? questionText(opts.questionA) : QUESTION);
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
        if (opts.failSupply) throw JSON.stringify({ data: { message: "upstream trouble" }, headers: {}, status: 500 });
        return [
          { asset: POOL + yesName(idA), quantity: "12" },
          { asset: POOL + noName(idA), quantity: "10" },
        ];
      }
      // No CIP-20 message in these market transactions.
      if (/^txs\/[0-9a-f]{64}\/metadata$/.test(url)) return [];
      // Each market's beacon was minted by the transaction that last wrote it.
      if (/^assets\/[0-9a-f]{120}$/.test(url)) return { initial_mint_tx_hash: h32("d") };
      throw new Error(`unexpected GET ${url}`);
    },
    async submitTx(): Promise<string> {
      throw new Error("not in this test");
    },
    ...(opts.fetchUTxOs && { fetchUTxOs: opts.fetchUTxOs }),
  } as unknown as ChainProvider;
  const client = new ChainClient({
    provider,
    network: "preprod",
    deployment,
    questions: () => questionIndex([QUESTION, ...(opts.questionA ? [opts.questionA] : []), ...(opts.questions ?? [])]),
    stage: opts.stage,
    keeper: opts.keeper,
  });
  return { client, idA, idB, utxos };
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
    expect(ms.map((m) => m.datum.marketId)).toEqual([idA, idB]); // latest cutoff at the top; look-alike dropped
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
    expect(await client.balancesOf(ME, { policy: h28("7"), name: "5553444378" })).toEqual({ lovelace: 21_000_000n, collateral: 0n });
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

  it("refuses to act for an account the wallet no longer speaks for, before building anything", async () => {
    const OTHER = plutusAddressToBech32({ payment: { kind: "key", hash: h28("b") }, stake: null }, 0);
    let changed = 0;
    const { idA, utxos } = await world();
    const make = (address: string, networkId = 0) => {
      const signed: string[] = [];
      const wallet = {
        getNetworkId: async () => networkId,
        getChangeAddress: async () => address,
        getCollateral: async () => [],
        getUtxos: async () => utxos.filter((u) => u.output.address === address),
        signTx: async (tx: string) => {
          signed.push(tx);
          throw new Error("not in this test");
        },
      } as unknown as BrowserWallet;
      return { wallet, signed };
    };
    const { client } = await world();
    (client.options as { onAccountChange?: () => void }).onAccountChange = () => changed++;
    // Connected as ME; the user switched to OTHER in the extension.
    const switched = make(OTHER);
    await expect(client.mint({ address: ME, wallet: switched.wallet }, { marketId: idA, sets: 1n })).rejects.toThrow(
      "Your wallet account changed. Reconnect it to continue.",
    );
    await expect(client.redeem({ address: ME, wallet: switched.wallet }, { marketId: idA, yes: 1n, no: 0n })).rejects.toThrow(
      /account changed/,
    );
    expect(switched.signed).toEqual([]);
    expect(changed).toBe(2);
    // The wallet moved to another network.
    const mainnet = make(ME, 1);
    await expect(client.mint({ address: ME, wallet: mainnet.wallet }, { marketId: idA, sets: 1n })).rejects.toThrow(
      /another network than this app \(preprod\)/,
    );
    // A wallet that reports CIP-30 AccountChange.
    const gone = {
      getNetworkId: async () => 0,
      getChangeAddress: async () => {
        throw { code: -4, info: "account changed" };
      },
    } as unknown as BrowserWallet;
    await expect(client.mint({ address: ME, wallet: gone }, { marketId: idA, sets: 1n })).rejects.toThrow(/account changed/);
    // The same account goes on (to fail later, for want of reference scripts in this fake chain).
    const same = make(ME);
    const err = (await client.mint({ address: ME, wallet: same.wallet }, { marketId: idA, sets: 1n }).catch((e: unknown) => e)) as Error;
    expect(err.message).not.toMatch(/account changed|another network/);
  });

  it("reads positions and balances of the connected account from its wallet, every address of it", async () => {
    // A second address of the same account, which the provider read of the change address never sees.
    const SECOND = plutusAddressToBech32({ payment: { kind: "key", hash: h28("c") }, stake: { kind: "key", hash: h28("1") } }, 0);
    const { client, idA, idB, utxos } = await world();
    const extra = utxo(SECOND, { lovelace: 2_000_000n, [TUSD]: 1_000_000n, [POOL + yesName(idA)]: 3n });
    const wallet = { getUtxos: async () => [...utxos.filter((u) => u.output.address === ME), extra] } as unknown as BrowserWallet;
    const ctx = { address: ME, wallet };
    expect(await client.positionsOf(ctx)).toEqual([
      { marketId: idA, yes: 8n, no: 2n },
      { marketId: idB, yes: 0n, no: 1n },
    ]);
    expect(await client.balancesOf(ctx)).toEqual({ lovelace: 23_000_000n, collateral: 5_000_000n });
    // A bare address still reads that address only.
    expect(await client.positionsOf(ME)).toEqual([
      { marketId: idA, yes: 5n, no: 2n },
      { marketId: idB, yes: 0n, no: 1n },
    ]);
    const failing = { getUtxos: async () => Promise.reject({ code: -2, info: "locked" }) } as unknown as BrowserWallet;
    await expect(client.positionsOf({ address: ME, wallet: failing })).rejects.toThrow(/wallet's UTxOs could not be read/);
  });

  it("knows the operator's key from the markets its stage record names, and warns about any other key", async () => {
    const idA = h32("a");
    const idE = h32("e");
    const stage = (): StageMarket[] => [
      { label: "M-OPEN", target: "open", marketId: idA, threshold: null, questionHash: null, observeAt: null, observation: null, proposed: null, decided: null, txs: {}, bond: null },
    ];
    // A third market, resolved by a key nobody here knows.
    const mdE = { ...(await marketDatum(idE)), resolver: { kind: "single" as const, credential: { kind: "key" as const, hash: h28("f") } } };
    const extra = () => [utxo(ADDR.outcome, { lovelace: 3_000_000n, [OUTCOME + idE]: 1n }, cbor(marketDatumToData(mdE)))];
    const { client, idB } = await world(RECORD, extra, { stage });
    const ms = await client.listMarkets();
    const of = (id: string) => ms.find((m) => m.datum.marketId === id)!;
    expect(of(idA).staged).toBe(true);
    expect(of(idA).labels.resolver).toBe(OPERATOR_KEY_LABEL);
    expect(of(idA).warnings).toEqual([]);
    // B is not in the stage record, but the operator's key resolves it too.
    expect(of(idB).staged).toBe(false);
    expect(of(idB).operatorResolver).toBe(true);
    expect(of(idB).labels.resolver).toBe(OPERATOR_KEY_LABEL);
    // B's question is unknown and its timeout years after its cutoff; its resolver is known.
    expect(of(idB).warnings?.map((w) => w.code)).toEqual(["question-unknown", "timeout-far"]);
    expect(of(idE).operatorResolver).toBe(false);
    expect(of(idE).labels.resolver).toBe("a single key, unknown to this app");
    expect(of(idE).warnings?.map((w) => w.code)).toContain("resolver-key");
    // Opened straight from a link, with no list read before.
    const fresh = (await world(RECORD, extra, { stage })).client;
    expect((await fresh.getMarket(idB))!.labels.resolver).toBe(OPERATOR_KEY_LABEL);
    expect((await fresh.getMarket(idE))!.labels.resolver).toBe("a single key, unknown to this app");
    // Without a stage record no key is the operator's.
    const bare = (await world(RECORD, extra)).client;
    expect((await bare.getMarket(idB))!.labels.resolver).toBe("a single key, unknown to this app");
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

describe("keeper markets", () => {
  it("recognises a market naming the recorded keeper's resolver, and only that credential", async () => {
    const keeper = loadKeeper(keeperRecord, "preprod")!;
    const [idK, idX, idT] = [h32("7"), h32("8"), h32("9")];
    // Observed at the cutoff, as `market-create --resolver keeper` opens them.
    const question = adaUsdQuestion("0.4500", 1_800_000_000_000);
    const questionHash = await sha256Hex(questionText(question));
    const at = async (id: string, hash: string, qh = questionHash) =>
      utxo(
        ADDR.outcome,
        { lovelace: 3_000_000n, [OUTCOME + id]: 1n },
        cbor(marketDatumToData({ ...(await marketDatum(id)), questionHash: qh, resolver: { kind: "single", credential: { kind: "script", hash } } })),
      );
    // K names the keeper; X another script that only claims to be it; T the keeper, asking a question the keeper cannot read.
    const extra = [await at(idK, keeper.hash), await at(idX, h28("8")), await at(idT, keeper.hash, await sha256Hex(QUESTION))];
    const { client } = await world(RECORD, () => extra, { keeper: () => keeper, questions: [question] });
    const ms = await client.listMarkets();
    const of = (id: string) => ms.find((m) => m.datum.marketId === id)!;
    expect(of(idK).keeper).toMatchObject({ hash: keeper.hash, keyHash: keeper.keyHash, runs: keeper.runs, recorded: false, source: "deployments/preprod.keeper.json" });
    expect(of(idK).labels.resolver).toBe(KEEPER_LABEL);
    expect(of(idK).warnings).toEqual([]);
    expect(of(idX).keeper).toBeNull();
    expect(of(idX).warnings?.map((w) => w.code)).toContain("resolver-unknown");
    expect(of(idT).keeper).not.toBeNull();
    expect(of(idT).warnings?.map((w) => w.code)).toEqual(["keeper-terms"]);
    // Without a record (or with the placeholder), no market is the keeper's.
    const bare = (await world(RECORD, () => extra, { keeper: () => null, questions: [question] })).client;
    expect((await bare.getMarket(idK))!.keeper).toBeNull();
    expect((await bare.getMarket(idK))!.warnings?.map((w) => w.code)).toContain("resolver-unknown");
  });
});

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

  it("maps a market's book: live orders of its own YES and NO, best at the top, prices per token", async () => {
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

  it("keeps an order priced in another collateral out of a market's book", async () => {
    const usdcx: AssetClass = { policy: h28("7"), name: "5553444378" };
    const { client, idA } = await world(VENUE_RECORD, (id) => {
      const yes: AssetClass = { policy: POOL, name: yesName(id) };
      // 1 YES of a tUSD market for 0.01 USDCx: it would be the best ask by far.
      return [...book(id), orderUtxo(MY_KEY, yes, usdcx, [10_000n, 1n], { [yes.policy + yes.name]: 7n })];
    });
    const b = await client.orderBook(idA, MY_ADDR);
    expect(b.yes.asks.map((o) => o.size)).toEqual([40n, 60n]);
    const plain = (await (await world(VENUE_RECORD, book)).client.getMarket(idA))!.impliedYes;
    expect((await client.getMarket(idA))!.impliedYes).toBe(plain);
    const mine = (await client.ordersOf(MY_ADDR)).find((o) => o.offered === 7n)!;
    expect([mine.marketId, mine.collateral]).toEqual([null, null]); // still listed, so its owner can cancel it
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

  it("reads the reference scripts a quote needs all at once when this build has no script code", async () => {
    let inFlight = 0;
    let most = 0;
    const fetchUTxOs = async (txHash: string, outputIndex?: number) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return [{ input: { txHash, outputIndex: outputIndex ?? 0 }, output: { address: "", amount: [], scriptRef: "82" } }] as UTxO[];
    };
    const refs = { pool: { txHash: h32("7"), outputIndex: 0 }, order: { txHash: h32("8"), outputIndex: 0 } };
    const { client, idA } = await world({ ...VENUE_RECORD, refs }, book, { fetchUTxOs });
    await client.quoteTrade({ marketId: idA, action: "buy", side: "Yes", qty: 10n });
    expect(most).toBe(2);
  });

  it.skipIf(!hasBlueprint)("quotes without waiting for the reference scripts when this build has the scripts' code", async () => {
    const asked: string[] = [];
    // A provider that never answers for the reference scripts.
    const fetchUTxOs = (txHash: string) => {
      asked.push(txHash);
      return new Promise<UTxO[]>(() => {});
    };
    const refs = { pool: { txHash: h32("7"), outputIndex: 0 } };
    const { client, idA } = await world({ ...VENUE_RECORD, refs }, book, { fetchUTxOs });
    // A build whose blueprint compiles to the deployed scripts carries their code.
    const inner = client as unknown as { resolve(): { source: string; scripts: Record<string, { script: { code: string; version: string } }> } };
    const b = inner.resolve();
    b.source = "blueprint";
    for (const [n, title] of [["pool", "pool.pool"], ["order", "order.order"]] as const) {
      b.scripts[n] = { ...b.scripts[n]!, script: { code: blueprintCode(title), version: "V3" } };
    }
    const q = await client.quoteTrade({ marketId: idA, action: "buy", side: "Yes", qty: 10n });
    expect(q.options.length).toBeGreaterThan(0);
    // The reads started, for the trade that may follow.
    expect(asked).toEqual([h32("7")]);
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
 * about other effects; a look-alike poll carries no NFT. With `variant`, a
 * second poll on A and a ballot in the original one sit at the proposal and vote
 * scripts with a stake key attached.
 */
async function daoWorld(opts: { dao?: boolean; pollsFail?: boolean; variant?: boolean } = {}) {
  const loaded = loadedDao();
  const dao = loaded.scripts;
  const [idA, idB, idC, idD] = [h32("a"), h32("b"), h32("c"), h32("d")];
  const resolverA = daoResolver(dao.proposal.hash, OUTCOME, idA);
  const mdA = { ...(await marketDatum(idA)), resolver: resolverA };
  const mdB = await marketDatum(idB);
  const mdC = { ...(await marketDatum(idC)), resolver: resolverA };
  // D was created with the original resolve_effect build (before RE4).
  const mdD = { ...(await marketDatum(idD)), resolver: daoResolver(dao.proposal.hash, OUTCOME, idD, "v1") };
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
    utxo(ADDR.outcome, { lovelace: 4_000_000n, [OUTCOME + idD]: 1n }, cbor(marketDatumToData(mdD))),
    utxo(dao.proposal.address, { lovelace: 3_000_000n, [dao.proposal.hash + pollId]: 1n }, pollDatum(fx)),
    utxo(dao.proposal.address, { lovelace: 3_000_000n, [dao.proposal.hash + h32("2")]: 1n }, pollDatum([h28("1"), h28("2"), h28("3")])),
    utxo(dao.proposal.address, { lovelace: 3_000_000n }, pollDatum(fx)), // no poll NFT
    ballot("01", pollId, 0, 100n),
    ballot("02", pollId, 1, 50n),
    ballot("03", h32("2"), 2, 999n), // another poll's
    position("0a", 100n),
    position("0b", 150n),
    ...(opts.variant
      ? [
          utxo(VARIANT(dao.proposal.hash), { lovelace: 3_000_000n, [dao.proposal.hash + h32("4")]: 1n }, pollDatum(fx)),
          utxo(
            VARIANT(dao.vote.hash),
            { lovelace: 2_000_000n, [dao.vote.hash + "04"]: 1n },
            cbor(voteDatumToData({ stakeOwner: { kind: "key", hash: h28("e") }, proposal: pollId, votedOption: 2, stake: 70n })),
          ),
        ]
      : []),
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
    // What credentialReads adds to a Blockfrost or Koios provider.
    async fetchScriptUTxOs(hash: string) {
      reads.set(`script:${hash}`, (reads.get(`script:${hash}`) ?? 0) + 1);
      return utxos.filter((u) => paymentScriptOf(u.output.address) === hash);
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
  return { client, dao, idA, idB, idC, idD, pollId, fx, reads };
}

describe("DAO markets", () => {
  it.skipIf(!hasBlueprint)("recognises the DAO's market and its poll, reading the polls once per refresh", async () => {
    const { client, dao, idA, idB, idC, idD, pollId, fx, reads } = await daoWorld();
    const ms = await client.listMarkets();
    expect(reads.get(dao.proposal.address)).toBe(1);
    const a = ms.find((m) => m.datum.marketId === idA)!;
    expect(a.dao?.effects).toEqual({ yes: fx[0], no: fx[1], void: fx[2] });
    expect(a.dao?.version).toBe("current");
    const d = ms.find((m) => m.datum.marketId === idD)!;
    expect(d.dao?.version).toBe("v1"); // a market created before RE4 is still recognised
    const [v1, now] = [daoResolver(dao.proposal.hash, OUTCOME, idD, "v1"), daoResolver(dao.proposal.hash, OUTCOME, idD)];
    if (v1.kind !== "perOutcome" || now.kind !== "perOutcome") throw new Error("expected PerOutcome");
    expect(d.dao?.effects).toEqual({ yes: v1.yes.hash, no: v1.no.hash, void: v1.void.hash });
    expect(v1.yes.hash).not.toBe(now.yes.hash);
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

  it.skipIf(!hasBlueprint)("lists a poll and a ballot at the DAO's scripts with a stake key attached, and marks the poll", async () => {
    const { client, dao, idA, pollId, reads } = await daoWorld({ variant: true });
    const a = (await client.getMarket(idA))!;
    expect(reads.get(`script:${dao.proposal.hash}`)).toBe(1);
    expect(a.dao!.polls!.map((p) => [p.id, p.stakeVariantAddress])).toEqual([
      [pollId, null],
      [h32("4"), VARIANT(dao.proposal.hash)],
    ]);
    // The ballot at the vote script with a stake key counts with the others.
    expect(a.dao!.polls![0]!.uncounted).toEqual({ totals: { yes: 100n, no: 50n, void: 70n }, votes: 3 });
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

// ------------------------------------------------------------------ attestor markets (L3)

const GROUP = dealSharing(new TextEncoder().encode("frontend ChainClient attestor test"), 3, 5);
const ATTESTOR = h28("9");
const REWARD = scriptRewardAddress(ATTESTOR);

function loadedAttestor(outcomePolicy = OUTCOME): LoadedAttestor {
  return {
    record: {
      network: "preprod",
      networkTag: "verdict-test",
      threshold: 3,
      size: 5,
      groupKey: GROUP.groupKey,
      hash: ATTESTOR,
      rewardAddress: REWARD,
      registerTx: null,
    },
    outcomePolicy,
  };
}

function groupSign(marketId: string, outcome: Outcome): string {
  const msg = attestationMessage("verdict-test", OUTCOME, marketId, outcome);
  return combinePartials([1, 2, 3].map((i) => ({ index: i, signature: partialSign(GROUP.shares[i - 1]!, msg) })));
}

/** A transaction that spends `from` (the market UTxO) with `step`, and withdraws from the group when it is a proposal. */
function stepTx(from: { txHash: string; outputIndex: number }, step: OutcomeSpend, signature?: string) {
  const wallet = { txHash: h32("0"), outputIndex: 5 }; // sorts before every `from` below
  return testTxCbor({
    inputs: [from, wallet],
    spends: [{ index: 1, redeemer: step }],
    withdrawals: signature ? [{ account: REWARD, index: 0, redeemer: hexBytes(signature) }] : [],
  });
}

/**
 * Markets, each written by the transaction its UTxO names: A proposed Yes by
 * the group; B has a key resolver; C proposed No and was vetoed; D was
 * proposed No, vetoed and decided Yes; E proposed Yes with the signature for
 * A; F is still open.
 */
async function attestorWorld(opts: { attestor?: LoadedAttestor | null; missing?: string[]; failing?: string[] } = {}) {
  const [idA, idB, idC, idD, idE, idF] = ["a", "b", "c", "d", "e", "f"].map(h32);
  const resolver = attestorResolver(ATTESTOR);
  const tx = (name: string) => h32(name).slice(0, 62) + "11";
  const md = async (id: string, status: MarketDatum["status"], r: MarketDatum["resolver"] = resolver) => ({
    ...(await marketDatum(id)),
    resolver: r,
    status,
  });
  const at = (txHash: string, id: string, datum: MarketDatum): UTxO => ({
    input: { txHash, outputIndex: 0 },
    output: { address: ADDR.outcome, amount: [{ unit: "lovelace", quantity: "4000000" }, { unit: OUTCOME + id, quantity: "1" }], plutusData: cbor(marketDatumToData(datum)) },
  });
  const proposed = (outcome: Outcome) => ({ kind: "Proposed" as const, outcome, finalizeAfter: 1_800_000_900_000 });
  const utxos: UTxO[] = [
    at(tx("1"), idA, await md(idA, proposed("Yes"))),
    at(tx("2"), idB, await md(idB, proposed("Yes"), { kind: "single", credential: { kind: "key", hash: ATTESTOR } })),
    at(tx("4"), idC, await md(idC, { kind: "Disputed", proposed: "No", decideBy: 1_800_001_000_000 })),
    at(tx("7"), idD, await md(idD, { kind: "Decided", outcome: "Yes" })),
    at(tx("8"), idE, await md(idE, proposed("Yes"))),
    at(tx("9"), idF, await md(idF, { kind: "Open" })),
  ];
  const ref = (name: string) => ({ txHash: tx(name), outputIndex: 0 });
  const created = { txHash: h32("c"), outputIndex: 0 };
  const txs = new Map<string, string>([
    [tx("1"), stepTx(created, { kind: "ProposeResolution", outcome: "Yes", outIx: 0 }, groupSign(idA, "Yes"))],
    [tx("3"), stepTx(created, { kind: "ProposeResolution", outcome: "No", outIx: 0 }, groupSign(idC, "No"))],
    [tx("4"), stepTx(ref("3"), { kind: "Veto", outIx: 0 })],
    [tx("5"), stepTx(created, { kind: "ProposeResolution", outcome: "No", outIx: 0 }, groupSign(idD, "No"))],
    [tx("6"), stepTx(ref("5"), { kind: "Veto", outIx: 0 })],
    [tx("7"), stepTx(ref("6"), { kind: "Arbitrate", outcome: "Yes", outIx: 0 })],
    [tx("8"), stepTx(created, { kind: "ProposeResolution", outcome: "Yes", outIx: 0 }, groupSign(idA, "Yes"))],
  ]);
  const reads = new Map<string, number>();
  const provider = {
    async fetchAddressUTxOs(address: string, asset?: string) {
      return utxos.filter(
        (u) => u.output.address === address && (asset === undefined || u.output.amount.some((a) => a.unit === asset)),
      );
    },
    async get(url: string) {
      if (url === "blocks/latest") return { time: NOW / 1000 };
      if (url.startsWith("assets/policy/")) return [];
      const m = /^txs\/([0-9a-f]{64})\/cbor$/.exec(url);
      if (m) {
        const h = m[1]!;
        reads.set(h, (reads.get(h) ?? 0) + 1);
        if (opts.failing?.includes(h)) throw new Error("503 Service Unavailable");
        if (opts.missing?.includes(h) || !txs.has(h)) throw new Error("404 Not Found");
        return { cbor: txs.get(h) };
      }
      throw new Error(`unexpected GET ${url}`);
    },
    async submitTx(): Promise<string> {
      throw new Error("not in this test");
    },
  } as unknown as ChainProvider;
  const attestor = opts.attestor === undefined ? loadedAttestor() : opts.attestor;
  const client = new ChainClient({ provider, network: "preprod", deployment: RECORD, attestor: () => attestor });
  return { client, ids: { idA, idB, idC, idD, idE, idF }, tx, reads };
}

describe("attestor markets", () => {
  it("recognises the markets whose resolver is the group's credential", async () => {
    const { client, ids } = await attestorWorld();
    const ms = await client.listMarkets();
    const of = (id: string) => ms.find((m) => m.datum.marketId === id)!;
    for (const id of [ids.idA, ids.idC, ids.idD, ids.idE, ids.idF]) {
      expect(of(id).attestor).toMatchObject({ hash: ATTESTOR, threshold: 3, size: 5, rewardAddress: REWARD, outcomePolicy: OUTCOME });
      expect(of(id).labels.resolver).toBe("attestor group, 3 of 5");
      expect(of(id).dao).toBeNull();
    }
    expect(of(ids.idB).attestor).toBeNull(); // the same hash as a key credential
    expect(of(ids.idB).labels.resolver).toBe("a single key, unknown to this app");
    expect(of(ids.idB).warnings?.map((w) => w.code)).toContain("resolver-key");
    expect((await client.getMarket(ids.idA))!.attestor?.source).toBe("deployments/preprod.attestor.json");
  });

  it("without an attestor record, or one for another outcome policy, recognises none", async () => {
    for (const attestor of [null, loadedAttestor(h28("2"))]) {
      const { client, ids } = await attestorWorld({ attestor });
      const a = (await client.getMarket(ids.idA))!;
      expect(a.attestor).toBeNull();
      expect((await client.attestationOf(a)).reason).toMatch(/no attestor group/);
    }
  });

  it("reads the group's signature from the proposing transaction, and it checks", async () => {
    const { client, ids, tx, reads } = await attestorWorld();
    const a = (await client.getMarket(ids.idA))!;
    const ev = await client.attestationOf(a);
    expect(ev).toEqual({ txHash: tx("1"), signature: groupSign(ids.idA, "Yes"), outcome: "Yes", reason: null });
    expect(checkAttestation(a.attestor!, a.datum.marketId, a.datum.status, ev).status).toBe("valid");
    await client.attestationOf(a);
    expect(reads.get(tx("1"))).toBe(1); // read once
  });

  it("follows a veto, and a veto then a decision, back to the proposal", async () => {
    const { client, ids, tx } = await attestorWorld();
    const c = (await client.getMarket(ids.idC))!;
    const evC = await client.attestationOf(c);
    expect(evC).toMatchObject({ txHash: tx("3"), outcome: "No", reason: null });
    expect(checkAttestation(c.attestor!, c.datum.marketId, c.datum.status, evC).status).toBe("valid");
    const d = (await client.getMarket(ids.idD))!;
    const evD = await client.attestationOf(d);
    expect(evD).toMatchObject({ txHash: tx("5"), outcome: "No", reason: null });
    expect(checkAttestation(d.attestor!, d.datum.marketId, d.datum.status, evD)).toMatchObject({ status: "valid", outcome: "No" });
  });

  it("finds a signature made for another market, which does not check", async () => {
    const { client, ids } = await attestorWorld();
    const e = (await client.getMarket(ids.idE))!;
    const ev = await client.attestationOf(e);
    expect(ev.signature).toBe(groupSign(ids.idA, "Yes"));
    expect(checkAttestation(e.attestor!, e.datum.marketId, e.datum.status, ev).status).toBe("invalid");
  });

  it("says why when nothing was proposed or a transaction cannot be read", async () => {
    const { client, ids } = await attestorWorld();
    expect((await client.attestationOf((await client.getMarket(ids.idF))!)).reason).toBe("nothing has been proposed");

    const missing = await attestorWorld({ missing: [h32("1").slice(0, 62) + "11"] });
    const a = (await missing.client.getMarket(ids.idA))!;
    expect(await missing.client.attestationOf(a)).toMatchObject({ signature: null, reason: /does not serve transaction/ });

    const failing = await attestorWorld({ failing: [h32("6").slice(0, 62) + "11"] });
    const d = (await failing.client.getMarket(ids.idD))!;
    const ev = await failing.client.attestationOf(d);
    expect(ev).toMatchObject({ signature: null, reason: /could not be read/ });
    expect(checkAttestation(d.attestor!, d.datum.marketId, d.datum.status, ev).status).toBe("unchecked");
  });
});

describe("transaction CBOR", () => {
  it("is read from Koios by POST tx_cbor and from Blockfrost-style providers at txs/{hash}/cbor", async () => {
    const posts: unknown[] = [];
    const koios = Object.assign(Object.create(KoiosProvider.prototype) as KoiosProvider, {
      async post(url: string, body: unknown) {
        posts.push([url, body]);
        return [{ tx_hash: h32("1"), cbor: "84a0" }];
      },
    }) as unknown as ChainProvider;
    expect(await fetchTxCbor(koios, h32("1"))).toBe("84a0");
    expect(await fetchTxCbor(koios, h32("2"))).toBeNull();
    expect(posts[0]).toEqual(["tx_cbor", { _tx_hashes: [h32("1")] }]);

    const blockfrost = {
      async get(url: string) {
        if (url === `txs/${h32("1")}/cbor`) return { cbor: "84a1" };
        if (url === `txs/${h32("3")}/cbor`) throw new Error("Request failed with status code 500");
        throw new Error("Request failed with status code 404");
      },
    } as unknown as ChainProvider;
    expect(await fetchTxCbor(blockfrost, h32("1"))).toBe("84a1");
    expect(await fetchTxCbor(blockfrost, h32("2"))).toBeNull();
    await expect(fetchTxCbor(blockfrost, h32("3"))).rejects.toThrow(/500/);
  });
});

describe("position supply", () => {
  const koiosWith = (get: (url: string) => Promise<unknown>) =>
    Object.assign(Object.create(KoiosProvider.prototype) as KoiosProvider, { get }) as unknown as ChainProvider;

  it("sums Koios holders' balances across pages, not the cached total_supply", async () => {
    const urls: string[] = [];
    const page = (n: number, name: string) =>
      Array.from({ length: n }, (_, i) => ({ asset_name: name, payment_address: `addr${i}`, quantity: "2" }));
    const koios = koiosWith(async (url) => {
      urls.push(url);
      if (url.startsWith("policy_asset_addresses") && url.endsWith("offset=0")) return page(1000, "00aa");
      if (url.startsWith("policy_asset_addresses") && url.endsWith("offset=1000")) return [...page(3, "00aa"), ...page(1, "01aa")];
      // A stale cache that still counts burned tokens.
      return [{ asset_name: "00aa", total_supply: "9999" }];
    });
    const supply = (await policySupply(koios, "pp"))!;
    expect(supply.get("00aa")).toBe(2006n);
    expect(supply.get("01aa")).toBe(2n);
    expect(supply.has("00bb")).toBe(false);
    expect(urls).toEqual([
      "policy_asset_addresses?_asset_policy=pp&limit=1000&offset=0",
      "policy_asset_addresses?_asset_policy=pp&limit=1000&offset=1000",
    ]);
  });

  it("falls back to policy_asset_info when the holder list cannot be read", async () => {
    const koios = koiosWith(async (url) => {
      if (url.startsWith("policy_asset_addresses")) throw new Error("Request failed with status code 500");
      return [{ asset_name: "00aa", total_supply: "4" }];
    });
    expect((await policySupply(koios, "pp"))?.get("00aa")).toBe(4n);
  });

  it("is unknown (null), not zero, when it cannot be read; empty when nothing was minted (404)", async () => {
    const failing = koiosWith(async () => {
      throw new Error("Request failed with status code 500");
    });
    expect(await policySupply(failing, "pp")).toBeNull();
    const blockfrost = (get: (url: string) => Promise<unknown>) => ({ get }) as unknown as ChainProvider;
    // Mesh's providers throw a JSON string carrying the response's headers.
    const meshError = (status: number) =>
      JSON.stringify({ data: { status_code: status, message: "x" }, headers: { "x-vercel-id": "lhr1::abcde-1797040444687-f" }, status });
    expect(
      await policySupply(
        blockfrost(async () => {
          throw meshError(500);
        }),
        "pp",
      ),
    ).toBeNull();
    expect(
      await policySupply(
        blockfrost(async () => {
          throw meshError(404);
        }),
        "pp",
      ),
    ).toEqual(new Map());
  });

  it("shows a market's supply as unknown when the read fails", async () => {
    const { client, idA } = await world(RECORD, () => [], { failSupply: true });
    const m = await client.getMarket(idA);
    expect(m?.supply).toBeNull();
    expect(m?.pools).toHaveLength(2);
  });
});

describe("questions from the chain", () => {
  // Three markets the question list lacks, each written by its own transaction.
  const at = Date.parse("2026-12-11T18:30:00Z");
  const terms = { threshold: "0.1240", observeAt: at };
  const tx = (c: string) => h32(c);

  async function setup(control: { fail: boolean } = { fail: false }) {
    const hashOf = async (threshold: string) => sha256Hex(questionText(adaUsdQuestion(threshold, at)));
    const hash = await hashOf("0.1240");
    const ids = { good: h32("1"), reworded: h32("2"), other: h32("3") };
    const base = await marketDatum(ids.good);
    const market = (id: string, txHash: string, questionHash: string): UTxO => ({
      input: { txHash, outputIndex: 0 },
      output: {
        address: ADDR.outcome,
        amount: [
          { unit: "lovelace", quantity: "3000000" },
          { unit: OUTCOME + id, quantity: "1" },
        ],
        plutusData: cbor(marketDatumToData({ ...base, marketId: id, questionHash })),
      },
    });
    const hash50 = await hashOf("0.1250");
    const hash60 = await hashOf("0.1260");
    // A market opened under the dispute guardian hashed the version of the text that names open disputes.
    const disputed = h32("4");
    const hashV2 = await sha256Hex(questionText(adaUsdQuestion("0.1240", at, "dispute")));
    const utxos = [
      market(ids.good, tx("a"), hash),
      market(ids.reworded, tx("b"), hash50),
      market(ids.other, tx("c"), hash60),
      market(disputed, tx("e"), hashV2),
    ];
    const messages: Record<string, string[]> = {
      [tx("e")]: creationLines({ marketId: disputed, questionHash: hashV2, terms }),
      // The creation message of this market: the question it committed to.
      [tx("a")]: creationLines({ marketId: ids.good, questionHash: hash, terms }),
      // Terms other than the ones this market hashed (it committed to 0.1250).
      [tx("b")]: creationLines({ marketId: ids.reworded, questionHash: hash50, terms }),
      // The right terms, in a message that names another market.
      [tx("c")]: creationLines({ marketId: ids.good, questionHash: hash60, terms: { ...terms, threshold: "0.1260" } }),
    };
    const reads: string[] = [];
    const provider = {
      async fetchAddressUTxOs(address: string) {
        return utxos.filter((u) => u.output.address === address);
      },
      async get(url: string) {
        if (url.startsWith("assets/policy/")) return [];
        const m = /^txs\/([0-9a-f]{64})\/metadata$/.exec(url);
        if (m && control.fail) {
          // A 500 whose headers hold "404" (a Vercel request id), serialised the way Mesh throws it.
          throw JSON.stringify({
            data: { status_code: 500, message: "upstream trouble" },
            headers: { "x-vercel-id": "lhr1::iad1::abcde-1797040444687-fadad56b4d93" },
            status: 500,
          });
        }
        if (m) {
          reads.push(m[1]!);
          // Blockfrost's shape: one row per label.
          return [{ label: "674", json_metadata: { msg: messages[m[1]!] } }];
        }
        // Each market was created by the transaction that last wrote it.
        const a = /^assets\/([0-9a-f]{120})$/.exec(url);
        const own = a && utxos.find((u) => u.output.amount.some((x) => x.unit === a[1]));
        if (own) return { asset: a[1], initial_mint_tx_hash: own.input.txHash };
        throw new Error(`unexpected GET ${url}`);
      },
      async submitTx(): Promise<string> {
        throw new Error("not in this test");
      },
    } as unknown as ChainProvider;
    const client = new ChainClient({ provider, network: "preprod", deployment: RECORD, questions: async () => new Map() });
    return { client, ids: { ...ids, disputed }, reads };
  }

  it("shows a market's question when its transaction's message rebuilds the text it hashed", async () => {
    const { client, ids } = await setup();
    const byId = new Map((await client.listMarkets()).map((m) => [m.datum.marketId, m]));
    const good = byId.get(ids.good)!;
    expect(good.question?.title).toBe("Will ADA/USD be at or above 0.1240 USD at 2026-12-11 18:30 UTC?");
    expect(good.questionVerified).toBe(true);
    // A rewording of the terms, or a message about another market, shows nothing.
    expect(byId.get(ids.reworded)!.question).toBeNull();
    expect(byId.get(ids.reworded)!.questionVerified).toBe(false);
    expect(byId.get(ids.other)!.question).toBeNull();
    // The same message finds the market that hashed the second version of the text.
    const disputed = byId.get(ids.disputed)!;
    expect(disputed.question).toEqual(adaUsdQuestion("0.1240", at, "dispute"));
    expect(disputed.questionVerified).toBe(true);
  });

  it("reads each transaction's message once", async () => {
    const { client, ids, reads } = await setup();
    await client.listMarkets();
    await client.listMarkets();
    await client.getMarket(ids.reworded);
    expect(reads.sort()).toEqual([tx("a"), tx("b"), tx("c"), tx("e")]);
  });

  it("says a question could not be read, instead of not reproducible, and reads it again once the provider recovers", async () => {
    const control = { fail: true };
    const { client, ids } = await setup(control);
    const during = (await client.getMarket(ids.good))!;
    expect(during.question).toBeNull();
    expect(during.questionError).toBe("upstream trouble (HTTP 500)");
    expect(during.warnings?.map((w) => [w.code, w.level])).toContainEqual(["question-unread", "caution"]);
    expect(during.warnings?.some((w) => w.code === "question-unknown")).toBe(false);
    control.fail = false;
    const after = (await client.getMarket(ids.good))!;
    expect(after.question?.title).toBe("Will ADA/USD be at or above 0.1240 USD at 2026-12-11 18:30 UTC?");
    expect(after.questionError).toBeNull();
    // A message that reproduces nothing is "not found": no read error.
    const reworded = (await client.getMarket(ids.reworded))!;
    expect(reworded.question).toBeNull();
    expect(reworded.questionError).toBeNull();
    expect(reworded.warnings?.map((w) => w.code)).toContain("question-unknown");
  });
});


describe("Koios list requests", () => {
  it("cut a list at KOIOS_LIST_MAX entries, or sooner when the body would be too long", () => {
    const items = Array.from({ length: 250 }, (_, i) => i);
    expect(koiosRuns(items, (run) => ({ n: run })).map((r) => r.length)).toEqual([100, 100, 50]);
    const long = items.map((i) => String(i).padStart(300, "0"));
    const runs = koiosRuns(long, (run) => ({ n: run }));
    expect(runs.flat()).toEqual(long);
    for (const r of runs) expect(JSON.stringify({ n: r }).length).toBeLessThanOrEqual(KOIOS_BODY_MAX);
    expect(koiosRuns(["x".repeat(2 * KOIOS_BODY_MAX), "y"], (run) => run)).toEqual([["x".repeat(2 * KOIOS_BODY_MAX)], ["y"]]);
    expect(koiosRuns([], (run) => run)).toEqual([]);
  });
});

describe("questions from a market's creation, and from a provider still indexing it", () => {
  const at = Date.parse("2026-12-11T18:30:00Z");
  const terms = { threshold: "0.1240", observeAt: at };
  const TITLE = "Will ADA/USD be at or above 0.1240 USD at 2026-12-11 18:30 UTC?";
  const tx = (c: string) => h32(c);
  const T0 = 1_797_000_000_000;
  const clock = { now: T0 };
  afterEach(() => {
    vi.restoreAllMocks();
    clock.now = T0;
  });

  // Mesh's providers throw the HTTP answer as a JSON string.
  const httpError = (status: number, message: string) => JSON.stringify({ data: { status_code: status, message }, headers: {}, status });

  /**
   * Markets the question list lacks, each last written by `last`. `mints`
   * names the transaction that minted a market's beacon (its own `last` when
   * absent). Hashes and units in `unindexed` answer 404 (`<hash>/metadata`:
   * only the message does), transactions in `failing` 500; `blockTimes` (s)
   * is what txs/{hash} serves, else 404.
   */
  async function world(o: {
    markets: { id: string; last: string; hash: string }[];
    messages: Record<string, string[]>;
    mints?: Record<string, string>;
    unindexed?: Set<string>;
    failing?: Set<string>;
    blockTimes?: Record<string, number>;
    koios?: boolean;
  }) {
    vi.spyOn(Date, "now").mockImplementation(() => clock.now);
    const base = await marketDatum(h32("0"));
    const utxos: UTxO[] = o.markets.map((m) => ({
      input: { txHash: m.last, outputIndex: 0 },
      output: {
        address: ADDR.outcome,
        amount: [
          { unit: "lovelace", quantity: "3000000" },
          { unit: OUTCOME + m.id, quantity: "1" },
        ],
        plutusData: cbor(marketDatumToData({ ...base, marketId: m.id, questionHash: m.hash })),
      },
    }));
    const mintOf = (id: string) => o.mints?.[id] ?? o.markets.find((m) => m.id === id)?.last;
    const reads: string[] = [];
    const metadata = (h: string) => {
      if (o.failing?.has(h)) throw httpError(500, "upstream trouble");
      if (o.unindexed?.has(h) || o.unindexed?.has(`${h}/metadata`)) throw httpError(404, "The requested component has not been found.");
      return o.messages[h] ? [{ label: "674", json_metadata: { msg: o.messages[h] } }] : [];
    };
    const common = {
      async fetchAddressUTxOs(address: string) {
        return utxos.filter((u) => u.output.address === address);
      },
      async submitTx(): Promise<string> {
        throw new Error("not in this test");
      },
    };
    const blockfrost = {
      ...common,
      async get(url: string) {
        if (url.startsWith("assets/policy/")) return [];
        reads.push(url);
        let m = /^txs\/([0-9a-f]{64})\/metadata$/.exec(url);
        if (m) return metadata(m[1]!);
        m = /^txs\/([0-9a-f]{64})$/.exec(url);
        if (m) {
          const t = o.blockTimes?.[m[1]!];
          if (t === undefined || o.unindexed?.has(m[1]!)) throw httpError(404, "The requested component has not been found.");
          return { hash: m[1], block_time: t };
        }
        m = /^assets\/([0-9a-f]{120})$/.exec(url);
        if (m) {
          if (o.unindexed?.has(m[1]!)) throw httpError(404, "The requested component has not been found.");
          return { asset: m[1], initial_mint_tx_hash: mintOf(m[1]!.slice(56)) };
        }
        throw new Error(`unexpected GET ${url}`);
      },
    };
    const koios = Object.assign(Object.create(KoiosProvider.prototype) as KoiosProvider, {
      ...common,
      async get(url: string) {
        if (url.startsWith("policy_asset")) return [];
        throw new Error(`unexpected GET ${url}`);
      },
      async post(url: string, body: { _tx_hashes?: string[]; _asset_list?: [string, string][] }) {
        reads.push(`${url} ${JSON.stringify(body)}`);
        // Koios's public tier refuses a long body.
        if (JSON.stringify(body).length > KOIOS_BODY_MAX) throw httpError(413, "Request body too large");
        if (url === "tx_metadata") {
          // A row for every transaction Koios knows, with or without a message.
          return (body._tx_hashes ?? [])
            .filter((h) => !o.unindexed?.has(h) && !o.unindexed?.has(`${h}/metadata`))
            .map((h) => ({ tx_hash: h, metadata: o.messages[h] ? { 674: { msg: o.messages[h] } } : null }));
        }
        if (url === "tx_info") {
          return (body._tx_hashes ?? [])
            .filter((h) => !o.unindexed?.has(h) && o.blockTimes?.[h] !== undefined)
            .map((h) => ({ tx_hash: h, tx_timestamp: o.blockTimes![h] }));
        }
        if (url === "asset_info") {
          return (body._asset_list ?? [])
            .filter(([p, n]) => !o.unindexed?.has(p + n))
            .map(([p, n]) => ({ policy_id: p, asset_name: n, minting_tx_hash: mintOf(n) }));
        }
        throw new Error(`unexpected POST ${url}`);
      },
    });
    const provider = (o.koios ? koios : blockfrost) as unknown as ChainProvider;
    const client = new ChainClient({ provider, network: "preprod", deployment: RECORD, questions: async () => new Map() });
    return { client, reads };
  }

  async function fixture() {
    const hash = await sha256Hex(questionText(adaUsdQuestion("0.1240", at)));
    const id = h32("1");
    const created = tx("c");
    return { hash, id, created, creation: { [created]: creationLines({ marketId: id, questionHash: hash, terms }) } };
  }

  for (const koios of [false, true]) {
    it(`reads the beacon's minting transaction when the last one carries no message (${koios ? "Koios" : "Blockfrost"})`, async () => {
      const { hash, id, created, creation } = await fixture();
      // The market was last written by a proposal without a message.
      const { client, reads } = await world({ markets: [{ id, last: tx("d"), hash }], messages: creation, mints: { [id]: created }, koios });
      const m = (await client.listMarkets())[0]!;
      expect(m.question?.title).toBe(TITLE);
      expect(m.questionVerified).toBe(true);
      expect(m.questionError).toBeNull();
      expect(m.warnings?.some((w) => w.code.startsWith("question-"))).toBe(false);
      const n = reads.length;
      await client.listMarkets();
      expect(reads.length).toBe(n);
      if (koios) {
        expect(reads).toContain(`asset_info ${JSON.stringify({ _asset_list: [[OUTCOME, id]] })}`);
      } else {
        expect(reads).toEqual([`txs/${tx("d")}/metadata`, `assets/${OUTCOME}${id}`, `txs/${created}/metadata`]);
      }
    });
  }

  it("keeps a creation message for another market or another question out, and settles that once", async () => {
    const { hash, id, created, creation } = await fixture();
    const other = h32("2");
    const { client, reads } = await world({
      // The same creation, claimed by a market it did not create; and a market that hashed another question.
      markets: [
        { id: other, last: tx("e"), hash },
        { id, last: tx("d"), hash: h32("f") },
      ],
      messages: creation,
      mints: { [other]: created, [id]: created },
    });
    const ms = await client.listMarkets();
    for (const m of ms) {
      expect(m.question).toBeNull();
      expect(m.questionError).toBeNull();
      expect(m.warnings?.map((w) => w.code)).toContain("question-unknown");
    }
    const n = reads.length;
    await client.listMarkets();
    expect(reads.length).toBe(n);
  });

  it("says a brand-new market is still being indexed, then finds its question once the provider serves it", async () => {
    const { hash, id, created, creation } = await fixture();
    const unindexed = new Set([created, OUTCOME + id]);
    const { client } = await world({ markets: [{ id, last: created, hash }], messages: creation, unindexed });
    const early = (await client.getMarket(id))!;
    expect(early.question).toBeNull();
    expect(early.questionError).toBe(NOT_INDEXED);
    expect(early.warnings?.map((w) => [w.code, w.level])).toContainEqual(["question-unread", "caution"]);
    expect(early.warnings?.some((w) => w.code === "question-unknown")).toBe(false);
    clock.now += 30_000;
    unindexed.clear();
    const later = (await client.getMarket(id))!;
    expect(later.question?.title).toBe(TITLE);
    expect(later.questionError).toBeNull();
  });

  for (const koios of [false, true]) {
    it(`takes a 404 as no message once it has lasted a few minutes (${koios ? "Koios" : "Blockfrost"})`, async () => {
      const { hash, id, created, creation } = await fixture();
      const { client, reads } = await world({ markets: [{ id, last: created, hash }], messages: creation, unindexed: new Set([created]), koios });
      expect((await client.listMarkets())[0]!.questionError).toBe(NOT_INDEXED);
      clock.now += INDEX_LAG_MS - 1_000;
      expect((await client.listMarkets())[0]!.questionError).toBe(NOT_INDEXED);
      clock.now += 2_000;
      const late = (await client.listMarkets())[0]!;
      expect(late.questionError).toBeNull();
      expect(late.warnings?.map((w) => w.code)).toContain("question-unknown");
      // Settled: not read again.
      const n = reads.length;
      await client.listMarkets();
      expect(reads.length).toBe(n);
    });
  }

  for (const koios of [false, true]) {
    it(`takes a 404 on an old transaction's message as no message at once (${koios ? "Koios" : "Blockfrost"})`, async () => {
      const { hash, id, created, creation } = await fixture();
      // The provider knows the transaction, put in a block an hour ago, but has no message for it.
      const { client, reads } = await world({
        markets: [{ id, last: created, hash }],
        messages: creation,
        unindexed: new Set([`${created}/metadata`]),
        blockTimes: { [created]: (T0 - 3_600_000) / 1000 },
        koios,
      });
      const m = (await client.listMarkets())[0]!;
      expect(m.questionError).toBeNull();
      expect(m.warnings?.map((w) => w.code)).toContain("question-unknown");
      expect(reads).toContain(koios ? `tx_info ${JSON.stringify({ _tx_hashes: [created] })}` : `txs/${created}`);
    });
  }

  for (const koios of [false, true]) {
    it(`takes a 404 on an old market's beacon as no creation at once, by the age of its last transaction (${koios ? "Koios" : "Blockfrost"})`, async () => {
      const { hash, id } = await fixture();
      const last = tx("d");
      // The market was last written an hour ago by a transaction without a
      // message, and the provider does not know its beacon.
      const old = await world({
        markets: [{ id, last, hash }],
        messages: {},
        unindexed: new Set([OUTCOME + id]),
        blockTimes: { [last]: (T0 - 3_600_000) / 1000 },
        koios,
      });
      const m = (await old.client.listMarkets())[0]!;
      expect(m.questionError).toBeNull();
      expect(m.warnings?.map((w) => w.code)).toContain("question-unknown");
      // Last written a minute ago: the market may be new, so the 404 may be the indexer.
      const recent = await world({
        markets: [{ id, last, hash }],
        messages: {},
        unindexed: new Set([OUTCOME + id]),
        blockTimes: { [last]: (T0 - 60_000) / 1000 },
        koios,
      });
      expect((await recent.client.listMarkets())[0]!.questionError).toBe(NOT_INDEXED);
    });
  }

  it("counts a new run of 404s from its own start when the provider served the transaction in between", async () => {
    const { hash, id } = await fixture();
    const last = tx("d");
    const unindexed = new Set([last, OUTCOME + id]);
    const { client } = await world({ markets: [{ id, last, hash }], messages: {}, unindexed });
    expect((await client.listMarkets())[0]!.questionError).toBe(NOT_INDEXED);
    // Served a minute later, without a message; the beacon is still unknown.
    clock.now += 60_000;
    unindexed.delete(last);
    expect((await client.listMarkets())[0]!.questionError).toBe(NOT_INDEXED);
    // Then denied again, more than INDEX_LAG_MS after the earliest 404 and after the beacon's.
    clock.now += INDEX_LAG_MS + 1_000;
    unindexed.add(last);
    expect((await client.listMarkets())[0]!.questionError).toBe(NOT_INDEXED);
  });

  for (const koios of [false, true]) {
    it(`times a transaction's and a beacon's 404s from the same read, not one after the other (${koios ? "Koios" : "Blockfrost"})`, async () => {
      const { hash, id } = await fixture();
      const last = tx("d");
      // Neither the market's last transaction nor its beacon is known, and no block time either.
      const { client } = await world({ markets: [{ id, last, hash }], messages: {}, unindexed: new Set([last, OUTCOME + id]), koios });
      expect((await client.listMarkets())[0]!.questionError).toBe(NOT_INDEXED);
      // Both runs of 404s began at that read, so both have lasted INDEX_LAG_MS now.
      clock.now += INDEX_LAG_MS + 1_000;
      const late = (await client.listMarkets())[0]!;
      expect(late.questionError).toBeNull();
      expect(late.warnings?.map((w) => w.code)).toContain("question-unknown");
    });
  }

  it("reads many markets from Koios in requests it takes, so none reads as unread or not indexed", async () => {
    // 40 markets the question list lacks, each created by a transaction without a message.
    const markets = Array.from({ length: 40 }, (_, i) => {
      const n = i.toString(16).padStart(2, "0");
      return { id: n.repeat(32), last: `${n}d`.repeat(21) + "d", hash: h32("7") };
    });
    const { client, reads } = await world({ markets, messages: {}, koios: true });
    const ms = await client.listMarkets();
    expect(ms.length).toBe(40);
    for (const m of ms) {
      expect(m.questionError).toBeNull();
      expect(m.warnings?.map((w) => w.code)).toContain("question-unknown");
    }
    const bodies = (url: string) => reads.filter((r) => r.startsWith(`${url} `)).map((r) => r.slice(url.length + 1));
    const units = bodies("asset_info").map((b) => (JSON.parse(b)._asset_list as string[][]).map((u) => u[0]! + u[1]!));
    const hashes = bodies("tx_metadata").map((b) => JSON.parse(b)._tx_hashes as string[]);
    expect(units.length).toBeGreaterThan(1);
    expect(hashes.length).toBeGreaterThan(1);
    for (const b of [...bodies("asset_info"), ...bodies("tx_metadata")]) expect(b.length).toBeLessThanOrEqual(KOIOS_BODY_MAX);
    for (const run of [...units, ...hashes]) expect(run.length).toBeLessThanOrEqual(KOIOS_LIST_MAX);
    // Each beacon and each transaction asked for once.
    expect(units.flat().sort()).toEqual(markets.map((m) => OUTCOME + m.id).sort());
    expect(hashes.flat().sort()).toEqual(markets.map((m) => m.last).sort());
  });

  for (const koios of [false, true]) {
    it(`reads the beacons of several markets in one Koios request, and each beacon once (${koios ? "Koios" : "Blockfrost"})`, async () => {
      const { hash, id: y, created, creation } = await fixture();
      const [x, z] = [h32("3"), h32("5")];
      // None of the last transactions carries a message. Y's creation names its
      // question; X's creation is not indexed yet; Z's beacon is not either.
      const { client, reads } = await world({
        markets: [
          { id: z, last: tx("f"), hash: h32("6") },
          { id: x, last: tx("d"), hash: h32("7") },
          { id: y, last: tx("e"), hash },
        ],
        messages: creation,
        mints: { [x]: tx("a"), [y]: created },
        unindexed: new Set([tx("a"), OUTCOME + z]),
        koios,
      });
      const assetReads = () =>
        reads
          .filter((r) => r.startsWith("asset_info ") || r.startsWith("assets/"))
          .map((r) => (r.startsWith("assets/") ? [r.slice(7 + 56)] : (JSON.parse(r.slice(11))._asset_list as string[][]).map((u) => u[1]!)));
      const byId = new Map((await client.listMarkets()).map((m) => [m.datum.marketId, m]));
      expect(byId.get(y)!.question?.title).toBe(TITLE);
      expect(byId.get(x)!.questionError).toBe(NOT_INDEXED);
      expect(byId.get(z)!.questionError).toBe(NOT_INDEXED);
      const first = assetReads();
      if (koios) {
        expect(first.length).toBe(1);
        expect([...first[0]!].sort()).toEqual([x, y, z].sort());
      } else {
        expect(first.map((r) => r[0]).sort()).toEqual([x, y, z].sort());
      }
      // X and Z are looked up again; X's beacon is known, so only Z's is read.
      reads.length = 0;
      clock.now += 30_000;
      await client.listMarkets();
      expect(assetReads()).toEqual([[z]]);
    });
  }

  it("keeps each market's read error to itself when two markets ask the same question", async () => {
    const { hash } = await fixture();
    const [x, y] = [h32("3"), h32("4")];
    // X's transaction cannot be read just now; Y's reads fine and names no question.
    const { client } = await world({
      markets: [
        { id: x, last: tx("a"), hash },
        { id: y, last: tx("b"), hash },
      ],
      messages: {},
      failing: new Set([tx("a")]),
    });
    const byId = new Map((await client.listMarkets()).map((m) => [m.datum.marketId, m]));
    expect(byId.get(x)!.questionError).toBe("upstream trouble (HTTP 500)");
    expect(byId.get(y)!.questionError).toBeNull();
    expect(byId.get(y)!.warnings?.map((w) => w.code)).toContain("question-unknown");
    // And the other way round: Y listed ahead of X.
    const swapped = await world({
      markets: [
        { id: y, last: tx("b"), hash },
        { id: x, last: tx("a"), hash },
      ],
      messages: {},
      failing: new Set([tx("a")]),
    });
    const again = new Map((await swapped.client.listMarkets()).map((m) => [m.datum.marketId, m]));
    expect(again.get(x)!.questionError).toBe("upstream trouble (HTTP 500)");
    expect(again.get(y)!.questionError).toBeNull();
  });
});

describe("derived markets", () => {
  /**
   * Legs A and B (key resolvers, the listed question); X a combo of A and B
   * found through its creation's message; Y whose message states that combo
   * while its resolver is a conditional's instance; Z in the build's derived
   * record (no reads); W a combo whose question is listed nowhere and whose
   * cutoff is after A's. `failing` names markets whose creation's message
   * answers 500.
   */
  async function derivedWorld(opts: { failing?: Set<string> } = {}) {
    const [idA, idB, idX, idY, idZ, idW] = ["a", "b", "1", "2", "3", "4"].map(h32);
    const base = await marketDatum(idA);
    const combo = comboFormula([{ marketId: idA, side: "Yes" }, { marketId: idB, side: "Yes" }]);
    const cond = givenFormula(idA, idB);
    const onlyNo = comboFormula([{ marketId: idA, side: "No" }]);
    const hash = (f: typeof combo) => formulaHash(f, OUTCOME, 0);
    const legDoc = { title: QUESTION, description: "", sources: [], voidRule: "" };
    // As the CLI writes it: each leg named by its question.
    const qOf = (f: typeof combo) => derivedQuestion(f, [idA, idB].map((marketId) => ({ marketId, question: legDoc })), hash(f));
    const derivedDatum = async (id: string, f: typeof combo, resolverOf: typeof combo, over: Partial<MarketDatum> = {}): Promise<MarketDatum> => ({
      ...base,
      marketId: id,
      questionHash: await sha256Hex(questionText(qOf(f))),
      resolver: { kind: "single", credential: { kind: "script", hash: hash(resolverOf) } },
      ...over,
    });
    const datums: MarketDatum[] = [
      base,
      { ...(await marketDatum(idB)), cutoff: base.cutoff + 60_000 },
      await derivedDatum(idX, combo, combo),
      await derivedDatum(idY, combo, cond),
      await derivedDatum(idZ, onlyNo, onlyNo),
      await derivedDatum(idW, combo, combo, { cutoff: base.cutoff + 30_000, resolveAfter: base.cutoff + 30_000 }),
    ];
    const creation = (id: string) => h32("c").slice(0, 62) + id.slice(0, 2);
    const messages = new Map<string, string[]>([
      [creation(idX), formulaLines(idX, combo)],
      [creation(idY), formulaLines(idY, combo)],
      [creation(idW), formulaLines(idW, combo)],
    ]);
    const utxos: UTxO[] = datums.map((d, i) => ({
      input: { txHash: h32("e"), outputIndex: i },
      output: {
        address: ADDR.outcome,
        amount: [
          { unit: "lovelace", quantity: "3000000" },
          { unit: OUTCOME + d.marketId, quantity: "1" },
        ],
        plutusData: cbor(marketDatumToData(d)),
      },
    }));
    const reads: string[] = [];
    const provider = {
      async fetchAddressUTxOs(address: string, asset?: string) {
        return utxos.filter((u) => u.output.address === address && (asset === undefined || u.output.amount.some((a) => a.unit === asset)));
      },
      async get(url: string) {
        if (url === "blocks/latest") return { time: NOW / 1000 };
        if (url.startsWith("assets/policy/")) return [];
        reads.push(url);
        let m = /^assets\/([0-9a-f]{120})$/.exec(url);
        if (m) return { asset: m[1], initial_mint_tx_hash: creation(m[1]!.slice(56)) };
        m = /^txs\/([0-9a-f]{64})\/metadata$/.exec(url);
        if (m) {
          if ([...(opts.failing ?? [])].some((id) => creation(id) === m![1])) throw JSON.stringify({ data: { message: "upstream trouble" }, headers: {}, status: 500 });
          const msg = messages.get(m[1]!);
          return msg ? [{ label: "674", json_metadata: { msg } }] : [];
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
      deployment: RECORD,
      // X's, Y's and Z's questions are listed; W's is not.
      questions: () => questionIndex([QUESTION, qOf(combo), qOf(onlyNo)]),
      derived: () => [{ marketId: idZ, formula: onlyNo }],
    });
    return { client, reads, ids: { idA, idB, idX, idY, idZ, idW }, combo, onlyNo, hash, creation };
  }

  it("finds a derived market's formula from the record or its creation, only when it hashes to the resolver, and lists its legs", async () => {
    const { client, reads, ids, combo, onlyNo, hash, creation } = await derivedWorld();
    const ms = await client.listMarkets();
    const of = (id: string) => ms.find((m) => m.datum.marketId === id)!;

    const x = of(ids.idX);
    expect(x.derived).toMatchObject({ formula: combo, hash: hash(combo) });
    expect(x.derived!.legs!.map((l) => [l.marketId, l.title, l.status.type])).toEqual([
      [ids.idA, QUESTION, "Open"],
      [ids.idB, QUESTION, "Open"],
    ]);
    expect(x.labels.resolver).toBe("other markets: a combo of 2 legs");
    expect(x.warnings).toEqual([]);

    // Its message states a combo, but its resolver is a conditional's instance: not believed.
    const y = of(ids.idY);
    expect(y.derived ?? null).toBeNull();
    expect(y.labels.resolver).toBe("a script unknown to this app");
    expect(y.warnings!.map((w) => w.code)).toContain("resolver-unknown");

    // From the record, with no read of its creation.
    const z = of(ids.idZ);
    expect(z.derived).toMatchObject({ formula: onlyNo, hash: hash(onlyNo) });
    expect(z.labels.resolver).toBe("other markets: a combo of 1 leg");
    expect(reads.some((r) => r.includes(ids.idZ) || r.includes(creation(ids.idZ)))).toBe(false);

    // W's question is listed nowhere: rebuilt from its formula and its legs' questions, with no read of a question.
    const w = of(ids.idW);
    expect(w.question?.title).toBe(`Will "${QUESTION}" end Yes and "${QUESTION}" end Yes?`);
    expect(w.questionVerified).toBe(true);
    // Its trading closes after leg A's: serious, so it is left out of the default list.
    expect(w.warnings!.map((m) => [m.code, m.level])).toEqual([["derived-leg-closes-first", "serious"]]);

    // The legs themselves are plain markets.
    expect(of(ids.idA).derived ?? null).toBeNull();

    // Read once per market: X, Y and W's beacons and creations, and nothing on the next read.
    expect(reads.filter((r) => r.startsWith("assets/")).length).toBe(3);
    expect(reads.filter((r) => r.endsWith("/metadata")).length).toBe(3);
    const before = reads.length;
    await client.listMarkets();
    expect(reads.length).toBe(before);

    // The market page reads the legs from one market list.
    const page = (await client.getMarket(ids.idX))!;
    expect(page.derived!.legs!.map((l) => l.marketId)).toEqual([ids.idA, ids.idB]);
    expect(page.warnings).toEqual([]);
  });

  it("a creation whose message could not be read is tried again on the next read, and meanwhile keeps the warning", async () => {
    const failing = new Set<string>();
    const { client, ids, combo } = await derivedWorld({ failing });
    failing.add(ids.idX);
    const first = (await client.getMarket(ids.idX))!;
    expect(first.derived ?? null).toBeNull();
    expect(first.warnings!.map((w) => w.code)).toContain("resolver-unknown");
    failing.clear();
    const again = (await client.getMarket(ids.idX))!;
    expect(again.derived?.formula).toEqual(combo);
    expect(again.warnings).toEqual([]);
  });
});

describe("price cover", () => {
  const cutoff = 1_800_000_000_000;
  const question = adaUsdQuestion("0.5000", cutoff);
  const stage = (): StageMarket[] => [
    { label: "M-OPEN", target: "open", marketId: h32("a"), threshold: null, questionHash: null, observeAt: null, observation: null, proposed: null, decided: null, txs: {}, bond: null },
  ];
  const coverWorld = () => world(VENUE_RECORD, book, { stage, questionA: question });

  // Quoting and writing build transaction parts, which need compiled scripts: the SDK's
  // suite (off-chain/src/verdict/protect.test.ts) runs them on the TxEmulator, and
  // ../cover.test.ts runs the data layer's half on the demo client.
  it("finds the market asking about ADA at 0.50 on that date, and only that one", async () => {
    const { client, idA } = await coverWorld();
    const found = await client.findCover({ holding: 1_000n * 1_000_000n, worry: "0.50", date: cutoff });
    // B's question is unknown: never offered.
    expect(found).toEqual([
      { marketId: idA, threshold: "0.5000", observeAt: cutoff, exact: true, thresholdGapBps: 0, dateGapMs: 0, collateral: TUSD_CLASS, unit: 1_000_000n, cutoff },
    ]);
    expect(await client.findCover({ holding: 1_000n * 1_000_000n, worry: "0.50", date: cutoff + 10 * 86_400_000 })).toEqual([]);
  });

  it("refuses to write cover at a premium of a unit or more, or on a market that is not the ADA/USD question, before building anything", async () => {
    const { client, idA } = await coverWorld();
    await expect(client.previewWriteCover({ marketId: idA, sets: 2n, premium: 1_000_000n })).rejects.toThrow(/below the unit/);
    await expect(client.previewWriteCover({ marketId: idA, sets: 0n, premium: 400_000n })).rejects.toThrow(/positive number of sets/);
    const plain = await world(VENUE_RECORD, book, { stage });
    await expect(plain.client.previewWriteCover({ marketId: idA, sets: 2n, premium: 400_000n })).rejects.toThrow(/cannot cover a price/);
    await expect(plain.client.quoteCover(idA, { holding: 1_000_000_000n, worry: "0.50", date: cutoff })).rejects.toThrow(/cannot cover a price/);
  });

  it("offers nothing on a market whose question is not the ADA/USD question", async () => {
    const { client } = await world(VENUE_RECORD, book, { stage });
    expect(await client.findCover({ holding: 1_000_000_000n, worry: "0.50", date: cutoff })).toEqual([]);
  });
});
