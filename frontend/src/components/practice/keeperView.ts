// What the practice screens say about the practice keeper (spec §10,
// PM8–PM11), as plain data: the bar's line after a pass, each action in the
// activity list, and whether the market form offers the keeper as a
// resolver. Type imports only from the engine, so the screens load no
// practice chunk for them.

import { eventText, type PassEvent } from "../../../../off-chain/src/keepers/pass";
import type { KeeperAction, KeeperRun } from "../../data/practice";
import { utcMinute } from "./time";

const MIN = 60_000;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The bar's line after the keeper ran: how many passes, what they sent, any alert. Null when none ran. */
export function keeperStatus(runs: readonly KeeperRun[], cut: boolean): string | null {
  const last = runs.at(-1);
  if (!last) return null;
  const txs = runs.reduce((n, r) => n + r.report.txs.length, 0);
  const alerts = runs.reduce((n, r) => n + r.report.jobs.reduce((m, j) => m + j.events.filter((e) => e.level === "alert").length, 0), 0);
  const passes = runs.length === 1 ? "The keeper ran a pass" : `The keeper ran ${runs.length} passes on the way`;
  const sent = txs === 0 ? "no transaction" : plural(txs, "transaction");
  const flagged = alerts > 0 ? `, ${plural(alerts, "alert")}` : "";
  const stopped = cut ? " It stopped at its limit of passes for one move, and ran one at the time reached." : "";
  return `${passes}: ${sent}${flagged}, the last at ${utcMinute(last.at)}.${stopped}`;
}

/**
 * An action as the hosted keeper's run summary words it ("What happened"):
 * its flag, then the action and its note. The flag is plain text here, not
 * the summary's bold.
 */
export function actionWords(e: PassEvent): { flag: "Alert" | "Warning" | null; text: string } {
  const flag = e.level === "alert" ? "Alert" : e.level === "warn" ? "Warning" : null;
  return { flag, text: eventText({ ...e, level: undefined }) };
}

/** One row of the practice activity list: a transaction the ledger applied, a keeper finding with none, or both. */
export interface ActivityRow {
  key: string;
  time: number;
  hash: string | null;
  lines: readonly string[] | null;
  keeper: KeeperAction | null;
}

/**
 * The ledger's transactions and the keeper's findings, newest at the top. A
 * transaction the keeper sent carries its action; a finding that sent
 * nothing has a row of its own, after the transactions of its pass.
 */
export function activityRows(history: readonly { hash: string; time: number; lines: string[] | null }[], actions: readonly KeeperAction[]): ActivityRow[] {
  const byTx = new Map<string, KeeperAction>();
  for (const a of actions) if (a.event.txHash) byTx.set(a.event.txHash, a);
  const rows: (ActivityRow & { order: number })[] = history.map((t, i) => ({
    key: t.hash,
    time: t.time,
    hash: t.hash,
    lines: t.lines,
    keeper: byTx.get(t.hash) ?? null,
    order: i,
  }));
  actions.forEach((a, i) => {
    if (!a.event.txHash) rows.push({ key: `keeper-${i}`, time: a.at, hash: null, lines: null, keeper: a, order: history.length + i });
  });
  return rows.sort((x, y) => y.time - x.time || y.order - x.order).map(({ order: _, ...row }) => row);
}

/** What the market form needs of the keeper (PracticeKeeper's `cannotAnswer` and `answerable`). */
export interface KeeperAnswers {
  cannotAnswer(at: number): string | null;
  answerable(): { from: number; to: number };
}

export type KeeperOffer =
  | { offered: true }
  | {
      offered: false;
      /** Why not, as one sentence. */
      note: string;
      /** A practice time from which a market opened would be observed at a minute the keeper answers, when the clock can still reach it. */
      jumpTo: number | null;
    };

/**
 * Whether the market form offers the practice keeper as the resolver of a
 * market that, opened at practice time `now`, is observed at `cutoff`
 * (PM10): only when it can answer that minute from the sources honestly.
 * Otherwise why not and, when the practice clock is behind the minutes the
 * sources serve, where to move it.
 */
export function keeperOffer(k: KeeperAnswers, cutoff: number | null, now: number): KeeperOffer {
  if (cutoff === null) return { offered: false, note: "Set the windows to see whether the practice keeper can resolve this market.", jumpTo: null };
  const why = k.cannotAnswer(cutoff);
  if (why === null) return { offered: true };
  const w = k.answerable();
  const span = `It answers a market observed between ${utcMinute(w.from)} and ${utcMinute(w.to)}, the minutes Kraken and Coinbase serve now.`;
  const note = `The practice keeper cannot resolve this one, observed at ${utcMinute(cutoff)}: ${why}. ${span}`;
  // Opened from this practice time, a market is observed a minute or so inside the window's late end.
  const lead = cutoff - now;
  const at = Math.floor(w.to / MIN) * MIN - lead - MIN;
  const reachable = at > now && at + lead >= w.from;
  return { offered: false, note, jumpTo: reachable ? at : null };
}
