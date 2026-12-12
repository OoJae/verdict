// What practice mode starts from: the committed snapshot of preprod
// (deployments/practice/preprod.json, written by `just practice-snapshot`)
// and the preprod records the app reads. Imported only by ./index.ts, by a
// dynamic import: the snapshot is in practice mode's chunk, and the records,
// which the app reads anyway, stay in the app's.

import snapshot from "../../../../deployments/practice/preprod.json";
import deploymentRaw from "../../../../deployments/preprod.json";
import attestor from "../../../../deployments/preprod.attestor.json";
import dispute from "../../../../deployments/preprod.dispute.json";
import disputeDemo from "../../../../deployments/preprod.dispute-demo.json";
import keeper from "../../../../deployments/preprod.keeper.json";
import questions from "../../../../deployments/preprod.questions.json";
import stage from "../../../../deployments/preprod.stage.json";
import { parseDeployment } from "../../deployments";
import type { PracticeRecords } from "./session";

const deployment = parseDeployment(deploymentRaw, 0);
if (!deployment) throw new Error("deployments/preprod.json is not a usable deployment record");

/** The stage markets and the open-dispute demo's, as ClientContext merges them (a market staged twice counts once). */
const staged = (stage as { markets?: { marketId?: unknown }[] }).markets ?? [];
const seen = new Set(staged.map((m) => m.marketId));
const demo = ((disputeDemo as { markets?: { marketId?: unknown }[] }).markets ?? []).filter((m) => !seen.has(m.marketId));

export const practiceSnapshot: unknown = snapshot;
export const practiceRecords: PracticeRecords = {
  deployment,
  attestor,
  dispute,
  questions,
  stage: { ...(stage as object), markets: [...staged, ...demo] },
  keeper,
};
