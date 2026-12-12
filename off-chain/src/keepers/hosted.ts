// The hosted keeper: one bounded pass of every hosted job, then exit
// (docs/keeper.md). `just keeper` runs a pass; .github/workflows/keeper.yml
// schedules one every 10 minutes.
//
// A pass acts as one key, account 0 of KEEPER_MNEMONIC (keeper-node.ts), and
// every transaction goes through `guardedRuntime`'s send, which:
//   - pays and signs only as the keeper, and refuses a transaction that needs
//     any other key;
//   - submits nothing in a dry run;
//   - stops the pass at the cap on transactions or on lovelace spent, and
//     starts no transaction after the pass's deadline;
//   - pays from the keeper's UTxOs as the provider lists them now, less those
//     this pass spent, plus the change it made that the provider does not
//     list yet; and stops the pass when a keeper UTxO it has seen (listed, or
//     its own change once listed) is gone without its own doing: another pass
//     holds the same key and is spending;
//   - writes the pass's own id into every transaction (metadata label
//     PASS_LABEL), so two passes never build the same transaction: of two
//     that spend the same UTxO the ledger takes one and refuses the other as
//     spending a spent input, and the refused pass stops ("another pass is at
//     work") instead of both reporting one transaction;
//   - treats a submission whose outcome is unknown as spent (its inputs are
//     never reused, its cost counts) and stops the pass.
// Jobs are entries of a small registry (keepers/job-set.ts, on a host's
// records in keepers/jobs.ts): a name, what the job may do, a check that it
// applies, and the work. The guard, the pass and the jobs need no Node
// (keepers/pass.ts), so practice mode runs the same pass in a browser tab
// (spec §10). A job reads the chain
// itself and acts only when a step is due, so a second pass right after the
// one before it finds nothing to do. Two passes on one machine are kept apart by a
// lock file (`acquireLock`); hosted passes by the workflow's concurrency
// group; any other pair by the checks above.

import { randomBytes } from "node:crypto";
import { linkSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";

import type { MeshWallet } from "@meshsdk/core";

import { type Connection, partsOf, submitAndWait, submitOutcome, type VerdictRuntime, causeText } from "../deploy-node.js";
import type { KeeperIdentity } from "../keeper-node.js";
import { KEEPER_SLOT } from "../keeper-node.js";
import { safeErrorText } from "../node.js";
import { Guard, guardedSend, type PassOptions, type PassReport, runPass as runPassWith } from "./pass.js";

// The pass itself is browser-safe (keepers/pass.ts): practice mode runs it in
// a tab. This module adds what only a host has: its runtime's send path, the
// scrubbing of secrets from the environment, and the lock file.
export {
  type Caps,
  classify,
  DEFAULT_CAPS,
  eventLine,
  eventText,
  explorerTx,
  fmtAda,
  Guard,
  type JobReport,
  type KeeperContext,
  type KeeperJob,
  type KeeperRuntime,
  MARK,
  newPassId,
  PASS_DEADLINE_MS,
  PASS_LABEL,
  type PassEvent,
  type PassReport,
  type SentTx,
  SPENT_INPUT,
  summaryMarkdown,
} from "./pass.js";

/**
 * The keeper's runtime: `base` with a send that goes through `guard` (see
 * the note at the top). `wallet` is the keeper's own wallet, null in a dry
 * run with no key.
 */
export function guardedRuntime(base: VerdictRuntime, conn: Connection, guard: Guard, wallet: MeshWallet | null): VerdictRuntime {
  return {
    ...base,
    send: guardedSend(guard, {
      slot: KEEPER_SLOT,
      who: "the hosted keeper",
      parts: partsOf,
      build: (parts, payer) => conn.builder.build(parts, { payer }),
      sign: wallet === null ? null : async (built) => void (await built.sign({ signers: [wallet] })),
      submit: (built) => submitAndWait(conn, built),
      outcome: submitOutcome,
      cause: causeText,
    }),
  };
}

/**
 * One pass: list the keeper's balance, refuse to act below the minimum, then
 * run each job that applies, in order, until the guard stops the pass. On a
 * host the keeper pays as KEEPER_SLOT, and every note, reason and line the
 * pass writes is scrubbed of provider URLs, keys and mnemonics
 * (safeErrorText).
 */
export function runPass(
  opts: Omit<PassOptions, "rt" | "keeper" | "keeperSource" | "payer" | "scrubText"> & {
    rt: VerdictRuntime;
    keeper: KeeperIdentity | null;
    keeperSource: "KEEPER_MNEMONIC" | "record" | null;
  },
): Promise<PassReport> {
  return runPassWith({ ...opts, payer: KEEPER_SLOT, scrubText: (text) => safeErrorText(text) });
}

// ------------------------------------------------------------------ lock

type LockBody = { pid?: number; host?: string; startedAt?: number };

/**
 * Take the lock file at `path` for this pass. Returns a release function, or
 * null when another live pass holds it.
 *
 * The lock is written whole to a file of its own, then linked to `path`,
 * which fails if `path` exists: no reader ever sees a lock half written. A
 * lock is taken over only when its holder has certainly ended: a process on
 * this host that is no longer running, or, for a holder this host cannot
 * check (another host, or a body it cannot read), a lock untouched for
 * `staleMs` (judged by the file's own time). A live holder on this host is
 * never displaced while younger than `reuseMs` (past that its process id may
 * have been reused; a pass starts no transaction after PASS_DEADLINE_MS). A
 * stale lock is moved aside under a name of this process's own and checked to
 * be the file judged, so two processes that take over at once cannot both
 * hold the lock.
 */
export function acquireLock(path: string, opts: { staleMs?: number; reuseMs?: number; now?: () => number } = {}): (() => void) | null {
  const staleMs = opts.staleMs ?? 30 * 60_000;
  const reuseMs = opts.reuseMs ?? 6 * 3_600_000;
  const now = opts.now ?? Date.now;
  const mine: LockBody = { pid: process.pid, host: hostname(), startedAt: now() };
  const token = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const release = () => {
    try {
      const held = JSON.parse(readFileSync(path, "utf-8")) as LockBody;
      if (held.pid === mine.pid && held.host === mine.host && held.startedAt === mine.startedAt) unlinkSync(path);
    } catch {
      // already gone
    }
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const tmp = `${path}.${token}.new`;
    writeFileSync(tmp, JSON.stringify(mine), { mode: 0o600 });
    try {
      linkSync(tmp, path);
      return release;
    } catch (e) {
      if ((e as { code?: string }).code !== "EEXIST") throw e;
    } finally {
      try {
        unlinkSync(tmp);
      } catch {
        // gone already
      }
    }
    let judged: { ino: number; mtimeMs: number };
    let held: LockBody = {};
    try {
      const st = statSync(path);
      judged = { ino: st.ino, mtimeMs: st.mtimeMs };
    } catch {
      continue; // released in between: try again
    }
    try {
      held = JSON.parse(readFileSync(path, "utf-8")) as LockBody;
    } catch {
      // unreadable: judged by the file's age alone
    }
    const age = Date.now() - judged.mtimeMs;
    const here = held.host === hostname() && typeof held.pid === "number";
    const ended = here ? !alive(held.pid!) || age > reuseMs : age > staleMs;
    if (!ended) return null;
    // Move it aside, then check that what moved is the lock judged above.
    const grave = `${path}.${token}.stale`;
    try {
      renameSync(path, grave);
    } catch {
      continue; // someone else moved it already
    }
    let moved: number | null = null;
    try {
      moved = statSync(grave).ino;
    } catch {
      // vanished
    }
    if (moved !== judged.ino) {
      // A fresh lock another pass took in between: put it back and stand aside.
      try {
        linkSync(grave, path);
      } catch {
        // another lock is in place already
      }
      try {
        unlinkSync(grave);
      } catch {
        // gone
      }
      return null;
    }
    try {
      unlinkSync(grave);
    } catch {
      // gone
    }
  }
  return null;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
}
