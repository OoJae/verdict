// Chain time and confirmation helpers over any Mesh fetcher. Browser-safe: no
// Node built-ins, so a frontend can import them as well as the Node CLI.

import type { IFetcher } from "@meshsdk/core";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The chain's "now": the latest block's time (POSIX ms). Validity ranges built
 * from it never start ahead of the slot the node checks them against, as the
 * local clock can while the next block is pending.
 */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  // Blockfrost-compatible APIs (Blockfrost, Demeter, Yaci) serve
  // blocks/latest; Koios serves its tip at /tip instead. A hosted endpoint can
  // fail one request in passing, so blocks/latest is asked up to 3 times.
  let blockfrostLike = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await wait(1500 * attempt);
    try {
      const block = await fetcher.get("blocks/latest");
      if (Number.isFinite(Number(block?.time))) return Number(block.time) * 1000;
      blockfrostLike = true;
    } catch (err) {
      // A 404 means "no such path": not a Blockfrost-compatible API.
      if (/\b404\b/.test(String((err as { status?: unknown })?.status ?? err))) break;
    }
  }
  if (blockfrostLike) throw new Error("The provider returned no latest block time");
  const tip = await fetcher.get("tip");
  const time = Number((Array.isArray(tip) ? tip[0] : tip)?.block_time);
  if (!Number.isFinite(time)) throw new Error("The provider returned no chain tip time");
  return time * 1000;
}

/**
 * Wait until a submitted tx is on chain (its outputs are queryable). Indexers
 * return 404 for a not-yet-included tx, so errors are retried. With `address`,
 * also wait until that address lists the tx's outputs: a public indexer can
 * serve a tx before its address index catches up, and the next command would
 * see a stale wallet.
 *
 * With `resubmit`, the same signed transaction is sent again every
 * `resubmitEveryMs` while it is not yet visible: a relay can accept a
 * submission and still drop it before it reaches a block producer. Sending
 * the same bytes again cannot double-spend. Resubmit errors are expected (the
 * transaction may already be in the mempool or on chain) and only the last
 * one is reported if the wait times out.
 */
export async function waitForTx(
  fetcher: IFetcher,
  txHash: string,
  address?: string,
  timeoutMs = 180_000,
  resubmit?: () => Promise<unknown>,
  resubmitEveryMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let nextResubmit = Date.now() + resubmitEveryMs;
  let lastResubmitError = "";
  while (Date.now() < deadline) {
    try {
      if (
        (await fetcher.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined ||
          (await fetcher.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))
      )
        return;
    } catch {
      // not indexed yet
    }
    if (resubmit !== undefined && Date.now() >= nextResubmit) {
      nextResubmit = Date.now() + resubmitEveryMs;
      try {
        await resubmit();
        lastResubmitError = "";
      } catch (err) {
        lastResubmitError = err instanceof Error ? err.message : String(err);
      }
    }
    await wait(2000);
  }
  const why = lastResubmitError === "" ? "" : `; the last resubmission was refused: ${lastResubmitError}`;
  throw new Error(`tx ${txHash} was not confirmed in time${why}`);
}

/**
 * Wait until the chain (its latest block) reaches `time` (POSIX ms), so a
 * validity range starting there is accepted.
 */
export async function waitUntil(fetcher: IFetcher, time: number, timeoutMs = 600_000): Promise<void> {
  const ms = time - Date.now();
  if (ms > 0) await wait(ms);
  const deadline = Date.now() + timeoutMs;
  while ((await chainTime(fetcher)) < time) {
    if (Date.now() > deadline) throw new Error("the chain did not advance in time");
    await wait(2000);
  }
}

/** Koios's keyless submit endpoint for a public network: a second path to the network. */
export function koiosSubmitUrl(network: string): string | undefined {
  if (network === "preprod" || network === "preview") return `https://${network}.koios.rest/api/v1/submittx`;
  return undefined;
}

/** POST a signed transaction (CBOR hex) to a submit endpoint that takes application/cbor. */
export async function submitCbor(url: string, signedCborHex: string): Promise<void> {
  const bytes = new Uint8Array(signedCborHex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(signedCborHex.slice(2 * i, 2 * i + 2), 16);
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/cbor" }, body: bytes });
  if (!r.ok) throw new Error(`${url}: ${r.status} ${(await r.text()).slice(0, 300)}`);
}
