// A market's result as a credential (`when_verdict`) on the TxEmulator, with
// ContractsLibrary's own linear vesting: a grant whose beneficiary is the
// credential vests to its holder only after the market resolves Yes. A No
// result never vests, and the locker takes the grant back after its recovery
// time. The must-reject cases claim before the result, in the challenge
// window, on a No, without the holder's signature, and with another market.

import { mConStr0, referenceInput, type UTxO, withdrawal } from "@meshsdk/core";
import { cancelParts, claimParts, lockParts, type VestingDatum, vestingScriptAddress } from "@contracts-library/meshjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { writeAttackReport } from "./attacks.testkit.js";
import { setupWorld, type Key, type World } from "./emulator.testkit.js";
import { type Action, authParts, proposeResolutionParts } from "./parts.js";
import { quantityOf, type MarketUtxo } from "./readers.js";
import { createMarket, market, TTL, walletUtxos } from "./scenario.testkit.js";
import type { Outcome } from "./types.js";
import {
  claimVestingOnVerdictParts,
  provableFrom,
  registerWhenVerdictParts,
  type WhenVerdictScripts,
  whenVerdictScripts,
} from "./when-verdict.js";

const GRANT = 20_000_000n;

describe("when_verdict on the TxEmulator", () => {
  let base: World;
  beforeAll(async () => {
    base = await setupWorld();
  }, 120_000);

  const lovelaceOf = (w: World, k: Key) => walletUtxos(w, k).reduce((s, u) => s + quantityOf(u, "lovelace"), 0n);

  /** A market, a when_verdict(market, Yes, holder) credential, and a grant to it that is fully vested by the time the market resolves. */
  async function grant(w: World) {
    const holder = w.traders[0]!;
    const { marketId } = await createMarket(w);
    const wv = whenVerdictScripts(w.ctx, { marketId, side: "Yes", then: { kind: "key", hash: holder.pkh } });
    await w.send(w.deployer, registerWhenVerdictParts(wv));
    const now = w.now();
    const datum: VestingDatum = {
      beneficiary: wv.credential,
      locker: { kind: "key", hash: w.deployer.pkh },
      vesting: [{ policyId: "", assetName: "", total: GRANT }],
      startTime: now,
      endTime: now + 30_000,
      recoveryTime: now + 600_000,
    };
    await w.send(w.deployer, { parts: lockParts({ datum, networkId: 0 }), window: {} });
    const [vestingUtxo] = await w.em.fetchAddressUTxOs(vestingScriptAddress(0));
    expect(quantityOf(vestingUtxo!, "lovelace")).toBe(GRANT);
    return { holder, marketId, wv, datum, vestingUtxo: vestingUtxo! };
  }

  async function propose(w: World, marketId: string, outcome: Outcome) {
    const m = await market(w, marketId);
    w.advanceTo(m.datum.resolveAfter + 1000);
    await w.send(w.resolver, proposeResolutionParts(w.ctx, { market: m, outcome, auth: { kind: "key", keyHash: w.resolver.pkh }, now: w.now(), ttlMs: TTL }));
    return market(w, marketId);
  }

  /** A claim built without the SDK's checks: the credential acting from `validFrom`, `signer` as `then`. */
  function forcedClaim(w: World, wv: WhenVerdictScripts, g: { datum: VestingDatum; vestingUtxo: UTxO }, m: MarketUtxo, validFrom: number, signer: Key): Action {
    return {
      parts: [
        claimParts({ vestingUtxo: g.vestingUtxo, datum: g.datum, validFrom, authorizer: { manual: true } }),
        referenceInput({ utxo: m.utxo }),
        withdrawal.plutus({ script: wv.script, redeemer: { data: mConStr0([]) }, amount: "all", label: "when_verdict" }),
        ...authParts(w.ctx, { kind: "key", keyHash: signer.pkh }),
      ],
      window: {},
    };
  }

  it("a grant gated on a market vests to its holder once the market resolves Yes", async () => {
    const w = await base.fork();
    const g = await grant(w);
    // Open: the SDK refuses, and so does the script when forced (WV2).
    let m = await market(w, g.marketId);
    expect(() => claimVestingOnVerdictParts(w.ctx, g.wv, { ...g, market: m, then: { kind: "key", keyHash: g.holder.pkh }, now: w.now() })).toThrow(/does not point to Yes/);
    expect((await w.reject(g.holder, forcedClaim(w, g.wv, g, m, w.now() - 1000, g.holder), "WV2: claiming before the market has a result")).map((f) => f.label)).toContain("when_verdict");
    // Proposed Yes, still in the challenge window (WV2).
    m = await propose(w, g.marketId, "Yes");
    expect(provableFrom(m.datum, "Yes")).toBe(m.datum.status.kind === "Proposed" ? m.datum.status.finalizeAfter : -1);
    expect(() => claimVestingOnVerdictParts(w.ctx, g.wv, { ...g, market: m, then: { kind: "key", keyHash: g.holder.pkh }, now: w.now() })).toThrow(/Not valid yet/);
    expect((await w.reject(g.holder, forcedClaim(w, g.wv, g, m, w.now() - 1000, g.holder), "WV2: claiming while the proposed Yes can still be vetoed")).map((f) => f.label)).toContain("when_verdict");
    // Final: the holder claims the whole grant.
    w.advanceTo(provableFrom(m.datum, "Yes")! + 1000);
    const before = lovelaceOf(w, g.holder);
    const built = await w.send(g.holder, claimVestingOnVerdictParts(w.ctx, g.wv, { ...g, market: m, then: { kind: "key", keyHash: g.holder.pkh }, now: w.now() }));
    expect(lovelaceOf(w, g.holder) - before).toBe(GRANT - built.fee);
    expect(await w.em.fetchAddressUTxOs(vestingScriptAddress(0))).toEqual([]);
  });

  it("a No result never vests: the claim is refused and the locker takes the grant back after the recovery time", async () => {
    const w = await base.fork();
    const g = await grant(w);
    const m = await propose(w, g.marketId, "No");
    if (m.datum.status.kind !== "Proposed") throw new Error("expected a proposal");
    w.advanceTo(m.datum.status.finalizeAfter + 1000);
    expect(provableFrom(m.datum, "Yes")).toBeNull();
    expect(() => claimVestingOnVerdictParts(w.ctx, g.wv, { ...g, market: m, then: { kind: "key", keyHash: g.holder.pkh }, now: w.now() })).toThrow(/does not point to Yes/);
    expect((await w.reject(g.holder, forcedClaim(w, g.wv, g, m, w.now() - 1000, g.holder), "WV2: claiming a Yes grant after a No result")).map((f) => f.label)).toContain("when_verdict");
    w.advanceTo(g.datum.recoveryTime + 1000);
    const before = lovelaceOf(w, w.deployer);
    const built = await w.send(w.deployer, { parts: cancelParts({ vestingUtxo: g.vestingUtxo, datum: g.datum, validFrom: w.now() }), window: {} });
    expect(lovelaceOf(w, w.deployer) - before).toBe(GRANT - built.fee);
  });

  it("the result alone is not enough: the holder must sign, and the market read must be the named one", async () => {
    const w = await base.fork();
    const g = await grant(w);
    const m = await propose(w, g.marketId, "Yes");
    // Another market, also resolved Yes, whose credential nobody named.
    const { marketId: otherId } = await createMarket(w);
    const other = await propose(w, otherId, "Yes");
    w.advanceTo(Math.max(provableFrom(m.datum, "Yes")!, provableFrom(other.datum, "Yes")!) + 1000);
    const thief = w.traders[1]!;
    // WV3: someone else submits the claim with their own signature.
    expect((await w.reject(thief, forcedClaim(w, g.wv, g, m, w.now() - 1000, thief), "WV3: a final Yes claimed without the holder's signature")).map((f) => f.label)).toContain("when_verdict");
    // WV1: the holder shows the other market's Yes instead.
    expect((await w.reject(g.holder, forcedClaim(w, g.wv, g, other, w.now() - 1000, g.holder), "WV1: proving the result with another market")).map((f) => f.label)).toContain("when_verdict");
    // The SDK refuses the wrong market up front.
    expect(() => claimVestingOnVerdictParts(w.ctx, g.wv, { ...g, market: other, then: { kind: "key", keyHash: g.holder.pkh }, now: w.now() })).toThrow(/not .*market|that is market/);
  });
});

afterAll(() => writeAttackReport("when_verdict", "off-chain/src/verdict/when-verdict.test.ts"));
