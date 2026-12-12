// Combo tickets for the CLI: the record in deployments/<network>.combo.json
// (the instance's settle window, its hash and address, and the reference
// script when one was published), and the transactions a maker, a taker and
// a keeper submit. See src/verdict/combo.ts and `combo` in spec/verdict.md §5.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { output, type UTxO } from "@meshsdk/core";
import { deserializeScriptRef } from "@meshsdk/core-cst";

import { DEPLOYMENTS_DIR, type Role, type VerdictRuntime } from "./deploy-node.js";
import { safeErrorText } from "./node.js";
import {
  type AssetClass,
  cancelComboParts,
  comboOutlook,
  comboPartiesAt,
  comboScripts,
  type ComboScripts,
  type ComboUtxo,
  DEFAULT_SETTLE_WINDOW,
  expireComboParts,
  getMarket,
  listCombos,
  type MarketUtxo,
  type OnVoid,
  quoteComboParts,
  readCombo,
  readLegs,
  settleComboParts,
  takeComboParts,
  ticketLabel,
} from "./verdict/index.js";

export type ComboRecord = {
  network: string;
  /** Milliseconds (the instance's parameter besides the outcome policy). */
  settleWindow: number;
  hash: string;
  address: string;
  /** The UTxO holding the script as a reference script, when one was published. */
  ref?: { txHash: string; outputIndex: number };
  txs: { ref?: string };
};

export function comboPath(network: string, dir = DEPLOYMENTS_DIR): string {
  return join(dir, `${network}.combo.json`);
}

export function loadComboRecord(network: string, dir = DEPLOYMENTS_DIR): ComboRecord | null {
  const p = comboPath(network, dir);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf-8")) as ComboRecord) : null;
}

function save(rec: ComboRecord, dir: string): void {
  const p = comboPath(rec.network, dir);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${JSON.stringify(rec, null, 2)}\n`);
}

/** The hash of the script a UTxO carries: as the provider states it, or read from the script's bytes. */
function refHash(u: UTxO): string | null {
  if (u.output.scriptHash) return u.output.scriptHash;
  if (!u.output.scriptRef) return null;
  try {
    return deserializeScriptRef(u.output.scriptRef).hash().toString();
  } catch {
    return null;
  }
}

/** Rebuild the combo instance from its record, and check it; uses the reference script while it is unspent. */
export async function comboFromRecord(rt: VerdictRuntime, rec: ComboRecord): Promise<ComboScripts> {
  const c = comboScripts(rt.ctx, { settleWindow: rec.settleWindow });
  if (c.hash !== rec.hash || c.address !== rec.address) throw new Error(`${rec.network}.combo.json does not match this deployment's outcome policy`);
  if (!rec.ref) return c;
  const [u] = await rt.provider.fetchUTxOs(rec.ref.txHash, rec.ref.outputIndex);
  return u && refHash(u) === c.hash ? { ...c, ref: u } : c;
}

export async function requireCombo(rt: VerdictRuntime, dir = DEPLOYMENTS_DIR): Promise<ComboScripts> {
  const rec = loadComboRecord(rt.network, dir);
  if (!rec) throw new Error(`No combo instance on ${rt.network}: run combo-deploy before this`);
  return comboFromRecord(rt, rec);
}

/**
 * Record the combo instance with `settleWindow` (nothing to register: its
 * address is all it needs). With `ref`, also publish the script as a
 * reference script at the refs role's address, so transactions carry its
 * hash instead of its 4.6 KB. Rerunning is safe; another window is refused.
 */
export async function deployCombo(
  rt: VerdictRuntime,
  opts: { settleWindow?: number; ref?: boolean; dir?: string; log?: (m: string) => void } = {},
): Promise<ComboRecord> {
  const dir = opts.dir ?? DEPLOYMENTS_DIR;
  const log = opts.log ?? (() => {});
  let rec = loadComboRecord(rt.network, dir);
  if (rec && opts.settleWindow !== undefined && opts.settleWindow !== rec.settleWindow) {
    throw new Error(`${rt.network} already has a combo instance with a settle window of ${rec.settleWindow} ms; quotes and tickets live at its address`);
  }
  if (!rec) {
    const c = comboScripts(rt.ctx, { settleWindow: opts.settleWindow ?? DEFAULT_SETTLE_WINDOW });
    rec = { network: rt.network, settleWindow: c.params.settleWindow, hash: c.hash, address: c.address, txs: {} };
    save(rec, dir);
    log(`Recorded the combo instance ${c.hash}: quotes and tickets sit at ${c.address}`);
  }
  const c = await comboFromRecord(rt, rec);
  if (opts.ref && !c.ref) {
    const built = await rt.send("deployer", {
      window: {},
      parts: [output({ label: "ref:combo", address: rt.wallets.refs.address, value: {}, scriptRef: c.script })],
    });
    rec.ref = { txHash: built.txHash, outputIndex: built.outputs.findIndex((o) => o.label === "ref:combo") };
    rec.txs.ref = built.txHash;
    save(rec, dir);
    log(`Published the combo script as a reference script: ${built.txHash}`);
  }
  return rec;
}

/** One combo by its out ref "txHash#ix". */
export async function comboAt(rt: VerdictRuntime, c: ComboScripts, ref: string): Promise<ComboUtxo> {
  const m = /^([0-9a-f]{64})#(\d+)$/.exec(ref.trim().toLowerCase());
  if (!m) throw new Error(`Not an out ref: ${ref} (txHash#index)`);
  const combo = await readCombo(rt.provider, c, { txHash: m[1]!, outputIndex: Number(m[2]) });
  if (!combo) throw new Error(`No quote or ticket at ${ref} (spent, or not one the SDK lists)`);
  return combo;
}

/** Post a quote as `maker`. */
export async function quoteCombo(
  rt: VerdictRuntime,
  c: ComboScripts,
  p: {
    maker: Role;
    legs: { marketId: string; side: "Yes" | "No" }[];
    stake: AssetClass;
    makerStake: bigint;
    takerStake: bigint;
    onVoid?: OnVoid;
    takeUntil?: number;
    settleBy?: number;
  },
) {
  const markets: MarketUtxo[] = [];
  for (const l of p.legs) {
    const m = await getMarket(rt.provider, rt.scripts, l.marketId);
    if (!m) throw new Error(`No market ${l.marketId}`);
    markets.push(m);
  }
  const a = quoteComboParts(rt.ctx, c, {
    maker: rt.wallets[p.maker].address,
    legs: markets.map((market, i) => ({ market, side: p.legs[i]!.side })),
    stake: p.stake,
    makerStake: p.makerStake,
    takerStake: p.takerStake,
    onVoid: p.onVoid,
    takeUntil: p.takeUntil,
    settleBy: p.settleBy,
    now: await rt.now(),
  });
  const built = await rt.send(p.maker, a);
  return { txHash: built.txHash, outputIndex: built.outputs.findIndex((o) => o.label === "comboQuote"), datum: a.datum };
}

/** Take a whole quote as `taker`, who is paid at its own address. */
export async function takeCombo(rt: VerdictRuntime, c: ComboScripts, quote: ComboUtxo, taker: Role, ttlMs?: number) {
  const markets = [...(await readLegs(rt.provider, rt.scripts, quote.datum)).values()];
  const a = takeComboParts(rt.ctx, c, { quote, markets, taker: rt.wallets[taker].address, now: await rt.now(), ttlMs });
  const built = await rt.send(taker, a);
  return { txHash: built.txHash, outputIndex: built.outputs.findIndex((o) => o.label === ticketLabel(quote.utxo)), ticket: a.ticket };
}

/** The maker takes back quotes nobody took. */
export async function cancelCombo(rt: VerdictRuntime, c: ComboScripts, quotes: ComboUtxo[], maker: Role) {
  const built = await rt.send(maker, cancelComboParts(rt.ctx, c, { quotes }));
  return { txHash: built.txHash };
}

export type ComboEvent = { ref: string; action: string; txHash?: string; note?: string };

const refText = (u: ComboUtxo) => `${u.utxo.input.txHash}#${u.utxo.input.outputIndex}`;

/** With `all`, the most settlements and refunds one round submits, unless `max` says otherwise. */
export const ALL_ROUND_MAX = 10;

/**
 * One keeper round for combos: settle every ticket its legs decide, and
 * refund every ticket past its settle_by. `payer` pays the fees and is paid
 * nothing; it never adds lovelace to a payout (see comboPayouts). Each ticket
 * is a transaction of its own, built at the chain time read just before it,
 * so one failure or a slow confirmation does not stop the rest.
 *
 * By default the round acts only on tickets that name the payer as maker or
 * taker. Anyone can pay a ticket-shaped output to the combo address without
 * a take, and each settlement costs the payer its fee; a party settles
 * because it wants its own pot. `all` acts on every listed ticket, at most
 * `max` transactions a round (default ALL_ROUND_MAX). `only` limits the round
 * to that one ticket, whoever its parties are.
 */
export async function comboRound(
  rt: VerdictRuntime,
  c: ComboScripts,
  opts: { payer: Role; dryRun?: boolean; ttlMs?: number; only?: ComboUtxo; all?: boolean; max?: number },
): Promise<ComboEvent[]> {
  const events: ComboEvent[] = [];
  const listed = (opts.only ? [opts.only] : await listCombos(rt.provider, c)).filter((t) => t.datum.taken !== null);
  const payerAddress = rt.wallets[opts.payer].address;
  const own = (t: ComboUtxo) => comboPartiesAt(t.datum, payerAddress).length > 0;
  const tickets = opts.only !== undefined || opts.all === true ? listed : listed.filter(own);
  const others = listed.length - tickets.length;
  const max = opts.max ?? (opts.all === true ? ALL_ROUND_MAX : Number.POSITIVE_INFINITY);
  let sent = 0;
  for (const t of tickets) {
    const ref = refText(t);
    if (sent >= max) {
      events.push({ ref, action: "left for the next round", note: `at most ${max} transactions a round` });
      continue;
    }
    try {
      const now = await rt.now();
      if (now > t.datum.settleBy) {
        if (opts.dryRun) {
          events.push({ ref, action: "would refund", note: "past settle_by" });
          continue;
        }
        const a = expireComboParts(rt.ctx, c, { ticket: t, now, ttlMs: opts.ttlMs ?? 120_000 });
        sent++;
        const built = await rt.send(opts.payer, a);
        events.push({ ref, action: "refunded", txHash: built.txHash, note: "past settle_by" });
        continue;
      }
      const markets = await readLegs(rt.provider, rt.scripts, t.datum);
      const o = comboOutlook(t.datum, new Map([...markets].map(([k, m]) => [k, m.datum])), now);
      if (o.decision === null) continue;
      if (opts.dryRun) {
        events.push({ ref, action: `would settle (${o.decision})` });
        continue;
      }
      const a = settleComboParts(rt.ctx, c, { ticket: t, markets: [...markets.values()], now, ttlMs: opts.ttlMs ?? 120_000 });
      sent++;
      const built = await rt.send(opts.payer, a);
      events.push({ ref, action: `settled (${a.decision})`, txHash: built.txHash });
    } catch (e) {
      events.push({ ref, action: "failed", note: safeErrorText(e).slice(0, 200) });
    }
  }
  if (others > 0) {
    events.push({ ref: `${others} ticket(s)`, action: "left alone:", note: `they do not name ${opts.payer} as maker or taker; --all settles them too` });
  }
  return events;
}
