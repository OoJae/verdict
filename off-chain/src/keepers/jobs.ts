// The hosted keeper's jobs (see keepers/pass.ts for the contract a job
// keeps): the jobs of keepers/job-set.ts on a host's records. Each entry is
// one step the keeper takes when it is due, in the order a pass runs them.
// What is here, and why the rest is not, is in docs/keeper.md ("What it
// does").
//
// A host reads the published questions, the open-dispute guardian and the
// DAO from deployments/ (tests use their own directory, ctx.dir), and scrubs
// a failure's text of provider URLs, keys and mnemonics. Practice mode runs
// the same jobs on the records the app bundles
// (frontend/src/data/practice/keeper.ts).
//
// To add a job: write a KeeperJob and append it to the list in keepers/job-set.ts.

import { existsSync, readFileSync } from "node:fs";

import { DEPLOYMENTS_DIR, questionsPath, type Role, type VerdictRuntime } from "../deploy-node.js";
import { daoRound, loadDaoRecord, requireDao } from "../dao-node.js";
import { disputeOrNull } from "../dispute-node.js";
import { safeErrorText } from "../node.js";
import type { QuestionDoc } from "../verdict/index.js";
import { type KeeperEnv, keeperJobs } from "./job-set.js";
import type { KeeperJob } from "./pass.js";
import { questionsByHash } from "./resolver.js";

export { type DaoStep, type KeeperEnv, keeperJobs, LATE_MS, TIMED_OUT_ALERT_MS } from "./job-set.js";

/** The records under deployments/ (or `ctx.dir`), as a host reads them. */
export const HOST_ENV: KeeperEnv = {
  questions(ctx) {
    const path = questionsPath(ctx.network, ctx.dir ?? DEPLOYMENTS_DIR);
    return existsSync(path) ? questionsByHash(JSON.parse(readFileSync(path, "utf-8")) as (string | QuestionDoc)[]) : new Map();
  },
  // A host's jobs run on its own runtime (keeper-cli.ts): a deployment's, guarded.
  dispute: (ctx) => disputeOrNull(ctx.rt as VerdictRuntime, ctx.dir),
  noDao: (ctx) => (loadDaoRecord(ctx.network, ctx.dir) ? null : `no DAO on ${ctx.network}`),
  daoRound: (ctx, refundTo) =>
    daoRound(ctx.rt as VerdictRuntime, requireDao(ctx.network, ctx.dir), ctx.payer as Role, {
      dryRun: ctx.dryRun,
      refundTo: (owner, vote) => refundTo(owner, vote.utxo.input.txHash),
    }),
  errorText: (e) => safeErrorText(e),
};

/** Every hosted job, in the order a pass runs them. */
export const KEEPER_JOBS: readonly KeeperJob[] = keeperJobs(HOST_ENV);

/** The jobs `--jobs a,b` names, in registry order; every name must be one. */
export function selectJobs(names: string | undefined, jobs: readonly KeeperJob[] = KEEPER_JOBS): readonly KeeperJob[] {
  if (names === undefined) return jobs;
  const wanted = names.split(",").map((n) => n.trim()).filter(Boolean);
  const unknown = wanted.filter((n) => !jobs.some((j) => j.name === n));
  if (unknown.length > 0 || wanted.length === 0) {
    throw new Error(`Unknown job${unknown.length === 1 ? "" : "s"} ${unknown.join(", ") || "(none named)"}; the jobs are ${jobs.map((j) => j.name).join(", ")}`);
  }
  return jobs.filter((j) => wanted.includes(j.name));
}
