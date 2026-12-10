import type { ReviewPassProgress, ReviewProgress, ReviewStage } from "../../../src/analysis-types";
import { modelDisplayName } from "../../../src/model-name";

export const STAGE_LABEL: Record<ReviewStage, string> = { discovery: "Discovery", verification: "Verify", synthesis: "Verdict", distill: "Summary" };

export type StageState = "done" | "failed" | "current" | "pending";

export function stageState(entry: ReviewProgress["stages"][number]): StageState {
  return entry.failed ? "failed" : entry.finishedAt ? "done" : entry.startedAt ? "current" : "pending";
}

/** The stage that last ran in a pass's session (verification and synthesis continue a pass), if any. */
export function laterStageInSession(progress: ReviewProgress, purpose: string | undefined): ReviewProgress["stages"][number] | undefined {
  return purpose ? [...progress.stages].reverse().find(entry => entry.startedAt && entry.purpose === purpose) : undefined;
}

export function passModel(pass: ReviewPassProgress): string {
  return pass.model ? modelDisplayName(pass.model) : `Pass ${pass.index}`;
}

/** Wall time of a pass or stage: to its end, else to `now`. */
export function spanMs(startedAt: string | undefined, finishedAt: string | undefined, now: number): number | undefined {
  if (!startedAt) return undefined;
  return Math.max(0, (finishedAt ? Date.parse(finishedAt) : now) - Date.parse(startedAt));
}

export function discoveryCounts(progress: ReviewProgress): { finished: number; total: number } {
  return { finished: progress.passes.filter(pass => pass.status !== "running").length, total: progress.passes.length };
}

/** One line for a finished (or failed) pipeline: "8 passes · 2 timed out · 1 failed · 9m 40s". */
export function pipelineSummary(progress: ReviewProgress, duration: (ms: number) => string): string {
  const count = (status: ReviewPassProgress["status"]) => progress.passes.filter(pass => pass.status === status).length;
  const first = progress.stages.find(entry => entry.startedAt)?.startedAt;
  const last = [...progress.stages].reverse().find(entry => entry.finishedAt)?.finishedAt;
  const parts = [`${progress.passes.length} ${progress.passes.length === 1 ? "pass" : "passes"}`];
  if (count("timed out")) parts.push(`${count("timed out")} timed out`);
  if (count("failed")) parts.push(`${count("failed")} failed`);
  if (first && last) parts.push(duration(Date.parse(last) - Date.parse(first)));
  return parts.join(" · ");
}
