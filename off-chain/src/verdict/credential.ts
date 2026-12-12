// Reads by payment credential: the outputs a script locks, whatever their
// stake part.
//
// A validator sees only the payment credential of the address it locks. The
// same script locks outputs at its enterprise address and at one address per
// stake part (a key, a script or a pointer), and the DAO library accepts a poll or a ballot at any of
// them; resolve_effect checks only the poll's payment credential too (finding
// 1 of the 2026-12-12 venue review). A read of the enterprise address finds
// none of the others, so a poll at one of them could resolve a market
// while no Verdict tool listed it. These reads find them.
//
// `credentialReads(p, kind)` gives a provider `fetchScriptUTxOs(hash)`, on its
// own HTTP client:
//   blockfrost  Blockfrost and Demeter: addresses/script1.../utxos. Blockfrost's
//               backend takes a payment credential in place of an address. An
//               endpoint that refuses one as an invalid address (400) is read
//               by the script's own tokens instead: assets/policy, each
//               token's holders, and the UTxOs of each holder the script locks.
//   koios       credential_utxos.
//   yaci        Yaci Store: addresses/addr_vkh1.../utxos. Yaci decodes the hash
//               and matches it against a column that does not say whether the
//               credential is a key or a script, so a script's hash works.
// Mesh's TxEmulator needs nothing added: its `utxos()` lists the whole ledger.
//
// `scriptTokenUtxos` asks for the outputs a script locks that hold a token of
// the same policy. The DAO's proposal, vote and stake validators mint their
// NFTs under their own hash, so these are its polls, ballots and positions. A
// fetcher with neither read throws: an address read alone would hide what the
// review found.
//
// Reads fail loudly and mark reference scripts by hash, as address reads do
// (./provider.ts). Browser-safe.

import { deserializeAddress, type IFetcher, type UTxO } from "@meshsdk/core";

import { markScript, redactedHttpError } from "./provider.js";

/** The provider APIs `credentialReads` knows. */
export type CredentialReadKind = "blockfrost" | "koios" | "yaci";

/** What `credentialReads` adds to a provider. */
export type ScriptReads = {
  /** Every unspent output whose payment credential is the script `hash`, at any stake part. */
  fetchScriptUTxOs(hash: string): Promise<UTxO[]>;
};

type Http = {
  get(url: string): Promise<{ data: unknown; status: number }>;
  post(url: string, body: unknown): Promise<{ data: unknown; status: number }>;
};
type ToUTxO = (u: unknown, x: string) => UTxO | Promise<UTxO>;
type Internals = { _axiosInstance?: Http; toUTxO?: ToUTxO };
type BfRow = { tx_hash: string; reference_script_hash?: unknown };
type KoiosRow = { address?: unknown; is_spent?: unknown; asset_list?: unknown; reference_script?: { hash?: unknown } | null };

const statusOf = (e: unknown): number | undefined => (e as { response?: { status?: number } } | null)?.response?.status;

/** The script hash an address's payment credential names, or null (a key, or not a Shelley address). */
export function paymentScriptOf(address: string): string | null {
  try {
    const h = deserializeAddress(address).scriptHash;
    return h ? h.toLowerCase() : null;
  } catch {
    return null;
  }
}

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

/**
 * The stake part of a Shelley address (bech32), read from its header
 * (CIP-19): a key, a script, a pointer, or null for none (an enterprise or
 * reward address, or not an address at all).
 */
export function stakePartOf(address: string): "key" | "script" | "pointer" | null {
  const sep = address.lastIndexOf("1");
  const word = sep > 0 ? CHARSET.indexOf(address.charAt(sep + 1).toLowerCase()) : -1;
  if (word < 0) return null;
  // The header's type is its top four bits: the top four of the data's opening 5-bit word.
  switch (word >> 1) {
    case 0:
    case 1:
      return "key";
    case 2:
    case 3:
      return "script";
    case 4:
    case 5:
      return "pointer";
    default:
      return null;
  }
}

/** Bytes (hex) as bech32 under `prefix` (BIP-173): `script` and `addr_vkh` are CIP-5's names for a credential's hash. */
export function bech32Of(prefix: string, hex: string): string {
  if (!/^([0-9a-f]{2})+$/i.test(hex)) throw new Error("bech32Of: not hex bytes");
  const words: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const byte of hex.match(/../g)!.map((b) => parseInt(b, 16))) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((acc >>> bits) & 31);
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31);
  const codes = [...prefix].map((c) => c.charCodeAt(0));
  let chk = 1;
  for (const v of [...codes.map((c) => c >> 5), 0, ...codes.map((c) => c & 31), ...words, 0, 0, 0, 0, 0, 0]) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    GENERATOR.forEach((g, i) => {
      if ((top >>> i) & 1) chk ^= g;
    });
  }
  chk ^= 1;
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (chk >>> (5 * (5 - i))) & 31);
  return `${prefix}1${[...words, ...checksum].map((w) => CHARSET[w]).join("")}`;
}

/** Every page of a Blockfrost-style list, until an empty one. A 404 on page 1 (never seen) is an empty list. */
async function pages(http: Http, url: string, query = ""): Promise<unknown[]> {
  const out: unknown[] = [];
  for (let page = 1; ; page++) {
    let data: unknown;
    try {
      ({ data } = await http.get(`${url}?${query}page=${page}`));
    } catch (e) {
      if (statusOf(e) === 404 && page === 1) return out;
      throw redactedHttpError(e);
    }
    if (!Array.isArray(data)) throw new Error(`${url.split("/")[0]}: unexpected answer`);
    if (data.length === 0) return out;
    out.push(...data);
  }
}

/** Blockfrost-style UTxO rows as Mesh reads them, with any reference script marked rather than fetched. */
function bfRows(http: Http, toUTxO: ToUTxO) {
  return async (url: string, query = ""): Promise<UTxO[]> =>
    Promise.all(
      ((await pages(http, url, query)) as BfRow[]).map(async (row) =>
        markScript(await toUTxO({ ...row, reference_script_hash: null, script_ref: null }, row.tx_hash), row.reference_script_hash),
      ),
    );
}

/**
 * Whether a failed request is Blockfrost refusing the address it was given:
 * 400 with "Invalid address for this network or malformed address format."
 * Any other 400 may pass, so it is thrown rather than taken as a refusal.
 */
function refusesAddress(e: unknown): boolean {
  if (statusOf(e) !== 400) return false;
  const data = (e as { response?: { data?: unknown } }).response?.data;
  const message = typeof data === "string" ? data : (data as { message?: unknown } | null | undefined)?.message;
  return typeof message === "string" && /invalid address/i.test(message);
}

function blockfrostReads(http: Http, toUTxO: ToUTxO): ScriptReads["fetchScriptUTxOs"] {
  const rows = bfRows(http, toUTxO);
  // Set once the endpoint refuses a credential as an address, so later reads go by policy at once.
  let byPolicy = false;
  return async (hash) => {
    if (!byPolicy) {
      try {
        return await rows(`addresses/${bech32Of("script", hash)}/utxos`);
      } catch (e) {
        if (!refusesAddress(e)) throw e;
        byPolicy = true;
      }
    }
    // The script's own tokens still held (a burned one shows quantity 0), followed to the addresses the script locks.
    const out: UTxO[] = [];
    for (const t of (await pages(http, `assets/policy/${hash}`)) as { asset?: unknown; quantity?: unknown }[]) {
      if (typeof t.asset !== "string" || t.quantity === "0") continue;
      for (const h of (await pages(http, `assets/${t.asset}/addresses`)) as { address?: unknown }[]) {
        if (typeof h.address !== "string" || paymentScriptOf(h.address) !== hash) continue;
        out.push(...(await rows(`addresses/${h.address}/utxos/${t.asset}`)));
      }
    }
    return out;
  };
}

function yaciReads(http: Http, toUTxO: ToUTxO): ScriptReads["fetchScriptUTxOs"] {
  const rows = bfRows(http, toUTxO);
  return (hash) => rows(`addresses/${bech32Of("addr_vkh", hash)}/utxos`, "count=100&");
}

/** Most rows Koios returns for one request. */
const KOIOS_PAGE = 1000;

function koiosReads(http: Http, toUTxO: ToUTxO): ScriptReads["fetchScriptUTxOs"] {
  return async (hash) => {
    const out: UTxO[] = [];
    for (let offset = 0; ; offset += KOIOS_PAGE) {
      let data: unknown;
      try {
        ({ data } = await http.post(`credential_utxos?offset=${offset}&limit=${KOIOS_PAGE}`, {
          _payment_credentials: [hash],
          _extended: true,
        }));
      } catch (e) {
        throw redactedHttpError(e);
      }
      if (!Array.isArray(data)) throw new Error("Koios credential_utxos: unexpected answer");
      for (const row of data as KoiosRow[]) {
        if (row === null || typeof row !== "object" || typeof row.address !== "string") {
          throw new Error("Koios credential_utxos: unexpected answer");
        }
        if (row.is_spent === true) continue;
        const script = row.reference_script;
        const u = await toUTxO({ ...row, asset_list: row.asset_list ?? [], reference_script: null }, row.address);
        out.push(markScript(u, script == null ? null : script.hash));
      }
      if (data.length < KOIOS_PAGE) return out;
    }
  };
}

/**
 * Give `p` a `fetchScriptUTxOs` read for its API (see the note at the top).
 * `kind` names the API, as for `strictAddressUtxos`. A provider without the
 * expected internals is returned unchanged.
 */
export function credentialReads<P extends object>(p: P, kind: CredentialReadKind): P {
  const i = p as unknown as Internals & Partial<ScriptReads>;
  const http = i._axiosInstance;
  const toUTxO = i.toUTxO?.bind(p);
  if (!http || !toUTxO) return p;
  i.fetchScriptUTxOs =
    kind === "koios" ? koiosReads(http, toUTxO) : kind === "yaci" ? yaciReads(http, toUTxO) : blockfrostReads(http, toUTxO);
  return p;
}

/**
 * Every unspent output locked by the script `hash`, at any stake part, that
 * holds a token of policy `hash`, each once. Read through the fetcher's
 * `fetchScriptUTxOs` (`credentialReads`), or the whole ledger of a local one
 * (the TxEmulator's `utxos()`). Throws for a fetcher with neither.
 */
export async function scriptTokenUtxos(fetcher: IFetcher, hash: string): Promise<UTxO[]> {
  const f = fetcher as IFetcher & Partial<ScriptReads> & { utxos?: unknown };
  const h = hash.toLowerCase();
  let all: UTxO[];
  if (typeof f.fetchScriptUTxOs === "function") all = await f.fetchScriptUTxOs(h);
  else if (typeof f.utxos === "function") all = (f.utxos as () => UTxO[]).call(f);
  else {
    throw new Error(
      "This provider cannot list UTxOs by payment credential, so a poll or ballot at a script's address with any stake part " +
        "would be missed. Give it that read with credentialReads(provider, kind).",
    );
  }
  const seen = new Set<string>();
  return all.filter((u) => {
    if (!u.output.amount.some((a) => a.unit.length > 56 && a.unit.toLowerCase().startsWith(h))) return false;
    if (paymentScriptOf(u.output.address) !== h) return false;
    const ref = `${u.input.txHash}#${u.input.outputIndex}`;
    if (seen.has(ref)) return false;
    seen.add(ref);
    return true;
  });
}
