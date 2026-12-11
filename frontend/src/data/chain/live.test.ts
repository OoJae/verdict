// Opt-in check against preprod through public Koios (reachable from Node,
// which needs no CORS):  VITE_LIVE_PREPROD=1 npx vitest run src/data/chain/live.test.ts
// Reads the bundled deployment, then builds a faucet transaction with the
// script evaluated locally, paid by VITE_LIVE_PAYER (a funded preprod address).
// The stand-in wallet declines to sign, so nothing is ever submitted.

import type { BrowserWallet } from "@meshsdk/core";
import { describe, expect, it } from "vitest";
import { deployment } from "../../deployments";
import { createMeshProvider } from "../../provider/mesh";
import attestorRecord from "../../../../deployments/preprod.attestor.json";
import { phaseOf } from "../phase";
import { loadAttestor } from "./attestor";
import { ChainClient, chainTime, type ChainProvider } from "./ChainClient";
import { scriptsFor } from "./scripts";

const live = import.meta.env.VITE_LIVE_PREPROD === "1" && deployment !== null;
const payer: string | undefined = import.meta.env.VITE_LIVE_PAYER;

describe.skipIf(!live)("preprod (live)", () => {
  const provider = createMeshProvider({ kind: "koios", token: null, source: "default", network: "preprod" });
  // No question list: every question shown must come from the chain.
  const client = new ChainClient({
    provider: provider as ChainProvider,
    network: "preprod",
    deployment,
    attestor: () => loadAttestor(attestorRecord, "preprod", deployment?.hashes.outcome),
  });

  it("rebuilds the deployed scripts from the bundled blueprint, when there is one", () => {
    const r = scriptsFor(deployment!);
    if (/No blueprint was bundled/.test(r.note ?? "")) return; // reference scripts only
    expect(r.source).toBe("blueprint");
  });

  it("reads the tip, the governed configuration and the markets", async () => {
    const now = await chainTime(provider as ChainProvider);
    expect(Math.abs(now - Date.now())).toBeLessThan(10 * 60_000);
    const cfg = await client.readConfig();
    expect(cfg.current.allowedCollateral.map((c) => c.policy + c.name)).toContain(deployment!.tusdUnit);
    const markets = await client.listMarkets();
    for (const m of markets) expect(m.datum.collateral.policy + m.datum.collateral.name).toBe(deployment!.tusdUnit);
  }, 60_000);

  it.skipIf(!payer)("builds a faucet transaction and stops at the wallet's signature", async () => {
    let signed = 0;
    const wallet = {
      getChangeAddress: async () => payer!,
      getUtxos: async () => provider.fetchAddressUTxOs(payer!),
      getNetworkId: async () => 0,
      getCollateral: async () => [],
      signTx: async () => {
        signed++;
        throw new Error("user declined");
      },
    } as unknown as BrowserWallet;
    await expect(client.faucet({ address: payer!, wallet }, { amount: 1_000_000n })).rejects.toThrow(
      /declined/i,
    );
    expect(signed).toBe(1); // built and evaluated; only the signature was refused

    // Minting a set into a trading market runs the pool accountant and the YES/NO policy.
    const trading = (await client.listMarkets()).find((m) => phaseOf(m.datum, Date.now()).phase === "Trading");
    if (trading) {
      await expect(
        client.mint({ address: payer!, wallet }, { marketId: trading.datum.marketId, sets: 1n }),
      ).rejects.toThrow(/declined/i);
      expect(signed).toBe(2);
    }
  }, 120_000);

  it("rebuilds the questions of markets created with a CIP-20 message from the chain alone", async () => {
    const markets = await client.listMarkets();
    // The attestor-resolved market on preprod was proposed with evidence naming its terms.
    const attested = markets.filter((m) => m.attestor !== null);
    expect(attested.length).toBeGreaterThan(0);
    for (const m of attested.filter((x) => x.datum.status.type !== "Open")) {
      expect(m.question?.title).toMatch(/^Will ADA\/USD be at or above /);
      expect(m.questionVerified).toBe(true);
    }
  }, 120_000);

  it.skipIf(!payer)("builds an attestor-resolved market and stops at the wallet's signature", async () => {
    let signed = 0;
    const wallet = {
      getChangeAddress: async () => payer!,
      getUtxos: async () => provider.fetchAddressUTxOs(payer!),
      getNetworkId: async () => 0,
      getCollateral: async () => [],
      signTx: async () => {
        signed++;
        throw new Error("user declined");
      },
    } as unknown as BrowserWallet;
    await expect(
      client.createMarket({ address: payer!, wallet }, { threshold: "0.4500", tradingMs: 10 * 60_000, resolutionMs: 30 * 60_000 }),
    ).rejects.toThrow(/declined/i);
    expect(signed).toBe(1); // built, with the outcome policy and validator evaluated; only the signature was refused
  }, 120_000);
});

