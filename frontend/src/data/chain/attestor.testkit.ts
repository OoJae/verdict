// Test transactions for ./attestor.test.ts and ./ChainClient.test.ts: the
// parts of a resolution transaction readResolutionTx reads (inputs,
// withdrawals, redeemers), serialised to CBOR by cardano-sdk as Mesh does.
// Redeemer indices are given by the test, in the ledger's order, so the
// reader's ordering is checked rather than reused.

import { core, type Data, serializeData, serializeRewardAddress } from "@meshsdk/core";
import { type OutcomeSpend, outcomeSpendToData } from "verdict-off-chain";

const { Serialization, Cardano } = core;

type CorePlutusData = ReturnType<InstanceType<typeof Serialization.PlutusData>["toCore"]>;

/** Mesh `Data` as cardano-sdk's core PlutusData. */
function plutus(d: Data): CorePlutusData {
  const cbor = serializeData(d, "Mesh") as Parameters<typeof Serialization.PlutusData.fromCbor>[0];
  return Serialization.PlutusData.fromCbor(cbor).toCore();
}

export const scriptRewardAddress = (hash: string) => serializeRewardAddress(hash, true, 0);
export const keyRewardAddress = (hash: string) => serializeRewardAddress(hash, false, 0);

export const hexBytes = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));

export interface TestTx {
  inputs: { txHash: string; outputIndex: number }[];
  /** A Spend redeemer at `index` of the sorted inputs. */
  spends?: { index: number; redeemer: OutcomeSpend | Data }[];
  /** Withdrawals of 0; a redeemer (Mesh `Data`, or raw bytes) at `index` of the ledger's withdrawal order. */
  withdrawals?: { account: string; index?: number; redeemer?: Data | Uint8Array }[];
}

const isSpend = (r: OutcomeSpend | Data): r is OutcomeSpend =>
  typeof r === "object" && r !== null && "kind" in r && typeof (r as { kind: unknown }).kind === "string";

/** The transaction's CBOR (hex). */
export function testTxCbor(t: TestTx): string {
  const units = { memory: 1_000, steps: 1_000_000 };
  const redeemers = [
    ...(t.spends ?? []).map((s) => ({
      purpose: Cardano.RedeemerPurpose.spend,
      index: s.index,
      data: plutus(isSpend(s.redeemer) ? outcomeSpendToData(s.redeemer) : s.redeemer),
      executionUnits: units,
    })),
    ...(t.withdrawals ?? [])
      .filter((w) => w.redeemer !== undefined && w.index !== undefined)
      .map((w) => ({
        purpose: Cardano.RedeemerPurpose.withdrawal,
        index: w.index!,
        data: w.redeemer instanceof Uint8Array ? w.redeemer : plutus(w.redeemer!),
        executionUnits: units,
      })),
  ];
  const tx = {
    id: Cardano.TransactionId("00".repeat(32)),
    body: {
      inputs: t.inputs.map((i) => ({ txId: Cardano.TransactionId(i.txHash), index: i.outputIndex })),
      outputs: [],
      fee: 200_000n,
      ...(t.withdrawals?.length
        ? { withdrawals: t.withdrawals.map((w) => ({ stakeAddress: Cardano.RewardAccount(w.account), quantity: 0n })) }
        : {}),
    },
    witness: { signatures: new Map(), ...(redeemers.length ? { redeemers } : {}) },
    isValid: true,
  } as Parameters<typeof Serialization.Transaction.fromCore>[0];
  return Serialization.Transaction.fromCore(tx).toCbor();
}
