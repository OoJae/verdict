// Open disputes (`dispute`) on the TxEmulator: the committee makes the
// dispute script the guardian of new markets; then a wrong proposal is
// disputed and overturned, a right one disputed and confirmed, a dispute the
// arbiter ignores is let stand, one nobody answers lapses to Void, and an
// unsettled bond goes back after the claim deadline. The must-reject cases
// try to dispute without a bond, take a bond, or let a proposal stand early.

import { mint, output } from "@meshsdk/core";
import { deserializeTx } from "@meshsdk/core-cst";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { writeAttackReport } from "./attacks.testkit.js";
import {
  bondReturnTag,
  bondToData,
  challengeParts,
  type DisputeScripts,
  disputeScripts,
  guardianOf,
  isDisputable,
  listBonds,
  registerDisputeParts,
  SETTLE_TIP,
  settleBondParts,
  standFrom,
  standParts,
} from "./dispute.js";
import { setupWorld, type Key, type World } from "./emulator.testkit.js";
import { swap } from "./mutate.testkit.js";
import { applyConfigParts, arbitrateParts, guardianAuth, proposeConfigParts, proposeResolutionParts, redeemParts, vetoParts } from "./parts.js";
import { phaseOf, quantityOf } from "./readers.js";
import { createMarket, faucet, market, mintSets, pools, positions, TTL, tusdOf, UNIT, walletUtxos } from "./scenario.testkit.js";
import type { Outcome } from "./types.js";

const BOND = 50_000_000n;

describe("open disputes on the TxEmulator", () => {
  type DisputeWorld = World & { dispute: DisputeScripts };
  let base: DisputeWorld;

  beforeAll(async () => {
    const w = await setupWorld();
    const dispute = disputeScripts(w.ctx, { arbiter: { kind: "script", hash: w.scripts.gNs.hash }, bond: BOND });
    await w.send(w.deployer, registerDisputeParts(dispute));
    // The committee names the dispute script as the guardian of new markets.
    const signers = w.committee.slice(0, 2).map((k) => k.pkh);
    let settings = await w.config();
    await w.send(
      w.deployer,
      proposeConfigParts(w.ctx, { settings, next: { ...settings.datum.current, guardian: { kind: "script", hash: dispute.hash } }, scUtxo: await w.sc(), signers, now: w.now() }),
    );
    settings = await w.config();
    w.advanceTo(settings.datum.nextApply! + 1000);
    await w.send(w.deployer, applyConfigParts(w.ctx, { settings, scUtxo: await w.sc(), signers, now: w.now() }));
    base = Object.assign(w, { dispute });
  }, 120_000);

  const fork = async (): Promise<DisputeWorld> => Object.assign(await base.fork(), { dispute: base.dispute });
  const arbiterKeys = (w: World) => w.guardians.slice(0, 2).map((g) => g.pkh);
  const lovelaceOf = (w: World, k: Key) => walletUtxos(w, k).reduce((s, u) => s + quantityOf(u, "lovelace"), 0n);

  /** A market whose resolver proposed `proposed`; the trader holds 4 sets, the challenger 3. */
  async function proposedMarket(w: DisputeWorld, proposed: Outcome) {
    const [trader, challenger] = w.traders as [Key, Key];
    for (const k of [trader, challenger]) await faucet(w, k, 100_000_000n);
    const { marketId } = await createMarket(w);
    await mintSets(w, trader, marketId, 4n);
    await mintSets(w, challenger, marketId, 3n);
    const m = await market(w, marketId);
    expect(isDisputable(m.datum, w.dispute)).toBe(true);
    w.advanceTo(m.datum.resolveAfter + 1000);
    const p = proposeResolutionParts(w.ctx, { market: m, outcome: proposed, auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL });
    await w.send(w.resolver, p);
    return { marketId, trader, challenger };
  }

  async function challenged(w: DisputeWorld, proposed: Outcome) {
    const s = await proposedMarket(w, proposed);
    const c = challengeParts(w.ctx, w.dispute, { market: await market(w, s.marketId), challenger: s.challenger.address, now: w.now(), ttlMs: TTL });
    const before = lovelaceOf(w, s.challenger);
    await w.send(s.challenger, c); // the challenger alone signs
    expect(before - lovelaceOf(w, s.challenger)).toBeGreaterThan(BOND);
    const [bond] = await listBonds(w.em, w.dispute, s.marketId);
    expect(bond).toMatchObject({ lovelace: BOND, bond: { marketId: s.marketId, proposed, challenger: { payment: { kind: "key", hash: s.challenger.pkh } } } });
    expect((await market(w, s.marketId)).datum.status).toEqual({ kind: "Disputed", proposed, decideBy: c.decideBy });
    return { ...s, bond: bond!, decideBy: c.decideBy };
  }

  async function rule(w: DisputeWorld, marketId: string, outcome: Outcome) {
    const m = await market(w, marketId);
    const auth = guardianOf(w.ctx, w.dispute, m.datum, arbiterKeys(w));
    await w.send(w.guardians[0]!, arbitrateParts(w.ctx, { market: m, outcome, auth, now: w.now(), ttlMs: TTL }), w.guardians.slice(0, 2));
  }

  async function settle(w: DisputeWorld, s: { marketId: string }, by: Key) {
    const [bond] = await listBonds(w.em, w.dispute, s.marketId);
    const action = settleBondParts(w.ctx, w.dispute, { bond: bond!, market: await market(w, s.marketId), now: w.now(), ttlMs: TTL });
    return { action, built: await w.send(by, action) };
  }

  it("a wrong proposal is disputed and overturned: the challenger gets the bond back and No pays", async () => {
    const w = await fork();
    const s = await challenged(w, "Yes");
    await rule(w, s.marketId, "No");
    const before = lovelaceOf(w, s.challenger);
    const { action } = await settle(w, s, w.traders[2]!); // anyone may settle it
    expect(action.fate).toBe("returned");
    expect(lovelaceOf(w, s.challenger) - before).toBe(BOND);
    expect(await listBonds(w.em, w.dispute)).toEqual([]);
    const fin = await market(w, s.marketId);
    const start = tusdOf(w, s.challenger);
    await w.send(s.challenger, redeemParts(w.ctx, { market: fin, pools: await pools(w, s.marketId), yes: 0n, no: 3n, now: w.now(), ttlMs: TTL }));
    expect(tusdOf(w, s.challenger) - start).toBe(3n * UNIT);
  });

  it("a right proposal is disputed and confirmed: the bond goes to the Cardano treasury, less the settler's tip", async () => {
    const w = await fork();
    const s = await challenged(w, "Yes");
    await rule(w, s.marketId, "Yes");
    const settler = w.traders[2]!;
    const before = lovelaceOf(w, settler);
    const { action, built } = await settle(w, s, settler);
    expect(action.fate).toBe("forfeited");
    expect(lovelaceOf(w, settler) - before).toBe(SETTLE_TIP - built.fee);
    expect(deserializeTx(built.tx).body().donation()).toBe(BOND - SETTLE_TIP);
    expect(await listBonds(w.em, w.dispute)).toEqual([]);
  });

  it("the arbiter stays silent: in the last third of the window anyone lets the proposal stand, and the bond goes back", async () => {
    const w = await fork();
    const s = await challenged(w, "Yes");
    const m = await market(w, s.marketId);
    const from = standFrom(m.datum)!;
    expect(from).toBe(s.decideBy - 20_000);
    // Too early: refused off-chain, and on chain when forced (DG3).
    w.advanceTo(from - 15_000);
    expect(() => standParts(w.ctx, w.dispute, { market: m, bond: s.bond, now: w.now(), ttlMs: TTL })).toThrow(/Not valid yet/);
    const early = { ...standParts(w.ctx, w.dispute, { market: m, bond: s.bond, now: from + 1000, ttlMs: TTL }), window: { from: from - 10_000, until: s.decideBy - 1 } };
    expect((await w.reject(w.traders[2]!, early, "DG3: letting a proposal stand while the arbiter still has time")).map((f) => f.label)).toContain("dispute");
    w.advanceTo(from + 1000);
    const before = lovelaceOf(w, s.challenger);
    await w.send(w.traders[2]!, standParts(w.ctx, w.dispute, { market: await market(w, s.marketId), bond: s.bond, now: w.now(), ttlMs: 5_000 }));
    expect(lovelaceOf(w, s.challenger) - before).toBe(BOND);
    expect((await market(w, s.marketId)).datum.status).toEqual({ kind: "Decided", outcome: "Yes" });
    expect(await listBonds(w.em, w.dispute)).toEqual([]);
  });

  it("nobody answers: the market lapses to Void and the bond goes to the treasury", async () => {
    const w = await fork();
    const s = await challenged(w, "Yes");
    w.advanceTo(s.decideBy + 1000);
    expect(phaseOf((await market(w, s.marketId)).datum, w.now())).toBe("Final");
    const { action } = await settle(w, s, w.traders[2]!);
    expect(action.fate).toBe("forfeited");
    const start = tusdOf(w, s.trader);
    await w.send(s.trader, redeemParts(w.ctx, { market: await market(w, s.marketId), pools: await pools(w, s.marketId), yes: 1n, no: 0n, now: w.now(), ttlMs: TTL }));
    expect(tusdOf(w, s.trader) - start).toBe(UNIT / 2n); // Void
  });

  it("a bond nobody settled goes back after the claim deadline", async () => {
    const w = await fork();
    const s = await challenged(w, "Yes");
    await rule(w, s.marketId, "Yes"); // forfeitable, but nobody settles it
    w.advanceTo(s.bond.bond.claimDeadline + 1000);
    const before = lovelaceOf(w, s.challenger);
    const action = settleBondParts(w.ctx, w.dispute, { bond: s.bond, market: null, now: w.now(), ttlMs: TTL });
    await w.send(w.traders[2]!, action);
    expect(action.fate).toBe("returned");
    expect(lovelaceOf(w, s.challenger) - before).toBe(BOND);
  });

  it("the arbiter can still veto on its own, and then no bond exists to let the proposal stand", async () => {
    const w = await fork();
    const s = await proposedMarket(w, "Yes");
    const m = await market(w, s.marketId);
    const v = vetoParts(w.ctx, { market: m, auth: guardianOf(w.ctx, w.dispute, m.datum, arbiterKeys(w)), now: w.now(), ttlMs: TTL });
    await w.send(w.guardians[0]!, v, w.guardians.slice(0, 2));
    expect(await listBonds(w.em, w.dispute)).toEqual([]);
    // The old guardian alone no longer moves the market.
    const d = await market(w, s.marketId);
    const alone = arbitrateParts(w.ctx, { market: d, outcome: "No", auth: guardianAuth(w.ctx, arbiterKeys(w)), now: w.now(), ttlMs: TTL });
    expect((await w.reject(w.guardians[0]!, alone, "VT2/AR2: the arbiter without the dispute script")).map((f) => f.label)).toContain("market");
  });

  it("disputing takes a full bond with its token, and only the challenger can get it back", async () => {
    const w = await fork();
    const s = await proposedMarket(w, "Yes");
    const m = await market(w, s.marketId);
    const c = challengeParts(w.ctx, w.dispute, { market: m, challenger: s.challenger.address, now: w.now(), ttlMs: TTL });
    expect(() => challengeParts(w.ctx, w.dispute, { market: m, challenger: s.challenger.address, bond: BOND - 1n, now: w.now() })).toThrow(/bond is/);
    const label = `bond:${s.marketId}`;
    const bondOut = (lovelace: bigint, token: boolean) =>
      output({
        label,
        address: w.dispute.address,
        value: token ? { lovelace, [w.dispute.hash + s.marketId]: 1n } : { lovelace },
        datum: { type: "inline", data: bondToData(c.bond) },
      });
    expect((await w.reject(s.challenger, swap(c, label, [bondOut(BOND - 1n, true)]), "DG2: a bond one lovelace short")).map((f) => f.label)).toContain("dispute");
    const noToken = swap(swap(c, label, [bondOut(BOND, false)]), "bondToken", []);
    expect((await w.reject(s.challenger, noToken, "DG2: a bond without its token")).map((f) => f.label)).toContain("dispute");
    const twoTokens = swap(c, "bondToken", [mint.plutus({ script: w.dispute.script, redeemer: { data: { alternative: 0, fields: [] } as never }, assets: { [s.marketId]: 2n }, label: "bondToken" })]);
    expect((await w.reject(s.challenger, twoTokens, "DG2: minting two bond tokens")).length).toBeGreaterThan(0);

    // After it is overturned, a return to anyone else is refused (DB3).
    await w.send(s.challenger, c);
    await rule(w, s.marketId, "No");
    const [bond] = await listBonds(w.em, w.dispute, s.marketId);
    const settleIt = settleBondParts(w.ctx, w.dispute, { bond: bond!, market: await market(w, s.marketId), now: w.now(), ttlMs: TTL });
    const thief = w.traders[2]!;
    const stolen = swap(settleIt, "bondReturn", [output({ label: "bondReturn", address: thief.address, value: { lovelace: BOND }, datum: { type: "inline", data: bondReturnTag(bond!.utxo.input) } })]);
    expect((await w.reject(thief, stolen, "DB3: an overturned bond paid to someone else")).map((f) => f.label)).toContain("bond");
  });
});

afterAll(() => writeAttackReport("dispute", "off-chain/src/verdict/dispute.test.ts"));
