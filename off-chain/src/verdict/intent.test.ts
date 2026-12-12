// Build-for-me (spec §11): every intent built by the SDK's own builders passes
// checkIntent and lands on the TxEmulator; every way a malicious server could
// bend the transaction is refused before the caller signs (CI1-CI7). Each
// refusal is recorded for the attack report, as a script rejection would be.

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  certificate,
  collateral,
  collateralReturn,
  core,
  guard,
  message,
  output,
  pubKeyAddress,
  referenceInput,
  serializeAddressObj,
  serializeRewardAddress,
  TxBuilder,
  type TxPart,
  withdrawal,
} from "@meshsdk/core";

import { type Failure, recordRejection, writeAttackReport } from "./attacks.testkit.js";
import { type Key, makeKey, setupWorld, type World } from "./emulator.testkit.js";
import {
  buildIntent,
  checkIntent,
  type Intent,
  IntentError,
  IntentReadError,
  type IntentServer,
  intentAction,
  type IntentChain,
  type IntentCheck,
  intentToJson,
  parseIntent,
  resolveTxInputs,
} from "./intent.js";
import { fillSpendTo, orderNext, poolOut, swap } from "./mutate.testkit.js";
import {
  type Action,
  buyParts,
  compose,
  faucetParts,
  fillOrderParts,
  mintSetParts,
  openCurveParts,
  orderNextLabel,
  placeOrderParts,
  proposeResolutionParts,
  upperBound,
} from "./parts.js";
import { orderDatumToData, plutusAddressFromBech32, poolDatumToData } from "./codec.js";
import { listCurves, openingReserves } from "./curve.js";
import { canonical, collateralUnit, listOrders, type MarketUtxo } from "./readers.js";
import { createMarket, faucet, keyCred, market, mintSets, orders, pools, positions, sides, TTL, tusdOf } from "./scenario.testkit.js";

let base: World;
let marketId: string;
let other: string;

/** The caller: a key with a stake credential, as wallets hold them. */
type Caller = Key & { stakePkh: string; reward: string };

function makeCaller(): Caller {
  const k = makeKey();
  const stake = makeKey();
  return {
    ...k,
    stakePkh: stake.pkh,
    address: serializeAddressObj(pubKeyAddress(k.pkh, stake.pkh), 0),
    reward: serializeRewardAddress(stake.pkh, false, 0),
  };
}

const ONE = 1_000_000n;

beforeAll(async () => {
  base = await setupWorld();
  const w = base;
  const [mm] = w.traders;
  await faucet(w, mm!, 500_000_000n);
  marketId = (await createMarket(w, { unit: ONE })).marketId;
  other = (await createMarket(w, { unit: ONE })).marketId;
  for (const id of [marketId, other]) {
    await mintSets(w, mm!, id, 20n);
    const md = (await market(w, id)).datum;
    const { yes, no } = sides(w, id);
    const own = keyCred(mm!);
    const common = { owner: own, market: md, now: w.now() };
    await w.send(mm!, [
      placeOrderParts(w.ctx, { ...common, offer: yes, amount: 10n, ask: w.tusd, price: { num: 620_000n, den: 1n }, label: "yesAsk" }),
      placeOrderParts(w.ctx, { ...common, offer: w.tusd, amount: 10n * 550_000n, ask: yes, price: { num: 1n, den: 550_000n }, minFill: 550_000n, label: "yesBid" }),
      placeOrderParts(w.ctx, { ...common, offer: no, amount: 10n, ask: w.tusd, price: { num: 450_000n, den: 1n }, label: "noAsk" }),
      placeOrderParts(w.ctx, { ...common, offer: w.tusd, amount: 10n * 400_000n, ask: no, price: { num: 1n, den: 400_000n }, minFill: 400_000n, label: "noBid" }),
    ]);
  }
}, 120_000);

afterAll(() => writeAttackReport("intent", "off-chain/src/verdict/intent.test.ts"));

/** A forked ledger with a funded caller holding 5 sets of the market. */
async function world(): Promise<{ w: World; caller: Caller; mallory: Key }> {
  const w = await base.fork();
  const caller = makeCaller();
  w.em.fund(caller.address, { lovelace: 300_000_000n });
  w.em.fund(caller.address, { lovelace: 50_000_000n });
  await w.send(caller, faucetParts(w.ctx, { amount: 100_000_000n }));
  await mintSets(w, caller, marketId, 5n);
  return { w, caller, mallory: w.traders[2]! };
}

async function chainFor(w: World, i: Intent, owner?: Key): Promise<IntentChain> {
  const m = await market(w, i.marketId);
  return {
    market: m,
    pools: await pools(w, i.marketId),
    orders: await orders(w, i.marketId),
    settings: (await w.config()).utxo,
    ownOrders: owner ? await listOrders(w.em, w.scripts, { owner: keyCred(owner), allowEmpty: true }) : [],
  };
}

/** What an honest server returns for `i`. */
async function serverAction(w: World, i: Intent, caller: Key): Promise<Action> {
  return intentAction(w.ctx, i, await chainFor(w, i, caller), w.now()).action;
}

/** The caller's check, with the market and the inputs read by the caller. */
async function check(w: World, tx: string, i: Intent, caller: Key, opts: { md?: MarketUtxo; drop?: boolean } = {}): Promise<IntentCheck> {
  const md = opts.md ?? (await market(w, i.marketId));
  let utxos = await resolveTxInputs(tx, w.em);
  if (opts.drop) utxos = utxos.slice(1);
  return checkIntent(tx, i, caller.address, { scripts: w.scripts, market: md.datum, utxos, clock: w.builder, now: w.now() });
}

const CHECK: Failure = { tag: "CHECK", index: 0, label: "checkIntent", part: "checkIntent", logs: [] };

/** Expect a refusal citing `rule` with a reason matching `why`, and record it. */
function refused(r: IntentCheck, note: string, why: RegExp): void {
  expect(r.ok, `expected a refusal: ${note}`).toBe(false);
  if (r.ok) return;
  expect(r.reasons.join("\n")).toMatch(why);
  recordRejection([CHECK], note);
}

const buyIntent = (caller: Key, extra: Partial<Intent> = {}): Intent => ({
  action: "buy",
  marketId,
  side: "Yes",
  quantity: 3n,
  price: 650_000n,
  address: caller.address,
  ...extra,
});

/** The same transaction marked is_valid false: the ledger then only takes its collateral, and only if a script fails. */
function markInvalid(tx: string): string {
  const t = core.deserializeTx(tx);
  const aux = t.auxiliaryData();
  return `84${t.body().toCbor()}${t.witnessSet().toCbor()}f4${aux ? aux.toCbor() : "f6"}`;
}

/** A builder that does not run the scripts (every redeemer gets a fixed budget): a server can hand out a transaction the chain would refuse. */
const unchecked = (w: World) => {
  const tags = ["SPEND", "MINT", "CERT", "REWARD", "VOTE", "PROPOSE"] as const;
  const evaluator = {
    async evaluateTx(tx: string) {
      const rs = core.deserializeTx(tx).witnessSet().redeemers()?.values() ?? [];
      return rs.map((r) => ({ tag: tags[Number(r.tag())]!, index: Number(r.index()), budget: { mem: 1_000_000, steps: 400_000_000 } }));
    },
  };
  return new TxBuilder({ network: "preprod", provider: w.em, evaluator: evaluator as unknown as ConstructorParameters<typeof TxBuilder>[0]["evaluator"] });
};

describe("build-for-me on the TxEmulator: honest servers", () => {
  it("every intent the SDK builds passes checkIntent and lands", async () => {
    const { w, caller } = await world();
    const intents: Intent[] = [
      buyIntent(caller),
      buyIntent(caller, { quantity: 2n, route: "mint", price: 700_000n }),
      { action: "sell", marketId, side: "Yes", quantity: 2n, price: 500_000n, address: caller.address },
      { action: "sell", marketId, side: "No", quantity: 1n, price: 300_000n, route: "book", address: caller.address },
      { action: "mint", marketId, quantity: 2n, address: caller.address },
      { action: "burn", marketId, quantity: 1n, address: caller.address },
      { action: "order-place", marketId, side: "No", kind: "ask", quantity: 2n, price: 480_000n, address: caller.address },
      { action: "order-place", marketId, side: "Yes", kind: "bid", quantity: 3n, price: 500_000n, minFill: 2n, address: caller.address },
    ];
    for (const i of intents) {
      // The intent survives its JSON form.
      expect(parseIntent(JSON.parse(JSON.stringify(intentToJson(i))))).toEqual(i);
      const built = await w.build(caller, await serverAction(w, i, caller));
      const r = await check(w, built.tx, i, caller);
      expect(r, `${i.action} ${i.side ?? ""} ${i.route ?? ""}`).toMatchObject({ ok: true });
      if (r.ok) expect(r.summary).toMatch(new RegExp(`^${i.action} on market`));
      await built.sign({ signers: [caller.signer] });
      await built.submit();
    }
    // Then cancel both resting orders, by name.
    const mine = await listOrders(w.em, w.scripts, { owner: keyCred(caller), allowEmpty: true });
    expect(mine).toHaveLength(2);
    const cancel: Intent = { action: "order-cancel", marketId, quantity: 0n, orders: mine.map((o) => o.utxo.input), address: caller.address };
    const built = await w.build(caller, await serverAction(w, cancel, caller));
    expect(await check(w, built.tx, cancel, caller)).toMatchObject({ ok: true });
    await built.sign({ signers: [caller.signer] });
    await built.submit();
    expect(await listOrders(w.em, w.scripts, { owner: keyCred(caller), allowEmpty: true })).toHaveLength(0);
  });

  it("a redemption passes once the market is final, and is owed in full", async () => {
    const { w, caller } = await world();
    const m = await market(w, marketId);
    w.advanceTo(m.datum.resolveAfter);
    const p = proposeResolutionParts(w.ctx, { market: m, outcome: "Yes", auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL });
    await w.send(w.resolver, p);
    w.advanceTo(p.finalizeAfter + 1);
    const i: Intent = { action: "redeem", marketId, side: "Yes", quantity: 5n, address: caller.address };
    const built = await w.build(caller, await serverAction(w, i, caller));
    const r = await check(w, built.tx, i, caller);
    expect(r).toMatchObject({ ok: true });
    if (r.ok) expect(r.flows.net[w.scripts.testUsd.unit]).toBe(5n * ONE);
    const before = tusdOf(w, caller);
    await built.sign({ signers: [caller.signer] });
    await built.submit();
    expect(tusdOf(w, caller) - before).toBe(5n * ONE);
  });

  it("parseIntent refuses what an action does not take, and a buy without a limit", () => {
    const a = "addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp";
    expect(() => parseIntent({ action: "buy", market: "ab".repeat(32), side: "yes", quantity: "1", address: a })).toThrow(/price limit/);
    expect(() => parseIntent({ action: "mint", market: "ab".repeat(32), side: "yes", quantity: "1", address: a })).toThrow(/does not take "side"/);
    expect(() => parseIntent({ action: "buy", market: "ab".repeat(32), side: "yes", quantity: "1", price: "0.5", address: a, fee: 1 })).toThrow(/Unknown field/);
    expect(() => parseIntent({ action: "buy", market: "zz", side: "yes", quantity: "1", price: "0.5", address: a })).toThrow(/64 hex/);
    expect(() => parseIntent({ action: "buy", market: "ab".repeat(32), side: "yes", quantity: "0", price: "0.5", address: a })).toThrow(/whole number/);
    expect(() => parseIntent({ action: "buy", market: "ab".repeat(32), side: "yes", quantity: "1", price: "0.1234567", address: a })).toThrow(/6 places/);
    expect(parseIntent({ action: "buy", market: "AB".repeat(32), side: "YES", quantity: 2, price: "0.37", address: a })).toMatchObject({
      marketId: "ab".repeat(32),
      side: "Yes",
      quantity: 2n,
      price: 370_000n,
    });
  });
});

/** A build server on the emulator, as the hosted function wires one to its provider. */
function server(w: World, over: Partial<IntentServer> = {}): IntentServer {
  return {
    scripts: w.scripts,
    fetcher: w.em,
    callerUtxos: (a) => w.em.fetchAddressUTxOs(a),
    builder: w.builder,
    refs: async () => w.ctx.refs ?? {},
    now: async () => w.now(),
    ...over,
  };
}

describe("build-for-me: the build server (buildIntent)", () => {
  it("reads the chain, builds, checks its own transaction, and the caller's check agrees", async () => {
    const { w, caller } = await world();
    for (const i of [
      buyIntent(caller),
      { action: "mint", marketId, quantity: 1n, address: caller.address } as Intent,
      { action: "order-place", marketId, side: "Yes", kind: "ask", quantity: 1n, price: 700_000n, address: caller.address } as Intent,
    ]) {
      const b = await buildIntent(server(w), i);
      expect(b.summary).toMatch(new RegExp(`^${i.action} on market`));
      expect(b.validUntil).toBeLessThanOrEqual(w.now() + 11 * 60_000);
      expect(await check(w, b.tx, i, caller)).toMatchObject({ ok: true });
      if (i.action === "buy") expect(b.quote).toMatchObject({ side: "Yes", qty: 3n });
    }
    // The last one lands as built.
    const i = { action: "burn", marketId, quantity: 1n, address: caller.address } as Intent;
    const b = await buildIntent(server(w), i);
    const before = tusdOf(w, caller);
    const tx = await w.builder.fromCbor(b.tx);
    await tx.sign({ signers: [caller.signer] });
    await tx.submit();
    expect(tusdOf(w, caller) - before).toBe(ONE);
  });

  it("refuses a market that does not exist, an empty address, and a buy the address cannot pay for", async () => {
    const { w, caller } = await world();
    await expect(buildIntent(server(w), buyIntent(caller, { marketId: "ab".repeat(32) }))).rejects.toThrow(IntentError);
    const empty = makeCaller();
    await expect(buildIntent(server(w), buyIntent(empty))).rejects.toThrow(/holds no UTxO/);
    const poor = makeCaller();
    w.em.fund(poor.address, { lovelace: 3_000_000n });
    await expect(buildIntent(server(w), buyIntent(poor))).rejects.toThrow(IntentError);
  });

  it("a failed read says which read failed and nothing of the provider", async () => {
    const { w, caller } = await world();
    const secret = "https://cardano-preprod.blockfrost.example/key-0123456789abcdef/api/v0";
    const failing = async () => {
      throw new Error(`Request to ${secret}/addresses failed`);
    };
    for (const over of [{ callerUtxos: failing }, { now: failing }, { refs: failing }]) {
      const e = await buildIntent(server(w, over), buyIntent(caller)).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(IntentReadError);
      expect(String((e as Error).message)).not.toMatch(/blockfrost|key-|https?:/);
    }
  });
});

describe("build-for-me: what checkIntent refuses from a malicious server", () => {
  it("A120 (CI5): drain the wallet with an extra output to the server's address", async () => {
    const { w, caller, mallory } = await world();
    const i = buyIntent(caller);
    const honest = await serverAction(w, i, caller);
    const drain: Action = { ...honest, parts: [...honest.parts, output({ address: mallory.address, value: { lovelace: 40_000_000n } })] };
    const built = await w.build(caller, drain); // a valid transaction: the chain would accept it
    refused(await check(w, built.tx, i, caller), "CI5: an extra output pays 40 ADA of the caller's to another address", /CI5: output \d+ pays addr_test1/);
  });

  it("A120 (CI6): drain the caller's tokens into an output of the server's", async () => {
    const { w, caller, mallory } = await world();
    const i = buyIntent(caller);
    const honest = await serverAction(w, i, caller);
    const no = w.scripts.pool.hash + sides(w, marketId).no.name;
    const built = await w.build(caller, { ...honest, parts: [...honest.parts, output({ address: mallory.address, value: { [no]: 5n } })] });
    refused(await check(w, built.tx, i, caller), "CI6: the caller's 5 NO paid to another address inside a buy of YES", /CI6: a buy spends none of the caller's other side/);
  });

  it("A121 (CI3, CI4, CI6): swap the market for another one", async () => {
    const { w, caller } = await world();
    const i = buyIntent(caller);
    // The book route on the other market: it fills that market's ask and pays out its YES.
    const book = await w.build(caller, await serverAction(w, { ...i, marketId: other }, caller));
    refused(await check(w, book.tx, i, caller), "CI4: a buy of this market filled from another market's book", /CI4: it fills order .* not in this market's book/);
    // The mint route on the other market: it mints that market's sets.
    const mint = await w.build(caller, await serverAction(w, { ...i, marketId: other, route: "mint", price: 700_000n }, caller));
    refused(await check(w, mint.tx, { ...i, route: "mint", price: 700_000n }, caller), "CI3: a buy of this market that mints another market's sets", /CI3: it mints or burns .*not this market's YES or NO/);
  });

  it("A122 (CI5): add an order owned by the server, funded by the caller", async () => {
    const { w, caller, mallory } = await world();
    const i = buyIntent(caller);
    const md = (await market(w, marketId)).datum;
    const honest = await serverAction(w, i, caller);
    const theirs = placeOrderParts(w.ctx, { owner: keyCred(mallory), offer: w.tusd, amount: 20n * 100_000n, ask: sides(w, marketId).yes, price: { num: 1n, den: 100_000n }, market: md, now: w.now() });
    const built = await w.build(caller, [honest, { parts: theirs.parts, window: {} }]);
    refused(await check(w, built.tx, i, caller), "CI5: a new order owned by the server rides along with a buy", /CI5: output \d+ places a new order, which a buy does not/);
  });

  it("A123 (CI5): change the price of the order the caller places", async () => {
    const { w, caller } = await world();
    const i: Intent = { action: "order-place", marketId, side: "No", kind: "ask", quantity: 2n, price: 480_000n, address: caller.address };
    const cheaper = await w.build(caller, await serverAction(w, { ...i, price: 300_000n }, caller));
    refused(await check(w, cheaper.tx, i, caller), "CI5: the caller's ask placed at 0.30 instead of 0.48", /CI5: output \d+ places the order at another price/);
    const bigger = await w.build(caller, await serverAction(w, { ...i, quantity: 4n }, caller));
    refused(await check(w, bigger.tx, i, caller), "CI5: the caller's ask placed for 4 tokens instead of 2", /offers 4 where the intent offers 2/);
    const owned = placeOrderParts(w.ctx, {
      owner: keyCred(w.traders[2]!),
      offer: sides(w, marketId).no,
      amount: 2n,
      ask: w.tusd,
      price: { num: 480_000n, den: 1n },
      market: (await market(w, marketId)).datum,
      now: w.now(),
    });
    const stolen = await w.build(caller, { parts: owned.parts, window: {} });
    refused(await check(w, stolen.tx, i, caller), "CI5: the caller's ask placed with the server as its owner", /owned by someone other than the caller/);
  });

  it("A123 (CI6): pay above the buy's limit by overpaying an order the server owns", async () => {
    const { w, caller } = await world();
    const i = buyIntent(caller); // 3 YES at most 0.65 each
    const ask = (await orders(w, marketId)).find((o) => o.book?.side === "Yes" && o.book.kind === "ask")!;
    // F3 only asks for at least the order's price: 0.95 per token is accepted on chain.
    const over = fillOrderParts(w.ctx, { order: ask, take: 3n, give: 3n * 950_000n, now: w.now() });
    const built = await w.build(caller, over);
    refused(await check(w, built.tx, i, caller), "CI6: 3 YES bought at 0.95 each against a limit of 0.65", /CI6: a buy of 3 at most 650000 per token pays at most 1950000/);
    // Within a loose limit the overpayment is still refused: each fill pays the order's own price.
    const loose = { ...i, price: 1_000_000n };
    refused(await check(w, built.tx, loose, caller), "CI6: 3 YES bought at 0.95 from an ask of 0.62, inside a limit of 1.00", /CI6: output \d+ pays the order 2850000 for 3, above its own price \(it asks 1860000\)/);
  });

  it("A128 (CI6): a buy by the mint route that leaves extra collateral in the pool, inside the limit", async () => {
    const { w, caller } = await world();
    const md = (await market(w, marketId)).datum;
    const i = buyIntent(caller, { quantity: 2n, route: "mint", price: 900_000n });
    const honest = await serverAction(w, i, caller);
    const total = (await pools(w, marketId)).reduce((s, p) => s + p.collateral, 0n);
    const fat = swap(honest, "pool", [poolOut(w.ctx, md, total + 2n * ONE + 10_000n + 300_000n)]);
    const built = await w.build(caller, fat);
    refused(await check(w, built.tx, i, caller), "CI6: a buy of 2 by the mint route that puts 0.30 more than the deposit into the pool", /CI6: the pools take 2310000 where the accountant's rule is 2010000/);
  });

  it("A124 (CI3): add a mint, of another token or of extra sets", async () => {
    const { w, caller, mallory } = await world();
    const i = buyIntent(caller);
    const honest = await serverAction(w, i, caller);
    const faucet = await w.build(caller, [honest, faucetParts(w.ctx, { amount: 1n })]);
    refused(await check(w, faucet.tx, i, caller), "CI3: a buy that also mints a token under another policy", /CI3: it mints or burns .*not this market's YES or NO/);
    // Mint route with one set more than asked, the extra YES paid to the server.
    const mi = buyIntent(caller, { quantity: 2n, route: "mint", price: 700_000n });
    const chain = await chainFor(w, mi, caller);
    const extra = mintSetParts(w.ctx, { market: chain.market, settings: chain.settings!, pools: chain.pools, k: 3n, now: w.now() });
    const yes = w.scripts.pool.hash + sides(w, marketId).yes.name;
    const no = w.scripts.pool.hash + sides(w, marketId).no.name;
    const built = await w.build(caller, [extra, { parts: [output({ address: mallory.address, value: { [yes]: 1n, [no]: 3n } })], window: {} }]);
    refused(await check(w, built.tx, mi, caller), "CI3: a buy of 2 by the mint route that mints 3 sets", /CI3: a buy of 2 mints nothing or exactly 2 sets/);
  });

  it("A125 (CI5, CI2): move the caller's stake: change under another stake key, or a delegation certificate", async () => {
    const { w, caller, mallory } = await world();
    const i = buyIntent(caller);
    const honest = compose(await serverAction(w, i, caller));
    const theirs = serializeAddressObj(pubKeyAddress(caller.pkh, mallory.pkh), 0);
    const built = await w.builder.build(honest, { payer: { changeAddress: theirs, utxos: w.em.utxos({ address: caller.address }) } });
    refused(await check(w, built.tx, i, caller), "CI5: the caller's change paid to its payment key under the server's stake key", /pays the caller's key under another stake credential/);
    const deleg = await w.build(caller, [...honest, certificate.voteDelegation({ stake: caller.reward, drep: "alwaysNoConfidence" }) as TxPart]);
    refused(await check(w, deleg.tx, i, caller), "CI2: a buy that also delegates the caller's vote", /CI2: the transaction carries a certificate/);
  });

  it("A126 (CI2): add a withdrawal from the caller's reward account", async () => {
    const { w, caller } = await world();
    const i = buyIntent(caller);
    const honest = compose(await serverAction(w, i, caller));
    const built = await w.build(caller, [...honest, withdrawal.pubKey({ rewardAddress: caller.reward, amount: 0n }) as TxPart]);
    refused(await check(w, built.tx, i, caller), "CI2: a buy that also withdraws from the caller's reward account", /CI2: it withdraws from stake_test/);
  });

  it("A127 (CI7): send the collateral return to someone else, or put up someone else's collateral", async () => {
    const { w, caller, mallory } = await world();
    const i: Intent = { action: "mint", marketId, quantity: 1n, address: caller.address };
    const honest = compose(await serverAction(w, i, caller));
    const built = await w.build(caller, [...honest, collateralReturn({ address: mallory.address })]);
    refused(await check(w, built.tx, i, caller), "CI7: the collateral return of a mint paid to another address", /CI7: the collateral return goes to addr_test1/);
    const theirs = w.em.utxos({ address: mallory.address }).find((u) => u.output.amount.length === 1)!;
    const coll = await w.build(caller, [...honest, collateral({ utxo: theirs })]);
    refused(await check(w, coll.tx, i, caller), "CI7: a mint whose collateral input is not the caller's", /CI7: collateral input .* is not the caller's/);
  });

  it("A128 (CI6): short-pay an exit, or over-take a deposit, leaving the difference in the pool", async () => {
    const { w, caller } = await world();
    const md = (await market(w, marketId)).datum;
    const burn: Intent = { action: "burn", marketId, quantity: 2n, address: caller.address };
    const honest = await serverAction(w, burn, caller);
    const total = (await pools(w, marketId)).reduce((s, p) => s + p.collateral, 0n);
    // The accountant only bounds what leaves the pools: keeping one unit more is accepted on chain.
    const short = swap(honest, "pool", [poolOut(w.ctx, md, total - 2n * ONE + ONE)]);
    const built = await w.build(caller, short);
    refused(await check(w, built.tx, burn, caller), "CI6: a burn of 2 sets that pays the caller 1 unit and keeps the other in the pool", /CI6: a burn of 2 sets pays the caller 2000000/);
    const mint: Intent = { action: "mint", marketId, quantity: 2n, address: caller.address };
    const m = await serverAction(w, mint, caller);
    const over = swap(m, "pool", [poolOut(w.ctx, md, total + 2n * ONE + 10_000n + ONE)]);
    const built2 = await w.build(caller, over);
    refused(await check(w, built2.tx, mint, caller), "CI6: a mint of 2 sets that deposits a unit more than it and its fee", /CI6: a mint of 2 sets deposits exactly 2000000 plus the fee/);
  });

  it("A129 (CI5, CI6): put more of the caller's tokens into the order it places", async () => {
    const { w, caller } = await world();
    const i: Intent = { action: "order-place", marketId, side: "No", kind: "ask", quantity: 2n, price: 480_000n, address: caller.address };
    const md = (await market(w, marketId)).datum;
    const fat = placeOrderParts(w.ctx, { owner: keyCred(caller), offer: sides(w, marketId).no, amount: 2n, ask: w.tusd, price: { num: 480_000n, den: 1n }, market: md, now: w.now() });
    const yes = w.scripts.pool.hash + sides(w, marketId).yes.name;
    const stuffed = swap({ parts: fat.parts, window: {} }, "order", [
      output({ label: "order", address: w.scripts.order.address, value: { lovelace: fat.lovelace, [w.scripts.pool.hash + sides(w, marketId).no.name]: 2n, [yes]: 3n }, datum: { type: "inline", data: orderDatumToData(fat.datum) } }),
    ]);
    const built = await w.build(caller, stuffed);
    refused(await check(w, built.tx, i, caller), "CI5: the caller's ask also holds 3 of its YES", /CI5: output \d+ puts .* in the order/);
  });

  it("A130 (CI7, CI5): inflate the fee, or lock extra lovelace in the caller's order", async () => {
    const { w, caller } = await world();
    const i = buyIntent(caller);
    const honest = compose(await serverAction(w, i, caller));
    const built = await w.builder.build(honest, { payer: caller.address, fee: 5_000_000n });
    refused(await check(w, built.tx, i, caller), "CI7: a buy with a 5 ADA fee", /CI7: the fee is 5000000 lovelace, more than 2000000/);
    const place: Intent = { action: "order-place", marketId, side: "Yes", kind: "ask", quantity: 1n, price: 700_000n, address: caller.address };
    const md = (await market(w, marketId)).datum;
    const heavy = placeOrderParts(w.ctx, { owner: keyCred(caller), offer: sides(w, marketId).yes, amount: 1n, ask: w.tusd, price: { num: 700_000n, den: 1n }, market: md, now: w.now(), lovelace: 30_000_000n });
    const built2 = await w.build(caller, { parts: heavy.parts, window: {} });
    refused(await check(w, built2.tx, place, caller), "CI5: an ask that locks 30 ADA, more than the order needs", /locks 30000000 lovelace in the order/);
  });

  it("A131 (CI1, CI4): spend an input the caller cannot read, fill an order outside the market's book, or trade a curve", async () => {
    const { w, caller, mallory } = await world();
    const i = buyIntent(caller);
    const built = await w.build(caller, await serverAction(w, i, caller));
    refused(await check(w, built.tx, i, caller, { drop: true }), "CI1: a buy with an input the caller did not resolve", /CI1: input .* was not resolved by the caller/);
    // A sell of YES that fills the other market's YES bid.
    const sell: Intent = { action: "sell", marketId, side: "Yes", quantity: 1n, price: 500_000n, route: "book", address: caller.address };
    await mintSets(w, caller, other, 1n);
    const wrong = await w.build(caller, await serverAction(w, { ...sell, marketId: other }, caller));
    refused(await check(w, wrong.tx, sell, caller), "CI4: a sell of this market's YES that fills another market's bid", /CI4: it fills order .* not in this market's book/);
    // A buy routed through a curve of the server's: the chain accepts it (CV5), but no intent names a curve.
    await faucet(w, mallory, 50_000_000n);
    await mintSets(w, mallory, marketId, 20n);
    const m = await market(w, marketId);
    const { yes, no } = openingReserves(20n, 6000);
    await w.send(mallory, openCurveParts(w.ctx, { owner: keyCred(mallory), market: m.datum, yes, no, feeBps: 1_000, now: w.now() }));
    const viaCurve = buyParts(w.ctx, {
      market: m,
      side: "Yes",
      qty: 3n,
      orders: [],
      settings: (await w.config()).utxo,
      pools: await pools(w, marketId),
      curves: await listCurves(w.em, w.scripts, { marketId }),
      route: "curve",
      now: w.now(),
    });
    const curved = await w.build(caller, viaCurve);
    refused(await check(w, curved.tx, i, caller), "CI4: a buy routed through a curve the server owns", /CI4: it spends an input at addr_test1\w+…, which the intent does not allow/);
  });

  it("A132 (CI4, CI5): cancel the caller's resting order inside another intent", async () => {
    const { w, caller } = await world();
    const place: Intent = { action: "order-place", marketId, side: "Yes", kind: "ask", quantity: 2n, price: 900_000n, address: caller.address };
    await w.send(caller, await serverAction(w, place, caller));
    const mine = await listOrders(w.em, w.scripts, { owner: keyCred(caller) });
    const cancel = await serverAction(w, { action: "order-cancel", marketId, quantity: 0n, address: caller.address }, caller);
    const i = buyIntent(caller);
    const built = await w.build(caller, [await serverAction(w, i, caller), cancel]);
    expect(mine).toHaveLength(1);
    refused(await check(w, built.tx, i, caller), "CI5: a buy that also cancels the caller's resting ask", /CI5: it spends order .* without paying it its continuation/);
    // And a cancel the intent names, of an order that is not the caller's.
    const theirs = (await orders(w, marketId)).find((o) => o.datum.owner.hash !== caller.pkh)!;
    const ci: Intent = { action: "order-cancel", marketId, quantity: 0n, orders: [theirs.utxo.input], address: caller.address };
    const m = await market(w, marketId);
    expect(() => intentAction(w.ctx, ci, { market: m, pools: [], orders: [], ownOrders: mine }, w.now())).toThrow(/not an open order of this address/);
  });

  it("A133 (CI2, CI5): add a signer, a message, a reference script, or a datum on the caller's change", async () => {
    const { w, caller, mallory } = await world();
    const i = buyIntent(caller);
    const honest = compose(await serverAction(w, i, caller));
    const signer = await w.build(caller, [...honest, guard.pubKey({ keyHash: mallory.pkh })]);
    refused(await check(w, signer.tx, i, caller), "CI2: a buy that asks for the server's signature too", /CI2: it asks for the signature of key/);
    const note = await w.build(caller, [...honest, message({ text: "built for you" })]);
    refused(await check(w, note.tx, i, caller), "CI2: a buy that carries metadata", /CI2: the transaction carries metadata/);
    const ref = await w.build(caller, [...honest, output({ address: caller.address, value: { lovelace: 20_000_000n }, scriptRef: w.scripts.order.script })]);
    refused(await check(w, ref.tx, i, caller), "CI5: an output to the caller that carries a reference script", /CI5: output \d+ carries a reference script/);
    const dat = await w.build(caller, [...honest, output({ address: caller.address, value: { lovelace: 2_000_000n }, datum: { type: "inline", data: "00" } })]);
    refused(await check(w, dat.tx, i, caller), "CI5: an output to the caller with a datum attached", /CI5: output \d+ pays the caller with a datum attached/);
  });

  it("A134 (CI2): a transaction that stays valid for days, or never expires", async () => {
    const { w, caller } = await world();
    // A cancel has no deadline of its own on chain (F6), so only the caller's check bounds it.
    const ask: Intent = { action: "order-place", marketId, side: "Yes", kind: "ask", quantity: 1n, price: 900_000n, address: caller.address };
    await w.send(caller, await serverAction(w, ask, caller));
    const i: Intent = { action: "order-cancel", marketId, quantity: 0n, address: caller.address };
    const honest = await serverAction(w, i, caller);
    const long = await w.build(caller, { ...honest, window: { until: upperBound(w.ctx, w.now(), 2 * 86_400_000) } });
    refused(await check(w, long.tx, i, caller), "CI2: a cancel that stays valid for two days, for the server to submit when it suits it", /CI2: the transaction stays valid until .* more than 60 minutes from now/);
    const place: Intent = { action: "order-place", marketId, side: "No", kind: "ask", quantity: 1n, price: 480_000n, address: caller.address };
    const md = (await market(w, marketId)).datum;
    const open = placeOrderParts(w.ctx, { owner: keyCred(caller), offer: sides(w, marketId).no, amount: 1n, ask: w.tusd, price: { num: 480_000n, den: 1n }, market: md, now: w.now() });
    const built = await w.build(caller, { parts: open.parts, window: {} });
    refused(await check(w, built.tx, place, caller), "CI2: an order placement that never expires", /CI2: the transaction never expires/);
  });

  it("A142 (CI7): mark the transaction to fail its scripts, so that submitting it only takes the collateral", async () => {
    const { w, caller } = await world();
    const i: Intent = { action: "mint", marketId, quantity: 1n, address: caller.address };
    const built = await w.build(caller, await serverAction(w, i, caller));
    expect(await check(w, built.tx, i, caller)).toMatchObject({ ok: true });
    const invalid = markInvalid(built.tx);
    expect(core.deserializeTx(invalid).isValid()).toBe(false);
    refused(await check(w, invalid, i, caller), "CI7: a mint marked is_valid false, which a block takes only to collect its collateral", /CI7: the transaction is marked to fail its scripts/);
  });

  it("A143 (CI4): read a reference input that is not the market, S_M or a reference script", async () => {
    const { w, caller, mallory } = await world();
    const i = buyIntent(caller);
    const honest = compose(await serverAction(w, i, caller));
    const theirs = w.em.utxos({ address: mallory.address })[0]!;
    const another = (await market(w, other)).utxo;
    for (const [utxo, what] of [
      [another, "another market's beacon UTxO"],
      [theirs, "a UTxO of the server's"],
    ] as const) {
      const built = await w.build(caller, [...honest, referenceInput({ utxo })]);
      refused(
        await check(w, built.tx, i, caller),
        `CI4: a buy that also reads ${what} as a reference input`,
        /CI4: it reads reference input .* which is neither this market, S_M nor one of the deployment's reference scripts/,
      );
    }
  });

  it("A144 (CI6): pay an order of the server's for nothing, with a continuation that takes none of its offer", async () => {
    const { w, caller, mallory } = await world();
    await faucet(w, mallory, 10_000_000n);
    await mintSets(w, mallory, marketId, 1n);
    const md = (await market(w, marketId)).datum;
    await w.send(mallory, placeOrderParts(w.ctx, { owner: keyCred(mallory), offer: sides(w, marketId).yes, amount: 1n, ask: w.tusd, price: { num: 990_000n, den: 1n }, market: md, now: w.now() }));
    const theirs = (await orders(w, marketId)).find((o) => o.datum.owner.hash === mallory.pkh)!;
    const i = buyIntent(caller); // 3 YES at most 0.65: the honest fill takes 3 at 0.62
    const honest = compose(await serverAction(w, i, caller));
    // 0.09 more for the server's order, inside the limit; F3 refuses it on chain (taken > 0), so it is built without running the scripts.
    const built = await unchecked(w).build([...honest, fillSpendTo(w.ctx, theirs, orderNextLabel(theirs.utxo)), orderNext(theirs, 0n, 90_000n)], { payer: caller.address });
    refused(await check(w, built.tx, i, caller), "CI6: a buy that also pays 0.09 into an order of the server's, taking nothing from it", /CI6: output \d+ continues an order without taking anything from it \(it pays the order 90000\)/);
  });

  it("A145 (CI3): take another route than the one the intent names", async () => {
    const { w, caller } = await world();
    const book = buyIntent(caller, { quantity: 2n, route: "book", price: 700_000n });
    const minted = await w.build(caller, await serverAction(w, { ...book, route: "mint" }, caller));
    refused(await check(w, minted.tx, book, caller), "CI3: a buy the intent takes from the book, built by the mint route", /CI3: the intent buys from the book, and the transaction mints/);
    const mint = { ...book, route: "mint" as const };
    const fromBook = await w.build(caller, await serverAction(w, book, caller));
    refused(await check(w, fromBook.tx, mint, caller), "CI3: a buy the intent makes by the mint route, filled from the book", /CI3: the intent buys by the mint route, and the transaction mints nothing/);
  });

  it("A146 (CI5): place the caller's order with an earlier expiry than the intent's", async () => {
    const { w, caller } = await world();
    const i: Intent = { action: "order-place", marketId, side: "No", kind: "ask", quantity: 2n, price: 480_000n, address: caller.address };
    const soon = await w.build(caller, await serverAction(w, { ...i, validUntil: w.now() + 60_000 }, caller));
    refused(await check(w, soon.tx, i, caller), "CI5: the caller's ask set to expire in a minute, where the intent lets it rest until the cutoff", /CI5: output \d+ lets the order expire at .* not at .* as the intent says/);
  });

  it("A147 (CI5): pay a mint's deposit into a pool output under a planted datum", async () => {
    const { w, caller, mallory } = await world();
    const md = (await market(w, marketId)).datum;
    const i: Intent = { action: "mint", marketId, quantity: 1n, address: caller.address };
    const honest = await serverAction(w, i, caller);
    const total = (await pools(w, marketId)).reduce((n, p) => n + p.collateral, 0n);
    // The same market, with the server as creator: the sweep would pay it the residual. The accountant refuses it (A69).
    const planted = { ...canonical(md), creator: plutusAddressFromBech32(mallory.address) };
    const out = output({ label: "pool", address: w.scripts.pool.address, value: { [collateralUnit(md.collateral)]: total + ONE + 5_000n }, datum: { type: "inline", data: poolDatumToData(planted) } });
    const built = await unchecked(w).build(compose(swap(honest, "pool", [out])), { payer: caller.address });
    refused(await check(w, built.tx, i, caller), "CI5: a mint whose pool output names the server as the market's creator", /CI5: output \d+ pays the pool address without this market's canonical pool datum/);
  });

  it("A135 (CI1): a check against another market or for another address refuses", async () => {
    const { w, caller } = await world();
    const i = buyIntent(caller);
    const built = await w.build(caller, await serverAction(w, i, caller));
    refused(await check(w, built.tx, i, caller, { md: await market(w, other) }), "CI1: the intent checked against another market than the one it names", /CI1: the intent names another market/);
    const r = checkIntent(built.tx, i, w.traders[1]!.address, { scripts: w.scripts, market: (await market(w, marketId)).datum, utxos: await resolveTxInputs(built.tx, w.em), clock: w.builder, now: w.now() });
    refused(r, "CI1: the intent checked for another address than the caller's", /CI1: the intent names another address/);
    refused(checkIntent("84a0", i, caller.address, { scripts: w.scripts, market: (await market(w, marketId)).datum, utxos: [], clock: w.builder, now: w.now() }), "CI1: bytes that are not a transaction", /CI1: the bytes are not a Cardano transaction/);
    // Nothing was submitted: the caller still holds its 5 sets.
    expect(positions(w, caller, marketId)).toEqual({ yes: 5n, no: 5n });
  });
});
